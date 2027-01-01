import { desc, eq, sql, and, inArray, getTableColumns } from "drizzle-orm";
import { db } from "../db/client.js";
import { deliveryStamp } from "../lib/email-only-to.js";
import { countOf } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { isCountdownOff } from "../lib/send-countdown.js";
import { apiKeys, emailCampaigns, emailRecipients, memberCommunications } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import { listSavedViews } from "./saved-views.js";
import { bulkSend, UNANSWERED_STOP, runningRate, type Clock } from "./bulk-send.js";
import { renderCampaign } from "./email-templates.js";
import { isEmailConfigured } from "./email.js";
import { sendSes } from "./ses.js";
import { isAllowedSender, senderHeader } from "../lib/email-senders.js";
import { marketingFooterLinks } from "./unsubscribe.js";
import { configuredSenderHeader, sendCountdownSeconds } from "./settings.js";
import { DEFAULT_CAMPAIGN_CATEGORY, isEmailCategory } from "../lib/email-prefs.js";
import type { ActiveSend } from "../lib/send-progress.js";
import { actorById } from "./staff-roles.js";
import { audienceForFilter, audienceForMembers, audienceCountForMembers, audienceCount, audienceForEvent, notEmailableView } from "./campaigns-audience.js";
import { actorLabel } from "./campaigns-read.js";
import { assertSendable, scheduleDigest, liveReach, audienceGrewTooMuch, keyStopsSend, keyLive, keyStillLive, STOP_ACTION, takeOffSchedule, haltKeySends } from "./campaigns-schedule.js";
import { callCampaignOf, campaignViewUrl } from "./campaigns-drafts.js";
import { recordSystemEmailSend, sendWasHeld } from "./system-emails.js";

// Sending a campaign: the scheduled send, send now, pause, resume, cancel,
// the progress widget's active sends, and the drain that delivers each email.

/** `performSend`'s refusal when its draft claim loses. */
const CLAIM_REFUSED = "This campaign has already been sent.";

/** pg-boss worker body: send a scheduled campaign if it's still due. Guards keep
 *  it safe against stale jobs (reschedule/unschedule) and accidental double-fires. */
export async function runScheduledSend(campaignId: string, scheduledAtMs: number): Promise<void> {
  const [c] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
  if (!c || c.status !== "draft" || !c.scheduledAt) return; // sent / unscheduled / gone
  if (c.scheduledAt.getTime() !== scheduledAtMs) return; // rescheduled — this job is stale
  if (!c.scheduledBy) return; // scheduler erased — don't send under no authority
  const scheduler = await actorById(c.scheduledBy);
  if (!scheduler) return;
  // A key's schedule: held while the key is paused, cancelled once deleted.
  // Held at its time means not sent: it goes back to a draft for its owner to
  // schedule again, never sent late on resume.
  const at = c.scheduledAt;
  const keyId = c.scheduledByKey;
  const stopFor = async (): Promise<boolean> => {
    if (!keyId) return false;
    // Resumed since the claim refused it: still off its schedule, as a pause.
    const why = (await keyStopsSend(keyId)) ?? "paused";
    const [k] = await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, keyId)).limit(1);
    await takeOffSchedule(db, c, k?.name ?? null, why, at);
    return true;
  };
  // Claim it: clear the schedule first so a retry / at-least-once delivery
  // can't re-send. 🛑 The key test is IN the claim, one statement, so a pause
  // or delete can't land between a check and the send.
  const [claimed] = await db
    .update(emailCampaigns)
    .set({ scheduledAt: null, scheduledDigest: null, scheduledRecipients: null })
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.scheduledAt, at), keyStillLive))
    .returning({ id: emailCampaigns.id });
  if (!claimed) {
    // Its key is paused or deleted (or it was rescheduled meanwhile).
    await stopFor();
    return;
  }
  // 🛑 IT SENDS WHAT WAS SCHEDULED, OR NOTHING. Words or audience changed since
  // by any path that did not record it (a person's edit records it): it stays
  // a draft, and its scheduler hears of it (`scheduledSendRefused`). A digest for another time is an
  // earlier schedule's, read as none.
  const prefix = `${scheduledAtMs}:`;
  if (c.scheduledDigest?.startsWith(prefix)) {
    const { scheduledSendRefused } = await import("./api-key-guard.js");
    if (c.scheduledDigest !== scheduleDigest(c, c.scheduledAt)) {
      await scheduledSendRefused(c);
      return;
    }
    // Its audience (a saved view's filter, an event's bookings) has grown well
    // past the number confirmed when it was scheduled.
    if (c.scheduledRecipients !== null) {
      const now = await liveReach(c);
      if (now !== null && audienceGrewTooMuch(c.scheduledRecipients, now)) {
        await scheduledSendRefused(c, `its audience grew from ${countOf(c.scheduledRecipients, "person", "people")} to ${countOf(now, "person", "people")} after it was scheduled`);
        return;
      }
    }
  }
  try {
    // The key's stamp goes on through the send (`haltKeySends`).
    assertSection(scheduler, "emails", "write");
    await performSend(scheduler, campaignId, keyId);
  } catch (err) {
    console.error("[scheduled-send]", campaignId, err);
    // A key's send refused after the claim (its key stopped meanwhile, or the
    // audience refused) is a draft again: filed as the other stops are.
    const [after] = await db.select({ status: emailCampaigns.status }).from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
    if (keyId && after?.status === "draft") {
      // Still a draft, so a claim refusal ("already been sent") was the key
      // stopping as it fired, even if it is live again now: held, as a pause.
      const claimRefused = err instanceof ServiceError && err.message === CLAIM_REFUSED;
      const why = (await keyStopsSend(keyId)) ?? (claimRefused ? "paused" : null);
      if (why) {
        const [k] = await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, keyId)).limit(1);
        await recordAuditIn(db, { actor: null, action: STOP_ACTION[why], subjectLabel: c.subject, detail: { campaignId: c.id, key: k?.name ?? null } });
      } else {
        const { scheduledSendRefused } = await import("./api-key-guard.js");
        await scheduledSendRefused(c, err instanceof ServiceError ? err.message.charAt(0).toLowerCase() + err.message.slice(1).replace(/\.$/, "") : "it could not be sent");
      }
    }
  }
}

