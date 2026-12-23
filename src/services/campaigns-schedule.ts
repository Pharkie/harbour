import { createHash } from "node:crypto";
import { eq, sql, isNotNull, and, inArray, type SQL } from "drizzle-orm";
import { db, type DbOrTx } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { apiKeys, appSettings, emailCampaigns, emailRecipients } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { recordAuditIn } from "./audit.js";
import type { EmailBlock } from "./email-templates.js";
import { DEFAULT_CAMPAIGN_CATEGORY, isEmailCategory } from "../lib/email-prefs.js";
import { audienceCountForMembers, audienceForEvent, liveViewReach, type ResolvedAudience, audienceOf } from "./campaigns-audience.js";

// Scheduling a campaign, deleting and unscheduling it, and the guards that
// stop a send an API key scheduled once that key is deleted, paused, expired
// or narrowed.

/** True if a newsletter block carries something worth rendering (drops empties). */
function blockHasContent(b: EmailBlock): boolean {
  switch (b.type) {
    case "text":
    case "heading":
    case "callout":
      return b.text.trim().length > 0;
    case "image":
      return Boolean(b.url?.trim());
    case "imageText":
      return Boolean(b.url?.trim() || b.text.trim());
    case "button":
      return Boolean(b.label?.trim() && b.url?.trim());
    case "divider":
      return true;
  }
}

// The gate shared by send-now and schedule: a draft with a subject, content and
// a chosen audience. Returns the cleaned subject/blocks + parsed audience.
export type SendableCampaign = typeof emailCampaigns.$inferSelect;
export function assertSendable(camp: SendableCampaign): { subject: string; blocks: EmailBlock[]; audience: ResolvedAudience } {
  if (camp.status !== "draft") throw new ServiceError("invalid", "This campaign has already been sent.");
  const subject = camp.subject.trim();
  const blocks = (camp.blocks ?? []).filter(blockHasContent);
  if (!subject) throw new ServiceError("invalid", "A subject is required");
  if (blocks.length === 0) throw new ServiceError("invalid", "Add at least one block of content");
  const audience = audienceOf(camp);
  if (!audience) throw new ServiceError("invalid", "Choose an audience before sending");
  return { subject, blocks, audience };
}

type Scheduled = Pick<typeof emailCampaigns.$inferSelect, "subject" | "blocks" | "category" | "fromAddress" | "respectOptOut" | "audienceViewId" | "audienceMemberIds" | "audienceEventId">;

/** JSON with every object's keys sorted: Postgres stores jsonb with its keys
 *  reordered, so the blocks read back from a row must digest as they did
 *  when written. */
export const canonicalJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );

/** What a scheduled campaign will send and to whom, bound to the time it is
 *  scheduled for (`email_campaigns.scheduled_digest`). */
export function scheduleDigest(c: Scheduled, when: Date): string {
  const parts = [c.subject, c.blocks, c.category, c.fromAddress, c.respectOptOut, c.audienceViewId, c.audienceMemberIds, c.audienceEventId];
  return `${when.getTime()}:${createHash("sha256").update(canonicalJson(parts)).digest("hex")}`;
}

/** Who a draft would reach now, counted as its send counts them; null when
 *  its audience cannot be resolved. */
export async function liveReach(c: Pick<SendableCampaign, "category" | "audienceViewId" | "audienceMemberIds" | "audienceEventId" | "respectOptOut">): Promise<number | null> {
  const audience = audienceOf(c);
  if (!audience) return null;
  const category = isEmailCategory(c.category) ? c.category : DEFAULT_CAMPAIGN_CATEGORY;
  if (audience.kind === "view") return liveViewReach(audience.id, category);
  if (audience.kind === "members") return audienceCountForMembers(audience.memberIds, true, audience.respectOptOut, category);
  try {
    return (await audienceForEvent(audience.id, category)).recips.length;
  } catch (err) {
    if (err instanceof ServiceError) return null;
    throw err;
  }
}

/** A scheduled audience grown past this, by both measures, is not sent:
 *  more than a tenth more people, and more than five. */
