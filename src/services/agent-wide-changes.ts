
import { and, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, emailCampaigns, erasureRequests, events, members, savedViews } from "../db/schema/index.js";
import { ARRIVAL_ROUTES, isArrivalRoute, type ArrivalRoute } from "../lib/erasure.js";
import { DEFAULT_CAMPAIGN_CATEGORY, emailCategoryLabel, isEmailCategory } from "../lib/email-prefs.js";
import { baseUrl } from "../lib/env.js";
import { countOf, fullDateTime, joinAnd, londonDayKey, londonLocalToUtc } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { assertVisible, linksIn, lookalikesIn, phonesIn, QUOTED } from "./agent-changes.js";
import { recordAudit } from "./audit.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { campaignBodyText, type EmailBlock } from "./email-templates.js";
import { assertEventAccess } from "./event-access.js";

// PHASE C OF THE AGENT TOOLS: the changes that reach many
// people or cannot be undone. Built as phase B's are (services/agent-changes.ts):
//
//   assert…   the service's own gate, then everything that would refuse the
//             change, run before the hold (services/api-key-guard.ts
//             `PRE_HOLD_CHECKS`) and again when it runs;
//   …Subject  what the owner reads on their account page, from Harbour's own
//             records, with a SNAPSHOT of the state it was asked about, so a
//             change in between voids the yes (`holdSubject`);
//   the change itself, through the service the screen uses, as the key's
//             actor, audited "via key".
//
// 🛑 THE OWNER ALLOWS EXACTLY WHAT THEY SEE. An email is shown whole, every
// site it links to named; a list of renewals is shown whole. Anything too big
// to show is refused before the hold, never clipped.
//
// 🛑 THE SUPERADMINS' ALERT CARRIES `alertFacts`: counts and Harbour's own
// facts, never an email's words, a reason the key wrote or a site's name.
//
// Staff roles and superadmin stay refused to keys, always: nothing here grants
// a role, and a staff member's erasure request is a superadmin's, signed in.

/**
 * Refuse, before the hold, words a key wrote that the owner could not read as
 * they will be sent: a hidden character, more than a hold quotes, a link or web
 * address, a word mixing alphabets or a phone number. `where` says where it is
 * done instead.
 */
function assertPlainWords(field: string, text: string, where: string): void {
  assertVisible(field, "", text);
  if (text.length > QUOTED) throw new ServiceError("invalid", `The ${field} is too long to show in full: ${QUOTED} characters at most, or ${where}.`);
  if (linksIn(text).size > 0) throw new ServiceError("invalid", `A key can't put a link or web address in the ${field}: ${where}.`);
  if (lookalikesIn(text).size > 0) throw new ServiceError("invalid", `A key can't put a word that mixes alphabets, or one in punycode, in the ${field}: ${where}.`);
  if (phonesIn(text).size > 0) throw new ServiceError("invalid", `A key can't put a phone number in the ${field}: ${where}.`);
}

// ── Sending or scheduling an email campaign ──────────────────────────────────

/** The most of an email's words a hold shows. A longer one is sent in Harbour. */
export const BODY_SHOWN = 4_000;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const emailInHarbour = (id: string): string => `${baseUrl()}/admin/emails/${id}`;

/** Every word in an email's blocks: text, headings, buttons, captions, alt text. */
const blockWords = (blocks: EmailBlock[]): string =>
  blocks
    .flatMap((b) => Object.entries(b).filter(([k, v]) => k !== "type" && k !== "url" && k !== "href" && typeof v === "string"))
    .map(([, v]) => v as string)
    .join("\n");

/** The email's words as its hold quotes them: `campaignBodyText`, with each
 *  picture's alt text and the address it links to, which a reader sees or
 *  follows as surely as its caption. */