/** Send a saved DRAFT: resolve its audience, queue + log every recipient, then
 *  drain in the background. The composer saves a draft first, then calls this. */
export async function sendCampaign(actor: Actor, id: string): Promise<{ recipientCount: number; sendsAt: string }> {
  assertSection(actor, "emails", "write");
  return performSend(actor, id);
}

/**
 * Send a campaign a JOURNAL admin scheduled: an issue's call for contributions.
 *
 * 🛑 A SECOND DOOR, NOT A WEAKER ONE. A call for contributions is a scheduled
 * campaign whose `scheduledBy` is the editor who set the issue's submissions
 * deadline: it sends in their name. `journal_admin` has `emails: "none"`, so
 * `sendCampaign`'s gate would throw at fire time, be caught and logged, and
 * the call would never send while the screen said "Scheduled".
 *
 * The authority is real, in a different section: this person owns the
 * journal, and the send is that issue's own call. So the check is
 * `journal:write` rather than `emails`, NOT "no check". The two doors share
 * one body, so nothing about what a send DOES can drift between them.
 *
 * 🛑 IT IS NOT A GENERAL-PURPOSE SEND. Only services/journal-calls.ts calls it,
 * and only for a campaign a `journal_issue_calls` row points at. A journal admin
 * cannot reach it for an arbitrary campaign: there is no route to it, and the
 * caller looks the campaign up from the issue's own row.
 */
export async function sendJournalCallCampaign(actor: Actor, id: string): Promise<{ recipientCount: number; sendsAt: string }> {
  assertSection(actor, "journal", "write");
  return performSend(actor, id);
}

/**
 * Send a campaign a CONFERENCE organiser scheduled: the conference's own call
 * for proposals (services/conference-calls.ts).
 *
 * 🛑 THE JOURNAL'S SECOND DOOR, FOR A CONFERENCE. The organiser holds no
 * Emails access, so `sendCampaign`'s gate would refuse the send at fire time.
 * The authority is write access to THIS event,
 * asked through the per-event gate (services/event-access.ts), so an organiser
 * can cause a send for a conference and for nothing else.
 *
 * Not general-purpose: only services/conference-calls.ts calls it, with a
 * campaign an `event_proposal_calls` row of that event points at, and no route
 * reaches it.
 */
export async function sendConferenceCallCampaign(actor: Actor, id: string, eventId: string): Promise<{ recipientCount: number; sendsAt: string }> {
  await assertEventAccess(actor, eventId, "write");
  return performSend(actor, id);
}

/** The key whose send this is (a key's own send, or `scheduledByKey`, one it
 *  scheduled) is stamped on the campaign through the send; none for a person's,
 *  which clears a stamp a key left. */