export function audienceGrewTooMuch(scheduled: number, now: number): boolean {
  return now > scheduled * 1.1 && now - scheduled > 5;
}

/** Schedule a draft to send at a future time (≥1 min out). Persists the time +
 *  scheduler, then queues a pg-boss job. Same content gate as an immediate send. */
export async function scheduleCampaign(actor: Actor, id: string, whenIso: string): Promise<{ scheduledAt: string }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  const when = new Date(whenIso);
  if (Number.isNaN(when.getTime())) throw new ServiceError("invalid", "Pick a valid date and time.");
  if (when.getTime() < Date.now() + 60_000) throw new ServiceError("invalid", "Pick a time at least a minute from now.");
  const [camp] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!camp) throw new ServiceError("not_found", "Unknown campaign");
  assertSendable(camp);
  // The key that scheduled it, if one did: its send is held while the key is
  // paused and cancelled when it is deleted (`keyStopsSend`).
  const { requestKey } = await import("./api-keys.js");
  const byKey = actor?.viaKey?.id ?? requestKey.getStore()?.id ?? null;
  await db
    .update(emailCampaigns)
    .set({ scheduledAt: when, scheduledBy: actor?.id ?? null, scheduledByKey: byKey, scheduledOn: new Date(), scheduledDigest: scheduleDigest(camp, when), scheduledRecipients: await liveReach(camp) })
    .where(eq(emailCampaigns.id, id));
  const { enqueueScheduledSend } = await import("./jobs.js");
  await enqueueScheduledSend(id, when);
  return { scheduledAt: when.toISOString() };
}

/**
 * Delete a DRAFT campaign, and only a draft: a duplicate, a test, a
 * wrong-audience draft saved by mistake.
 *
 * A SENT campaign is refused, and not out of caution. It is the record of what
 * actually went to members: member_communications references it with SET NULL,
 * so deleting it would leave every recipient's history saying an email arrived
 * from nothing identifiable. "Sent" is a fact about the outside world and this
 * table is where we keep it.
 *
 * Deleting a SCHEDULED draft is allowed. The queued pg-boss job is left in place
 * and no-ops — runScheduledSend already returns when the campaign is gone (its
 * "sent / unscheduled / gone" guard), so there is nothing to unwind.
 */
export async function deleteCampaign(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  const [camp] = await db.select({ status: emailCampaigns.status, subject: emailCampaigns.subject }).from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!camp) throw new ServiceError("not_found", "Unknown campaign");
  if (camp.status !== "draft" && !(await dispatchedNothing(id, camp.status))) {
    throw new ServiceError("invalid", "This campaign has been sent, so it stays as the record of what members received.");
  }
  const gone = await db.delete(emailCampaigns).where(eq(emailCampaigns.id, id)).returning({ id: emailCampaigns.id });
  if (gone.length > 0) await recordAuditIn(db, { actor, action: "campaign.draft_deleted", subjectLabel: camp.subject, detail: { campaignId: id } });
}

/**
 * A stopped send that no message ever left, so there is no record to keep.
 *
 * 🛑 THE RULE IS "IS THERE A RECORD", NOT "IS IT A DRAFT". The refusal above
 * protects what members actually received; a send cancelled before its first
 * message went out is a record of nothing, and an undeletable one sits at the
 * TOP of the Emails list (it sorts by send date) describing an email nobody
 * got. Cancelling during the countdown returns the campaign to a draft
 * outright (#619); this is the case one second later, where it cannot.
 *
 * `cancelled` only. A `failed` send is a record: SES was asked and refused, and
 * the office needs to be able to find out why a week later. And the test is
 * `sent_at` on the RECIPIENT rows, not the campaign's own tally — `sent_at` is
 * written by the sender at the moment a message is accepted (schema/email.ts),
 * so it answers "did anything leave" and nothing else does.
 */