export function heldBodyText(blocks: EmailBlock[]): string {
  return blocks
    .map((b) => {
      if (b.type !== "image" && b.type !== "imageText") return campaignBodyText([b]);
      const parts = [b.type === "image" ? b.caption : null, b.alt ? `alt text: ${b.alt}` : null, b.type === "image" && b.href ? `links to ${b.href}` : null].filter(Boolean);
      const picture = parts.length > 0 ? `[Image: ${parts.join("; ")}]` : "[Image]";
      return b.type === "image" ? picture : [picture, b.text].filter(Boolean).join("\n\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

/** When a call asks for it to go: null for now, a Date for later, or "bad". */
function sendTimeOf(body: Record<string, unknown>): Date | null | "bad" {
  if (body.send_at === undefined) return null;
  if (typeof body.send_at !== "string" || !LOCAL.test(body.send_at)) return "bad";
  const when = londonLocalToUtc(body.send_at);
  return Number.isNaN(when.getTime()) ? "bad" : when;
}

type SendPlan = { camp: typeof emailCampaigns.$inferSelect; when: Date | null };

/**
 * May `actor` send or schedule this draft, as asked? Emails at Edit first, then
 * a draft that is a campaign of the office's own (not an issue's or a
 * conference's call), not already scheduled, ready to send (`assertSendable`),
 * to an audience the composer offers (never Everyone or Archived, never people
 * picked by hand), reaching somebody, with words the owner can read whole.
 */
export async function assertCampaignSend(actor: Actor, id: string, body: Record<string, unknown>, now: Date = new Date()): Promise<SendPlan> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "No such email draft.");
  const [camp] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!camp) throw new ServiceError("not_found", "No such email draft.");
  const inHarbour = `send it in Harbour: ${emailInHarbour(id)}`;
  if (camp.status !== "draft") throw new ServiceError("invalid", "This email has already been sent.");
  const { assertSendable, callCampaignOf, listAudiences, viewNarrowsNothing } = await import("./campaigns.js");
  if (await callCampaignOf(id)) throw new ServiceError("invalid", `This is a call for contributions or proposals: it goes on its own schedule, set in Harbour: ${emailInHarbour(id)}`);
  // A call taken off its schedule leaves its draft behind, with the call's words in it.
  const [withdrawn] = await db.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.action, "campaign.call_withdrawn"), sql`${auditLog.detail}->>'campaignId' = ${id}`)).limit(1);
  if (withdrawn) throw new ServiceError("invalid", `This email was a call for contributions or proposals, taken off its schedule: ${inHarbour}`);
  if (camp.scheduledAt) throw new ServiceError("invalid", `This email is already scheduled for ${fullDateTime(camp.scheduledAt)}. Change or cancel that in Harbour: ${emailInHarbour(id)}`);
  const { subject, audience } = assertSendable(camp);
  if (audience.kind === "members") throw new ServiceError("invalid", `This email goes to people picked by hand: ${inHarbour}`);
  const category = isEmailCategory(camp.category) ? camp.category : DEFAULT_CAMPAIGN_CATEGORY;
  // 🛑 DIRECT MESSAGES PASS EVERY CATEGORY OPT-OUT: a list or a past event's
  // bookers is not a direct message, and a key's bulk email honours them.
  if (category === "ad-hoc") throw new ServiceError("invalid", `A key can't send ${emailCategoryLabel(category)} to a list: they reach people whatever kinds of email they turned off. Choose another kind in Harbour: ${emailInHarbour(id)}`);
  const offered = (await listAudiences(actor, category)).find((a) => a.key === `${audience.kind}:${audience.id}`);
  // A shared view whose filter narrows nothing is Everyone by another name.
  const [view] = audience.kind === "view" ? await db.select({ filter: savedViews.filter }).from(savedViews).where(eq(savedViews.id, audience.id)).limit(1) : [];
  if (!offered || (view && viewNarrowsNothing(view.filter))) throw new ServiceError("invalid", `A key can't send to this email's audience. Choose another in Harbour: ${emailInHarbour(id)}`);
  if (offered.count === 0) throw new ServiceError("invalid", "Nobody in this email's audience would receive it now.");
  // The blocks as stored, as the hold shows them and the drain sends them:
  // `assertSendable` leaves out a block it counts as empty, such as a picture
  // with no address, whose caption and alt text still go.
  const stored = camp.blocks ?? [];
  const words = blockWords(stored);
  assertVisible("subject", "", subject);
  assertVisible("body", "", words);
  if (heldBodyText(stored).length > BODY_SHOWN) throw new ServiceError("invalid", `This email is too long to show its owner in full (${BODY_SHOWN} characters at most): ${inHarbour}`);
  if (lookalikesIn(`${subject}\n${heldBodyText(stored)}`).size > 0) throw new ServiceError("invalid", `This email has a word that mixes alphabets, or one in punycode: ${inHarbour}`);
  const when = sendTimeOf(body);
  if (when === "bad") throw new ServiceError("invalid", "Give the time to send it as YYYY-MM-DDTHH:mm, London time, or none to send it now.");
  if (when && when.getTime() < now.getTime() + 60_000) throw new ServiceError("invalid", "Pick a time at least a minute from now.");
  return { camp, when };
}