async function performSend(actor: Actor, id: string, scheduledByKey: string | null = null): Promise<{ recipientCount: number; sendsAt: string }> {
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  // Resolve the audience before starting the countdown. Postgres changes xmin on
  // every update, so the claim can reject an edit or an intervening send and
  // undo without holding a connection open while the audience queries run.
  const [camp] = await db.select({ ...getTableColumns(emailCampaigns), revision: sql<string>`xmin::text` })
    .from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!camp) throw new ServiceError("not_found", "Unknown campaign");
  const { audience } = assertSendable(camp);

  const category = isEmailCategory(camp.category) ? camp.category : DEFAULT_CAMPAIGN_CATEGORY;
  let recips: { id: string; email: string; first: string; last: string }[];
  let total: number;
  let audienceName: string;
  if (audience.kind === "view") {
    const view = (await listSavedViews(actor)).find((v) => v.id === audience.id);
    if (!view) throw new ServiceError("not_found", "Unknown audience");
    // A draft can point at a view that is not mailable (one saved before the view
    // was withdrawn from the picker). The picker not OFFERING it doesn't stop a
    // draft RESOLVING it, so refuse here too, at the moment of sending.
    if (notEmailableView(view)) throw new ServiceError("invalid", `"${view.name}" is not a mailable audience — choose a specific one.`);
    recips = await audienceForFilter(view.filter, category, view.searchReadsPlace);
    total = await audienceCount(view.filter, false, undefined, undefined, view.searchReadsPlace);
    audienceName = view.name;
  } else if (audience.kind === "event") {
    ({ recips, total, name: audienceName } = await audienceForEvent(audience.id, category));
  } else {
    recips = await audienceForMembers(audience.memberIds, audience.respectOptOut, category);
    total = await audienceCountForMembers(audience.memberIds, false, audience.respectOptOut);
    audienceName = `${audience.memberIds.length} selected ${audience.memberIds.length === 1 ? "person" : "people"}`;
  }

  /**
   * 🛑 THE WAIT IS A SETTING, READ HERE at the moment of the send, not at
   * import: Emails → Email settings → "Delay before a live send", 0, 10, 30 or
   * 60 seconds. A module constant would take effect only at the next deploy.
   *
   * 🛑 ZERO SKIPS `starting` ENTIRELY: the campaign is claimed straight into
   * `sending` and there is no undo. `starting` is the state the Send now /
   * Cancel controls are offered in (`sendControls` in lib/send-progress.ts), so
   * passing through it for zero milliseconds would flicker buttons nobody can
   * hit and leave a `starting` row for the next poll. With the delay off the
   * office has given up the undo: the ring opens green, the editor shows
   * progress at once, and the only control is Pause.
   *
   * `sendsAt` is stamped either way (at 0, the moment of the click), the same
   * shape `startCampaignNow` writes, so `drainCampaign`'s "nothing leaves before
   * sends_at" guard stays true rather than skipped.
   *
   * 🛑 ONE `now` FOR BOTH STAMPS. The header ring measures the wait as
   * `sends_at - sent_at` (`ringFraction` in lib/send-progress.ts), and two
   * clock readings record 59,999 ms of a 60-second wait.
   * tests/integration/campaign-send-controls.integration.test.ts asserts the
   * gap exactly.
   */
  const { requestKey } = await import("./api-keys.js");
  const byKey = actor?.viaKey?.id ?? requestKey.getStore()?.id ?? scheduledByKey;
  const countdownSecs = await sendCountdownSeconds();
  const startedAt = new Date();
  const sendsAt = new Date(startedAt.getTime() + countdownSecs * 1000);
  const sentBy = await actorLabel(actor);
  const suppressedCount = Math.max(0, total - recips.length);

  // The controls may undo or start the send as soon as it appears. Publish
  // the claim and its entire recipient list together, or neither.
  await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(emailCampaigns)
      .set({
        status: isCountdownOff(countdownSecs) ? "sending" : "starting", sendsAt, sentBy, sentAt: startedAt, scheduledByKey: byKey,
        segment: audienceName, recipientCount: recips.length, suppressedCount,
      })
      .where(and(
        eq(emailCampaigns.id, id), eq(emailCampaigns.status, "draft"),
        sql`xmin::text = ${camp.revision}`, byKey ? keyLive(sql`${byKey}::uuid`) : sql`true`,
      ))
      .returning({ id: emailCampaigns.id });
    if (!claimed) {
      const [edited] = await tx.select({ id: emailCampaigns.id }).from(emailCampaigns)
        .where(and(eq(emailCampaigns.id, id), eq(emailCampaigns.status, "draft"), sql`xmin::text <> ${camp.revision}`));
      if (edited) throw new ServiceError("invalid", "The draft changed. Reload it and check the audience before sending.");
      throw new ServiceError("invalid", CLAIM_REFUSED);
    }
    if (recips.length) {
      await tx.insert(emailRecipients).values(recips.map((r) => ({ campaignId: id, memberId: r.id, email: r.email, status: "queued" as const })));
    }
  });
  // Drain on the durable queue (pg-boss) rather than a fire-and-forget call, so a
  // restart mid-send resumes the still-queued recipients (every deploy restarts
  // the box). In tests this enqueue is a no-op; the recipients stay queued.
  //
  // Held back to `sendsAt` — the countdown. The drain refuses to dispatch before
  // that moment anyway, so this is only about not waking a worker to do nothing.
  const { enqueueCampaignDrain } = await import("./jobs.js");
  await enqueueCampaignDrain(id, sendsAt);
  return { recipientCount: recips.length, sendsAt: sendsAt.toISOString() };
}