async function dispatchedNothing(campaignId: string, status: string): Promise<boolean> {
  if (status !== "cancelled") return false;
  const [row] = await db
    .select({ dispatched: sql<number>`count(*) filter (where ${emailRecipients.sentAt} is not null)` })
    .from(emailRecipients)
    .where(eq(emailRecipients.campaignId, campaignId));
  return Number(row?.dispatched ?? 0) === 0;
}

/** Cancel a pending schedule (back to a plain draft). The queued job stays but
 *  no-ops — runScheduledSend sees scheduledAt cleared. */
export async function unscheduleCampaign(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown campaign");
  await db.update(emailCampaigns).set({ scheduledAt: null, scheduledBy: null, scheduledByKey: null, scheduledOn: null, scheduledDigest: null, scheduledRecipients: null }).where(eq(emailCampaigns.id, id));
}

const OFF_SCHEDULE = { scheduledAt: null, scheduledBy: null, scheduledByKey: null, scheduledOn: null, scheduledDigest: null, scheduledRecipients: null } as const;

/**
 * 🛑 A KEY'S SCHEDULED SEND GOES ONLY WHILE THE KEY COULD STILL ASK FOR IT
 * (pausing a key holds its sends, deleting it cancels them). Deleted (or ended
 * when AI access went): "deleted". Paused, or every key paused: "paused".
 * Past its expiry: "expired", and without Emails at Edit any more (or, for a
 * call, its area at Edit): "narrowed", each held as a pause is. Null: it goes. A schedule a person made has no key and is never stopped.
 */
export async function keyStopsSend(keyId: string, needs: "emails" | "events" | "journal" = "emails"): Promise<KeyStop | null> {
  const [k] = await db.select({ revokedAt: apiKeys.revokedAt, pausedAt: apiKeys.pausedAt, expiresAt: apiKeys.expiresAt, grants: apiKeys.grants }).from(apiKeys).where(eq(apiKeys.id, keyId)).limit(1);
  if (!k || k.revokedAt) return "deleted";
  // 🛑 A PAUSE WINS: this key's, or every key's, before any other reason.
  if (k.pausedAt) return "paused";
  const [all] = await db.select({ at: appSettings.apiKeysPausedAt }).from(appSettings).limit(1);
  if (all?.at) return "paused";
  if (k.expiresAt && k.expiresAt.getTime() <= Date.now()) return "expired";
  // `needs`: the access the send was scheduled under (a call's is its area's).
  if ((k.grants as Record<string, unknown> | null)?.[needs] !== "edit") return "narrowed";
  return null;
}

/** `keyStopsSend` as SQL, for a claim's WHERE: the key `keyId` may still send. */
export const keyLive = (keyId: SQL) => sql`(
  exists (select 1 from ${apiKeys} k where k.id = ${keyId} and k.revoked_at is null and k.paused_at is null
    and (k.expires_at is null or k.expires_at > now()) and k.grants->>'emails' = 'edit')
  and not exists (select 1 from ${appSettings} s where s.api_keys_paused_at is not null))`;
export const keyStillLive = sql`(${emailCampaigns.scheduledByKey} is null or ${keyLive(sql`${emailCampaigns.scheduledByKey}`)})`;

/**
 * Take one key-scheduled send off its schedule, back to a draft, with an
 * Activity entry: "cancelled" when the key was deleted, "held" when it was
 * paused or expired at the send's time. Only if it is still scheduled for `at` (or for
 * anything, when `at` is null), so two callers file it once.
 */
type KeyStop = "deleted" | "paused" | "expired" | "narrowed";
export const STOP_ACTION = {
  deleted: "campaign.schedule_cancelled_key_deleted",
  paused: "campaign.scheduled_send_held_key_paused",
  expired: "campaign.scheduled_send_held_key_expired",
  narrowed: "campaign.scheduled_send_held_key_narrowed",
} as const;