/** Send or schedule it, as the owner allowed: the composer's own send (with
 *  its wait before anything leaves) or schedule (which sends only what was
 *  scheduled), filed "Sent an email" or "Scheduled an email" via the key. */
export async function sendCampaignForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ id: string; scheduledFor: string | null; recipients: number | null; sendsAt: string | null }> {
  const plan = await assertCampaignSend(actor, id, body);
  const { scheduleCampaign, sendCampaign } = await import("./campaigns.js");
  if (plan.when) {
    const { scheduledAt } = await scheduleCampaign(actor, id, plan.when.toISOString());
    await recordAudit({ actor, action: "campaign.scheduled", subjectLabel: plan.camp.subject, detail: { campaignId: id, scheduledAt } });
    return { id, scheduledFor: scheduledAt, recipients: null, sendsAt: null };
  }
  const sent = await sendCampaign(actor, id);
  await recordAudit({ actor, action: "campaign.sent", subjectLabel: plan.camp.subject, detail: { campaignId: id, recipients: sent.recipientCount } });
  return { id, scheduledFor: null, recipients: sent.recipientCount, sendsAt: sent.sendsAt };
}

// ── Cancelling an event, with refunds ────────────────────────────────────────

const eventInHarbour = (id: string): string => `${baseUrl()}/admin/events/${id}`;
type CancelPlan = { title: string; reason: string | null };

const reasonOf = (body: Record<string, unknown>): string | null => (typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null);

/**
 * May `actor` cancel this event, as asked? Events at Edit on it first (a
 * Conference organiser's conferences). Then an event on the site, not already
 * cancelled and not over, and a reason, if one is given, the owner can read
 * as it will be emailed: short, plain, with no link.
 */
export async function assertEventCancel(actor: Actor, eventId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<CancelPlan> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db.select({ title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, cancelledAt: events.cancelledAt, published: events.published }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  if (ev.cancelledAt) throw new ServiceError("invalid", "This event is already cancelled.");
  if (!ev.published) throw new ServiceError("invalid", `This event is not on the site, so there is nobody to tell: a draft is deleted in Harbour, not cancelled: ${eventInHarbour(eventId)}`);
  if ((ev.endsAt ?? ev.startsAt).getTime() <= now.getTime()) throw new ServiceError("invalid", "This event is over, so it can't be cancelled.");
  const reason = reasonOf(body);
  if (reason) assertPlainWords("reason", reason, `cancel it in Harbour: ${eventInHarbour(eventId)}`);
  return { title: ev.title, reason };
}

/** Cancel it, as the owner allowed: the event screen's Cancel event
 *  (`cancelEvent`), which refunds and emails everyone booked and files "Event
 *  cancelled" (and each refund) via the key. */
export async function cancelEventForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ id: string; title: string; notified: number; refunded: number; refundFailures: number; refundsUnconfirmed: number }> {
  const plan = await assertEventCancel(actor, eventId, body);
  const { cancelEvent } = await import("./events.js");
  const done = await cancelEvent(actor, eventId, { reason: plan.reason ?? undefined });
  if (!done.ok) throw new ServiceError(done.reason === "not_found" ? "not_found" : "invalid", done.reason === "not_found" ? "No such event." : "This event is already cancelled.");
  return { id: eventId, title: plan.title, notified: done.notified, refunded: done.refunded, refundFailures: done.refundFailures, refundsUnconfirmed: done.refundsUnconfirmed };
}