// ── Pause, resume, cancel ────────────────────────────────────────────────────
//
// A send of 4,000 takes minutes, so one going to the wrong audience or
// carrying the wrong words can be stopped.
//
// 🛑 EVERY TRANSITION IS A CONDITIONAL UPDATE, with the expected status in the
// WHERE clause: the same shape and the same reason as the draft claim in
// `sendCampaign` above. A check-then-act here would let a cancel land on a
// campaign that had already finished.

// How long "Send live" waits before the first message leaves is the setting
// `app_settings.bulk_send_countdown_seconds` (0 / 10 / 30 / 60), read at the
// moment of the send by `sendCountdownSeconds()` in services/settings.ts and
// edited at Emails → Email settings. The options and the default are in
// src/lib/send-countdown.ts.
//
// 🛑 THE SCHEDULER DOES NOT GET A SECOND COUNTDOWN. `runScheduledSend` fires
// at the time the office chose, and that time IS the countdown. It calls
// `sendCampaign` like any other caller, so the setting applies, harmlessly
// (the fire time is already past), and there is one fewer code path than a
// scheduler-only exemption. Test sends have no countdown: `sendTestCampaign`
// goes straight to SES.

/**
 * Stop dispatching, leaving everything not yet sent QUEUED.
 *
 * The drain sees this before its next message and returns; the messages already
 * in flight finish, because abandoning one mid-request would send a member an
 * email Harbour has no record of sending.
 */
export async function pauseCampaign(actor: Actor, id: string): Promise<{ status: "paused" }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  const claimed = await db
    .update(emailCampaigns)
    .set({ status: "paused" })
    .where(and(eq(emailCampaigns.id, id), eq(emailCampaigns.status, "sending")))
    .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
  if (claimed.length === 0) throw new ServiceError("invalid", "That send is not running, so there is nothing to pause.");
  // 🛑 NO `subjectId`: it is a FOREIGN KEY TO MEMBERS and a campaign is not a
  // member. `recordAudit` swallows its own failures, so passing one writes
  // nothing and says nothing. Same shape as services/extensions.ts.
  await recordAudit({ actor, action: "campaign.paused", subjectLabel: claimed[0]!.subject, detail: { campaignId: id } });
  return { status: "paused" };
}

/** Start dispatching again, and put the drain back on the queue — the job that
 *  was running has exited, so resuming without re-enqueueing would set a status
 *  that nothing acts on.
 *
 *  🛑 THE SEND BECOMES THE RESUMER'S: a person's resume clears a key's stamp,
 *  and a key's stamps its own, so what is left stops with that key
 *  (`haltKeySends`). Kept, the stamp of a key since stopped would pause the
 *  send again before its next message. */
export async function resumeCampaign(actor: Actor, id: string): Promise<{ status: "sending" }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  const { requestKey } = await import("./api-keys.js");
  const claimed = await db
    .update(emailCampaigns)
    .set({ status: "sending", scheduledByKey: actor?.viaKey?.id ?? requestKey.getStore()?.id ?? null })
    .where(and(eq(emailCampaigns.id, id), eq(emailCampaigns.status, "paused")))
    .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
  // 🛑 A CANCELLED SEND CANNOT COME BACK. The `status = 'paused'` condition is
  // what enforces that, rather than a check above it: the queued rows are
  // already settled as `cancelled`, so "resuming" would send to nobody while
  // reporting itself as running.
  if (claimed.length === 0) throw new ServiceError("invalid", "That send is not paused. A cancelled send cannot be resumed.");
  await recordAudit({ actor, action: "campaign.resumed", subjectLabel: claimed[0]!.subject, detail: { campaignId: id } });
  const { enqueueCampaignDrain } = await import("./jobs.js");
  await enqueueCampaignDrain(id);
  return { status: "sending" };
}

/**
 * Stop for good, and settle everyone still queued as `cancelled`.
 *
 * 🛑 `cancelled`, NOT `failed`. The report then reads "412 sent, 268 cancelled"
 * — which is what happened — instead of accusing SES of losing 268 emails, and
 * leaves the office able to tell the difference a week later.
 */
export async function cancelCampaign(actor: Actor, id: string): Promise<{ status: "cancelled" | "draft"; cancelled: number }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  if (await undoCountdown(actor, id)) return { status: "draft", cancelled: 0 };

  const claimed = await db
    .update(emailCampaigns)
    .set({ status: "cancelled" })
    .where(and(eq(emailCampaigns.id, id), inArray(emailCampaigns.status, ["sending", "paused"])))
    .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
  if (claimed.length === 0) throw new ServiceError("invalid", "That send is not running, so there is nothing to cancel.");
  // Idempotent, and deliberately so: a drain that is still winding down settles
  // the same rows with the same statement, and `status = 'queued'` means
  // whichever runs second changes nothing.
  const settled = await settleCancelledRecipients(id);
  await recordAudit({ actor, action: "campaign.cancelled", subjectLabel: claimed[0]!.subject, detail: { campaignId: id, during: "send", notSent: settled } });
  return { status: "cancelled", cancelled: settled };
}