export async function takeOffSchedule(tx: DbOrTx, c: { id: string; subject: string }, keyName: string | null, why: KeyStop, at: Date | null): Promise<boolean> {
  const [done] = await tx
    .update(emailCampaigns)
    .set(OFF_SCHEDULE)
    .where(and(eq(emailCampaigns.id, c.id), eq(emailCampaigns.status, "draft"), at ? eq(emailCampaigns.scheduledAt, at) : isNotNull(emailCampaigns.scheduledAt)))
    .returning({ id: emailCampaigns.id });
  if (!done) return false;
  await recordAuditIn(tx, {
    actor: null,
    action: STOP_ACTION[why],
    subjectLabel: c.subject,
    detail: { campaignId: c.id, key: keyName },
  });
  return true;
}

/** How many emails a key has scheduled that have not gone yet. */
export async function keyScheduledSends(keyIds: string[]): Promise<Map<string, number>> {
  if (keyIds.length === 0) return new Map();
  const rows = await db
    .select({ key: emailCampaigns.scheduledByKey, n: sql<number>`count(*)::int` })
    .from(emailCampaigns)
    .where(and(inArray(emailCampaigns.scheduledByKey, keyIds), eq(emailCampaigns.status, "draft"), isNotNull(emailCampaigns.scheduledAt)))
    .groupBy(emailCampaigns.scheduledByKey);
  return new Map(rows.map((r) => [r.key!, Number(r.n)]));
}

/** A key deleted: every email it scheduled goes back to a draft, filed in
 *  Activity. Called after the key is ended, so a send firing meanwhile is
 *  refused by its own claim (`keyStillLive`). */
export async function cancelKeySends(tx: DbOrTx, keyId: string, keyName: string): Promise<number> {
  const rows = await tx
    .select({ id: emailCampaigns.id, subject: emailCampaigns.subject })
    .from(emailCampaigns)
    .where(and(eq(emailCampaigns.scheduledByKey, keyId), eq(emailCampaigns.status, "draft"), isNotNull(emailCampaigns.scheduledAt)));
  let n = 0;
  for (const c of rows) if (await takeOffSchedule(tx, c, keyName, "deleted", null)) n++;
  await haltKeySends(tx, [keyId]);
  return n;
}

/**
 * 🛑 A KEY'S SEND ALREADY GOING STOPS WITH THE KEY. Its campaign keeps the
 * key's stamp through the send, so pausing, deleting or narrowing the key, or
 * pausing every key, stops what has not left yet: in its countdown it goes
 * back to a draft (as the composer's Cancel does), and sending it is paused
 * (as the composer's Pause does), for a person to resume or cancel. Messages
 * in flight finish. `keyIds` "all" is every key's.
 */
export async function haltKeySends(outer: DbOrTx, keyIds: string[] | "all"): Promise<void> {
  if (keyIds !== "all" && keyIds.length === 0) return;
  // One transaction, so a person's re-send can't claim the draft between its
  // reset and the deleting of its queued recipients.
  await outer.transaction(async (tx) => {
    const stamped = keyIds === "all" ? isNotNull(emailCampaigns.scheduledByKey) : inArray(emailCampaigns.scheduledByKey, keyIds);
    const undone = await tx
      .update(emailCampaigns)
      .set({ status: "draft", sendsAt: null, sentAt: null, sentBy: null, recipientCount: 0, suppressedCount: 0, scheduledByKey: null })
      .where(and(stamped, eq(emailCampaigns.status, "starting")))
      .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
    for (const c of undone) {
      await tx.delete(emailRecipients).where(eq(emailRecipients.campaignId, c.id));
      await recordAuditIn(tx, { actor: null, action: "campaign.cancelled", subjectLabel: c.subject, detail: { campaignId: c.id, during: "countdown", sent: 0, returnedToDraft: true, stoppedWithKey: true } });
    }
    const paused = await tx
      .update(emailCampaigns)
      .set({ status: "paused" })
      .where(and(stamped, eq(emailCampaigns.status, "sending")))
      .returning({ id: emailCampaigns.id, subject: emailCampaigns.subject });
    for (const c of paused) await recordAuditIn(tx, { actor: null, action: "campaign.paused", subjectLabel: c.subject, detail: { campaignId: c.id, stoppedWithKey: true } });
  });
}