// ── Starting an erasure request ──────────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const personInHarbour = (id: string): string => `${baseUrl()}/admin/people/${id}`;
type ErasurePlan = { receivedAt: Date; arrivedVia: ArrivalRoute };

/** When the request arrived: now, for today; midday London time for a day before. */
function receivedAtOf(body: Record<string, unknown>, now: Date): Date | null {
  const day = typeof body.received_on === "string" ? body.received_on : "";
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T12:00:00Z`))) return null;
  return day === londonDayKey(now) ? now : londonLocalToUtc(`${day}T12:00`);
}

async function erasurePerson(memberId: string) {
  const { heldRoles, rolesFrom } = await import("./staff-roles.js");
  const [p] = await db
    .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, deletedAt: members.deletedAt, filingState: members.filingState, createdAt: members.createdAt, held: heldRoles })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  return p ? { ...p, staff: rolesFrom(p.held).roles } : null;
}

/**
 * May `actor` log an erasure request for this person, as asked? People at Edit
 * first. Then a person not erased, holding no staff role (a superadmin's,
 * signed in), with no request open already, and the day and the way it
 * arrived. 🛑 IT STARTS THE REQUEST ONLY: staff review it and carry out the
 * erasure in Harbour.
 */
export async function assertErasureRequest(actor: Actor, memberId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<ErasurePlan> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  // The arguments first: no refusal after the lookup may differ by a person
  // without being counted.
  if (!isArrivalRoute(body.arrived_via)) throw new ServiceError("invalid", `How did the request arrive? One of ${joinAnd(ARRIVAL_ROUTES.map((r) => r.value))}.`);
  const receivedAt = receivedAtOf(body, now);
  if (!receivedAt) throw new ServiceError("invalid", "Give the day the request arrived as YYYY-MM-DD.");
  if (londonDayKey(receivedAt) > londonDayKey(now)) throw new ServiceError("invalid", "That day hasn't come yet.");
  const person = await erasurePerson(memberId);
  // 🛑 COUNTED AS A READ: every person on record costs the key one read of
  // people before anything about them shapes the answer.
  if (person) {
    const { countPeopleRead } = await import("./api-key-guard.js");
    const read = await countPeopleRead(actor, [memberId]);
    if (!read.ok) throw new ServiceError("rate_limited", read.error);
  }
  if (!person || person.deletedAt) throw new ServiceError("not_found", "No such person.");
  const [open] = await db.select({ id: erasureRequests.id }).from(erasureRequests).where(and(eq(erasureRequests.memberId, memberId), isNull(erasureRequests.dischargedAt))).limit(1);
  // The refusal names its reason, as merge_people's does: the person was
  // counted as read above, and the tool's description says both already.
  if (person.staff.length > 0) throw new ServiceError("forbidden", `A key can't log an erasure request for someone with staff access. Open them in Harbour: ${personInHarbour(memberId)}`);
  if (open) throw new ServiceError("forbidden", `This person has an erasure request open already: erasure_requests lists it. Open them in Harbour: ${personInHarbour(memberId)}`);
  return { receivedAt, arrivedVia: body.arrived_via };
}