/** Stop a send during its countdown, and nothing else: back to a draft. A
 *  key's stop_send uses it so that a countdown that ends between its read and
 *  this call is refused, never cancelled for good (cancelCampaign's second
 *  branch, which can't be undone). */
export async function cancelCountdown(actor: Actor, id: string): Promise<{ status: "draft" }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  if (!(await undoCountdown(actor, id))) throw new ServiceError("invalid", "That send is no longer counting down, so nothing was cancelled.");
  return { status: "draft" };
}

/** The countdown undo: true when the campaign was counting down and is a draft again. */
async function undoCountdown(actor: Actor, id: string): Promise<boolean> {
  // 🛑 CANCELLING DURING THE COUNTDOWN IS AN UNDO, NOT A CANCELLATION. Nothing
  // has been dispatched — that is exactly what `starting` means — so the office
  // gets its DRAFT back to fix the typo and send again. Leaving a dead
  // `cancelled` campaign with 0 sent would make them rebuild it from scratch,
  // which defeats the countdown.
  // A fresh send must only see the draft after the old queue is gone.
  return db.transaction(async (tx) => {
    const unstarted = await tx
      .update(emailCampaigns)
      .set({ status: "draft", sendsAt: null, sentAt: null, sentBy: null, recipientCount: 0, suppressedCount: 0 })
      .where(and(eq(emailCampaigns.id, id), eq(emailCampaigns.status, "starting")))
      .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
    if (unstarted.length > 0) {
      // The queued rows describe a send that never happened. They go, or the
      // draft carries them into its next attempt and that send doubles them.
      // Nothing is on any member's timeline yet: `drainCampaign` writes those
      // rows only as messages leave.
      await tx.delete(emailRecipients).where(eq(emailRecipients.campaignId, id));
      await recordAuditIn(tx, { actor, action: "campaign.cancelled", subjectLabel: unstarted[0]!.subject, detail: { campaignId: id, during: "countdown", sent: 0, returnedToDraft: true } });
      return true;
    }
    return false;
  });
}

/** Skip the rest of the countdown and start sending now. Only from `starting` —
 *  a send that is already running has nothing to skip. */
export async function startCampaignNow(actor: Actor, id: string): Promise<{ status: "sending" }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  const claimed = await db
    .update(emailCampaigns)
    .set({ status: "sending", sendsAt: new Date() })
    .where(and(eq(emailCampaigns.id, id), eq(emailCampaigns.status, "starting")))
    .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
  if (claimed.length === 0) throw new ServiceError("invalid", "That send is not counting down.");
  await recordAudit({ actor, action: "campaign.started", subjectLabel: claimed[0]!.subject, detail: { campaignId: id } });
  // The drain was queued to wake at the original `sendsAt`; this one wakes it
  // immediately. The first still wakes at its time; the drain claims every
  // row before it sends, so whichever runs second finds nothing queued and
  // does nothing.
  const { enqueueCampaignDrain } = await import("./jobs.js");
  await enqueueCampaignDrain(id);
  return { status: "sending" };
}

/** Mark every still-queued recipient of a cancelled send as `cancelled`.
 *  Returns how many. */
async function settleCancelledRecipients(campaignId: string): Promise<number> {
  const rows = await db
    .update(emailRecipients)
    .set({ status: "cancelled", lastEventAt: new Date() })
    .where(and(eq(emailRecipients.campaignId, campaignId), eq(emailRecipients.status, "queued")))
    .returning({ id: emailRecipients.id });
  return rows.length;
}

/**
 * What a live send looks like from outside — one row per send the office might
 * be watching.
 *
 * 🛑 THE TYPE LIVES IN `src/lib/send-progress.ts`, re-exported here. The header
 * ring and the campaign editor render it and neither may import this module
 * (src/admin/CLAUDE.md), so the shape and every derivation from it — which
 * controls a status offers, how long is left, what the finished line says — sit
 * in client-safe `lib/` with the service importing the same copy. A hand-copied
 * status union in the admin bundle is how a Pause button comes to be offered on
 * a send that finished a minute ago.
 */
export type { ActiveSend };

/** How long a finished send stays in `activeSends`, so the widget can say
 *  "Sent to 680" before it disappears. */
const RECENTLY_FINISHED_SECONDS = 60;

/**
 * Every send worth showing: running, paused, or finished in the last minute.
 *
 * 🛑 ONE QUERY, because the widget polls it every two seconds. The counts are
 * `count(*) filter (…)` over the recipient rows in the same grouped statement
 * that reads the campaigns — not a query per campaign, and not a second round
 * trip for the tallies.
 *
 * `sent` is derived by SUBTRACTION rather than by listing the statuses that
 * count as sent. A recipient goes `sent` → `delivered` → `clicked`
 * as SES reports back, and a hand-written list of those would quietly
 * under-count the moment a new event status is added — which is exactly the
 * kind of drift that makes a progress bar run backwards.
 */
export async function activeSends(actor: Actor): Promise<ActiveSend[]> {
  assertSection(actor, "emails", "read");
  const rows = await db
    .select({
      id: emailCampaigns.id,
      subject: emailCampaigns.subject,
      status: emailCampaigns.status,
      startedAt: emailCampaigns.sentAt,
      sendsAt: emailCampaigns.sendsAt,
      total: sql<number>`count(${emailRecipients.id})`,
      queued: sql<number>`count(*) filter (where ${emailRecipients.status} = 'queued')`,
      failed: sql<number>`count(*) filter (where ${emailRecipients.status} = 'failed')`,
      cancelled: sql<number>`count(*) filter (where ${emailRecipients.status} = 'cancelled')`,
      suppressed: sql<number>`count(*) filter (where ${emailRecipients.status} = 'suppressed')`,
    })
    .from(emailCampaigns)
    .leftJoin(emailRecipients, eq(emailRecipients.campaignId, emailCampaigns.id))
    // Prune BEFORE grouping: without the `sent_at` bound this would group every
    // campaign the Society has ever sent, every two seconds.
    .where(
      sql`${emailCampaigns.status} in ('starting','sending','paused') or (${emailCampaigns.status} in ('sent','failed','cancelled') and ${emailCampaigns.sentAt} > now() - interval '1 hour')`,
    )
    .groupBy(emailCampaigns.id)
    .having(
      sql`${emailCampaigns.status} in ('starting','sending','paused') or max(${emailRecipients.lastEventAt}) > now() - interval '${sql.raw(String(RECENTLY_FINISHED_SECONDS))} seconds'`,
    )
    .orderBy(desc(emailCampaigns.sentAt));

  return rows.map((r) => {
    const total = Number(r.total);
    const queued = Number(r.queued);
    const failed = Number(r.failed);
    const cancelled = Number(r.cancelled);
    return {
      id: r.id,
      subject: r.subject,
      status: r.status as ActiveSend["status"],
      total,
      sent: Math.max(0, total - queued - failed - cancelled - Number(r.suppressed)),
      failed,
      queued,
      cancelled,
      startedAt: r.startedAt ? r.startedAt.toISOString() : null,
      sendsAt: r.sendsAt ? r.sendsAt.toISOString() : null,
      ratePerSec: runningRate(r.id),
    };
  });
}

/**
 * Background sender: works the queued recipients of a campaign through SES,
 * updating each row. Durable: it re-queries the DB for queued rows, so a
 * restart mid-send leaves them queued to be re-drained. While email is dormant
 * (no keys, or the kill switch off), recipients stay queued for a drain once
 * it is on, and nothing reaches a member's timeline.
 *
 * 🛑 EACH ROW IS CLAIMED (`queued` → `sent`) BEFORE ITS MESSAGE LEAVES, so two
 * drains of one campaign never send one person two copies: a pg-boss retry
 * beside a run still going, a job re-run after it expired, a restart that
 * catches a row mid-call. A row claimed by a run that died mid-call reads
 * `sent` without a message id rather than being sent again.
 */
/** Goes at a send SES is not taking, and the wait before the next, times the
 *  number of the one just made. */
const DRAIN_ATTEMPTS = 4;
const DRAIN_AGAIN_MS = 10 * 60_000;