/** Log it, as the owner allowed: the record's Log an erasure request
 *  (`logErasureRequest`), which archives the record and files "Erasure request
 *  logged" via the key. */
export async function requestErasureForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ id: string; requestId: string; dueAt: string }> {
  const plan = await assertErasureRequest(actor, memberId, body);
  const { logErasureRequest } = await import("./erasure-requests.js");
  const req = await logErasureRequest(actor, memberId, { receivedAt: plan.receivedAt, arrivedVia: plan.arrivedVia });
  return { id: memberId, requestId: req.id, dueAt: req.dueAt };
}

// ── Approving UKCP renewals ──────────────────────────────────────────────────

/** The most renewals one call approves: a list the owner reads whole. */
export const MOST_RENEWALS = 50;
const QUEUE = (): string => `${baseUrl()}/admin/renewals`;

const renewalIdsOf = (body: Record<string, unknown>): unknown[] => (Array.isArray(body.renewal_ids) ? body.renewal_ids : []);

/**
 * May `actor` approve exactly these renewals, as asked? The UKCP file at Edit
 * first. Then each must be waiting for a decision, complete, any fee owed paid,
 * confirmed by every supervisor it names, and declare nothing to read: anything else is a
 * person's to decide, in Harbour.
 */
export async function assertRenewalApprovals(actor: Actor, body: Record<string, unknown>): Promise<string[]> {
  assertCan(actor, "person.ukcp-file", "edit");
  const asked = renewalIdsOf(body);
  if (asked.length === 0 || asked.some((i) => typeof i !== "string" || !UUID_RE.test(i))) throw new ServiceError("invalid", "Name the renewals to approve by their ids, from ukcp_renewals_waiting.");
  const ids = [...new Set(asked as string[])];
  if (ids.length > MOST_RENEWALS) throw new ServiceError("invalid", `Approve at most ${MOST_RENEWALS} renewals in one call.`);
  const { feeOwed, listSubmissionsForReview } = await import("./accreditation.js");
  const queue = new Map((await listSubmissionsForReview(actor)).map((i) => [i.id, i]));
  const problems: string[] = [];
  for (const id of ids) {
    const item = queue.get(id);
    // The most particular reason first: an unconfirmed supervisor also leaves
    // the renewal incomplete.
    if (!item) problems.push(`${id} isn't waiting for a decision`);
    // No self-approval (services/accreditation.ts `reviewSubmission`).
    else if (item.memberId === actor?.id) problems.push(`${id} is your own renewal, which another reviewer approves`);
    else if (item.disclosures.length > 0) problems.push(`${id} declares something to read`);
    else if (item.supervision.total === 0 || item.supervision.confirmed < item.supervision.total) problems.push(`${id} is waiting for a supervisor's confirmation`);
    else if (!item.complete) problems.push(`${id} isn't complete`);
    else if (feeOwed(item.fee)) problems.push(`${id}'s fee isn't paid`);
  }
  if (problems.length > 0) throw new ServiceError("invalid", `Nothing was asked: ${problems.join("; ")}. Decide ${problems.length === 1 ? "it" : "them"} in Harbour: ${QUEUE()}`);
  return ids;
}

/** Approve them, as the owner allowed: the queue's Approve selected
 *  (`approveSubmissions`), each emailed, filed "Approved UKCP renewals" via
 *  the key. */
export async function approveRenewalsForKey(actor: Actor, body: Record<string, unknown>): Promise<{ approved: number; ids: string[] }> {
  const ids = await assertRenewalApprovals(actor, body);
  const { approveSubmissions } = await import("./accreditation.js");
  const { approved } = await approveSubmissions(actor, ids);
  await recordAudit({ actor, action: "accreditation.renewals_approved", subjectLabel: countOf(approved, "UKCP renewal"), detail: { approved, renewalIds: ids } });
  return { approved, ids };
}