export async function drainCampaign(campaignId: string, opts: { clock?: Clock; attempt?: number } = {}): Promise<void> {
  const [camp] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
  if (!camp) return;
  // 🛑 NOTHING LEAVES BEFORE `sendsAt`. The job is queued to wake then, so this
  // normally never fires — it is here for the job that arrives early anyway: a
  // pg-boss retry, a worker started during the countdown, a restart. An email
  // cannot be recalled, so the guard is on the dispatch and not only on the
  // schedule. Returning leaves the campaign `starting`; the job that wakes at
  // the right time (or `startCampaignNow`) finishes it.
  if (camp.status === "starting" && camp.sendsAt && camp.sendsAt.getTime() > Date.now()) return;
  // 🛑 ONLY A SEND IN ITS COUNTDOWN OR UNDER WAY IS DRAINED. A draft is a send
  // undone in its countdown (the composer's Cancel, or its key stopped): the
  // job still wakes at the old time, and must not stamp it "sent" to nobody.
  // Paused, cancelled or finished: nothing to do.
  if (camp.status !== "starting" && camp.status !== "sending") return;
  // The countdown is over: this run IS the send, if it is still counting down.
  if (camp.status === "starting") {
    const won = await db
      .update(emailCampaigns)
      .set({ status: "sending" })
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.status, "starting")))
      .returning({ id: emailCampaigns.id });
    if (won.length === 0) return;
  }
  // 🛑 THE KILL SWITCH. Dormant, nothing is attempted: every recipient stays
  // `queued` and the campaign `sending`, for a drain once email is on. `sendSes`
  // refuses too; this saves claiming and releasing every row to learn it.
  if (!isEmailConfigured()) return;
  const queued = await db
    .select({ id: emailRecipients.id, email: emailRecipients.email, memberId: emailRecipients.memberId })
    .from(emailRecipients)
    .where(and(eq(emailRecipients.campaignId, campaignId), eq(emailRecipients.status, "queued")));
  const now = new Date();
  const viewUrl = campaignViewUrl(camp.id);
  // The footer's one-click unsubscribe is scoped to THIS campaign's category, so
  // a click removes them from just this kind of mail (not all marketing) — the
  // unsubscribe page still offers "all marketing" from there.
  const category = isEmailCategory(camp.category) ? camp.category : DEFAULT_CAMPAIGN_CATEGORY;
  // The campaign's own role mailbox if it chose one, otherwise the Society's
  // configured sender (Emails → Email settings). Resolved ONCE, outside the
  // per-recipient loop. This path calls sendSes directly rather than going
  // through services/email.ts, so it needs the same fallback or a campaign with
  // no chosen mailbox would still go out as the hard-coded constant.
  const from = camp.fromAddress && isAllowedSender(camp.fromAddress) ? senderHeader(camp.fromAddress) : ((await configuredSenderHeader()) ?? undefined);
  // What each recipient's timeline row shows under the subject: the message
  // without the per-recipient footer.
  const logBody = renderCampaign({ subject: camp.subject, blocks: camp.blocks ?? undefined }).text;
  const callKey = (await callCampaignOf(campaignId))?.systemEmailKey ?? null;
  // 🛑 THE SEND IS `bulkSend`, NOT A LOOP WITH A SLEEP IN IT: a limiter at 80%
  // of the ACCOUNT's per-second rate, a few messages in flight, and a throttle
  // retried rather than recorded as a member who never got the email
  // (services/bulk-send.ts).
  //
  // One row is claimed before its send and settled as it returns, so a crash
  // mid-send leaves the rest `queued` for the re-drain to finish.
  const report = await bulkSend(queued, {
    key: campaignId,
    stopAfterUnanswered: UNANSWERED_STOP,
    // Tests pass a fake clock to pace a real rate without waiting it out.
    ...(opts.clock ? { clock: opts.clock } : {}),
    // Asked before each dispatch (cached for a quarter-second inside the
    // sender). One small read of the row the office's Pause and Cancel buttons
    // write to — that is the whole mechanism.
    //
    // 🛑 "go" ONLY WHILE `sending`, and for a key's send only while the key
    // could still send (`keyLive`, as at the claim): an expiry, or a stop
    // that missed the halt, pauses it here between messages.
    shouldContinue: async () => {
      const [row] = await db
        .select({ status: emailCampaigns.status, key: emailCampaigns.scheduledByKey, live: sql<boolean>`${keyStillLive}` })
        .from(emailCampaigns)
        .where(eq(emailCampaigns.id, campaignId))
        .limit(1);
      if (!row || row.status === "cancelled") return "cancel";
      if (row.status !== "sending") return "pause";
      if (row.key && !row.live) {
        await haltKeySends(db, [row.key]);
        return "pause";
      }
      return "go";
    },
    // 🛑 `status: "sent"` HAS TO CARRY WHERE IT WENT. sendSes redirects the
    // message when EMAIL_REDIRECT_TO is set (lib/email-redirect.ts), and sends
    // it to staff alone when EMAIL_ONLY_TO=staff (lib/email-only-to.ts); a
    // recipient row reading "sent" with the member's own address beside it is
    // then a false record on their timeline. Read at send time, per row, not
    // once outside the send: the drain is durable and the variable could have
    // changed under a restart mid-run.
    claim: async (r) => {
      const at = new Date();
      const won = await db
        .update(emailRecipients)
        .set({ status: "sent", redirectedTo: deliveryStamp(), sentAt: at, lastEventAt: at })
        .where(and(eq(emailRecipients.id, r.id), eq(emailRecipients.status, "queued")))
        .returning({ id: emailRecipients.id });
      return won.length > 0;
    },
    send: (r) => {
      const footerLinks = r.memberId ? marketingFooterLinks(r.memberId, category) : undefined;
      const rendered = renderCampaign({
        subject: camp.subject,
        blocks: camp.blocks ?? undefined,
        footerLinks,
        viewUrl,
        cref: camp.id, // outbound links carry ?cref=<campaignId> for conversion attribution
      });
      return sendSes({ bulk: true, to: r.email, subject: camp.subject, text: rendered.text, html: rendered.html, ...(from ? { from } : {}), ...(rendered.unsubscribeUrl ? { listUnsubscribe: rendered.unsubscribeUrl } : {}) });
    },
    // 🛑 THE MEMBER'S TIMELINE ROW IS WRITTEN HERE, ONCE SES HAS ACCEPTED THE
    // MESSAGE, and never in `claim`: the claim is taken before the send, and a
    // claim that never became a send (email off, a refusal, a crash mid-call)
    // must not read on the timeline as an email she received.
    onSent: async (r, messageId, withheld) => {
      await db.update(emailRecipients).set({ providerMessageId: messageId }).where(eq(emailRecipients.id, r.id));
      // A call for contributions or proposals is a catalogued email poured into this campaign: it is logged as that email.
      if (callKey) void recordSystemEmailSend(callKey, sendWasHeld(withheld));
      if (r.memberId) {
        await db.insert(memberCommunications).values({ memberId: r.memberId, subject: camp.subject, body: logBody, channel: "email", kind: "broadcast", sentBy: camp.sentBy, campaignId: camp.id });
      }
    },
    // Nothing left: the claim is released, back to `queued`.
    onSkipped: async (r) => {
      await db.update(emailRecipients).set({ status: "queued", redirectedTo: null, sentAt: null, lastEventAt: null }).where(and(eq(emailRecipients.id, r.id), eq(emailRecipients.status, "sent")));
    },
    onFailed: async (r, reason, detail, unconfirmed) => {
      // The row carries no reason column, so the reason goes to the log — the
      // difference between "SES refused this address" and "we gave up after
      // five throttled attempts" is the whole diagnosis, and a bare `failed`
      // row does not hold it.
      console.warn(`campaign ${camp.id}: recipient send ${reason}${unconfirmed ? ", not confirmed as sent" : ""}${detail ? ` — ${detail}` : ""}`);
      await db.update(emailRecipients).set({ status: "failed", redirectedTo: null, sentAt: null, lastEventAt: new Date() }).where(eq(emailRecipients.id, r.id));
    },
  });
  // 🛑 A STOPPED RUN DOES NOT GET TO WRITE THE FINAL STATUS. The office set
  // `paused` or `cancelled`; the tally below would read the queued rows and
  // stamp `sending` back over it, which is the campaign restarting itself.
  if (report.stoppedBy === "pause") return;
  if (report.stoppedBy === "cancel") {
    // Settle whatever never went out. Idempotent with `cancelCampaign`, which
    // has usually already done it — whichever runs second changes nothing.
    await settleCancelledRecipients(campaignId);
    return;
  }

  // SES did not take some: they stay `queued` for a later go, and after the last
  // the send is paused, so the office can press Resume.
  if (report.unreached.length > 0) {
    const attempt = opts.attempt ?? 1;
    if (attempt < DRAIN_ATTEMPTS) {
      const { enqueueCampaignDrain } = await import("./jobs.js");
      await enqueueCampaignDrain(campaignId, new Date(Date.now() + attempt * DRAIN_AGAIN_MS), attempt + 1);
    } else {
      await db.update(emailCampaigns).set({ status: "paused" }).where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.status, "sending")));
    }
    console.warn(`campaign ${camp.id}: ${report.unreached.length} still queued after try ${attempt}`);
    return;
  }

  // Final status reflects what actually happened, not just "we tried":
  //  - any recipients still queued (SES dormant) → nothing was delivered, so stay
  //    "sending" rather than mislabel it "sent" (a re-drain finishes it later);
  //  - none sent but some failed → "failed". Delivery and click callbacks
  //    can already have advanced a successful row beyond "sent";
  //  - otherwise (≥1 delivered) → "sent". Per-recipient failures stay visible on
  //    the campaign detail.
  const [tally] = await db
    .select({
      queued: sql<number>`count(*) filter (where ${emailRecipients.status} = 'queued')`,
      sent: sql<number>`count(*) filter (where ${emailRecipients.status} in ('sent', 'delivered', 'clicked'))`,
      failed: sql<number>`count(*) filter (where ${emailRecipients.status} = 'failed')`,
    })
    .from(emailRecipients)
    .where(eq(emailRecipients.campaignId, campaignId));
  const status = Number(tally?.queued ?? 0) > 0 ? "sending" : Number(tally?.sent ?? 0) === 0 && Number(tally?.failed ?? 0) > 0 ? "failed" : "sent";
  await db
    .update(emailCampaigns)
    .set({ status, sentAt: status === "sent" ? (camp.sentAt ?? now) : camp.sentAt })
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.status, "sending")));
}
