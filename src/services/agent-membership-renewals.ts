
import { and, eq, gt, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationAdminItems, accreditationSubmissions, memberships, membershipTiers, supervisionArrangements } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { isPlainEmail } from "../lib/plain-email.js";
import { lastDayPaidKey } from "../lib/member-admin.js";
import { QUOTED } from "./agent-changes.js";
import { countRead, personOf } from "./agent-people-changes.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";

// MEMBERSHIP'S HELD DECISIONS (phase 3b): a free first year approved or
// declined (`decide_free_year`; the offer is switched off, and the tool
// refuses while it is), and a UKCP renewal's own items (`ukcp_renewal_items`):
// its fee recorded as paid by other means, the Registration Officer's notes,
// and asking a supervisor to confirm. Built as
// services/agent-membership-changes.ts: assert…, …Subject, …ForKey, through
// the services the screens call.

type Person = NonNullable<Awaited<ReturnType<typeof personOf>>>;

// ── A free first year ────────────────────────────────────────────────────────

export const FREE_YEAR_DECISIONS = ["approve", "decline"] as const;
type Decision = (typeof FREE_YEAR_DECISIONS)[number];
const isDecision = (v: unknown): v is Decision => v === "approve" || v === "decline";
const reasonOf = (body: Record<string, unknown>): string => (typeof body.reason === "string" ? body.reason.trim() : "");

export const FREE_YEAR_OFF = "The free first year is switched off: no membership tier offers it. An application from before is decided in Harbour, signed in, on the person's record.";

/** Whether any tier in use offers a free first year: the switch. */
async function freeYearOn(): Promise<boolean> {
  const [t] = await db.select({ id: membershipTiers.id }).from(membershipTiers).where(and(isNull(membershipTiers.archivedAt), gt(membershipTiers.introductoryFreeMonths, 0))).limit(1);
  return Boolean(t);
}

/** The application with its tier's offer, as `approveFreeYear` reads it. */
async function applicationOf(memberId: string) {
  const { readApplication } = await import("./free-year.js");
  const app = await readApplication(memberId);
  if (!app) return null;
  const [t] = await db
    .select({ months: membershipTiers.introductoryFreeMonths, archivedAt: membershipTiers.archivedAt, fee: membershipTiers.pricePennies })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.id, app.membershipId))
    .limit(1);
  return { app, months: t?.months ?? 0, tierArchived: t?.archivedAt != null, fee: t?.fee ?? 0 };
}

/**
 * May `actor` decide this application, as asked? People at Edit, as the
 * record's Approve and Decline, before anything is read; then the switch: a
 * key is refused while no tier offers a free first year. Then an application
 * waiting for approval (its address confirmed), on a record that isn't
 * archived, on a tier still offering it; a decline's reason is the key's
 * words, emailed to the applicant, so it holds no link, phone number or
 * hidden character.
 */
export async function assertFreeYearDecision(actor: Actor, memberId: string, body: Record<string, unknown>) {
  assertSection(actor, "people", "write");
  if (!isDecision(body.decision)) throw new ServiceError("invalid", 'Say whether this is an "approve" or a "decline".');
  const reason = reasonOf(body);
  const where = `decline it in Harbour, signed in, on their record`;
  if (body.decision === "decline") {
    if (!reason) throw new ServiceError("invalid", "Say why, in a sentence the applicant will read.");
    const { assertKeyText } = await import("./agent-member-changes.js");
    assertKeyText("reason", "", reason, QUOTED, where);
  } else if (reason) throw new ServiceError("invalid", "A reason goes with a decline only.");
  if (!(await freeYearOn())) throw new ServiceError("invalid", FREE_YEAR_OFF);
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  const found = person ? await applicationOf(memberId) : null;
  if (!person || !found) throw new ServiceError("not_found", "This person hasn't applied for a free first year.");
  if (found.app.stage !== "awaiting_approval") {
    throw new ServiceError("invalid", found.app.stage === "awaiting_verification" ? "They haven't confirmed their email address yet." : "That application isn't waiting for a decision: a decided one is changed in Harbour, signed in.");
  }
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived.");
  if (body.decision === "approve") {
    if (found.tierArchived) throw new ServiceError("invalid", `${found.app.tierName} is archived, so nobody can be approved onto it.`);
    if (found.months <= 0) throw new ServiceError("invalid", `${found.app.tierName} no longer offers a free first year.`);
  }
  return { person, ...found, decision: body.decision, reason };
}

/** Decide it, as the owner allowed: the record's own Approve or Decline,
 *  which audits it and emails the applicant. */
export async function freeYearForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: Person; decision: Decision; freeUntil: string | null }> {
  const plan = await assertFreeYearDecision(actor, memberId, body);
  const { approveFreeYear, declineFreeYear } = await import("./free-year.js");
  if (plan.decision === "approve") {
    const done = await approveFreeYear(actor, memberId);
    return { person: plan.person, decision: "approve", freeUntil: done.freeUntil ? lastDayPaidKey(done.freeUntil) : null };
  }
  await declineFreeYear(actor, memberId, plan.reason);
  return { person: plan.person, decision: "decline", freeUntil: null };
}

// ── A UKCP renewal's items ───────────────────────────────────────────────────

export const RENEWAL_ITEM_ACTIONS = ["mark_fee_paid", "add_note", "delete_item", "ask_supervisor"] as const;
type ItemAction = (typeof RENEWAL_ITEM_ACTIONS)[number];
const isItemAction = (v: unknown): v is ItemAction => typeof v === "string" && (RENEWAL_ITEM_ACTIONS as readonly string[]).includes(v);
const noteOf = (body: Record<string, unknown>): string => (typeof body.note === "string" ? body.note.trim() : "");

async function submissionOf(renewalId: string) {
  if (!UUID_RE.test(renewalId)) return null;
  const [sub] = await db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.id, renewalId)).limit(1);
  return sub ?? null;
}

const arg = (body: Record<string, unknown>, k: string): string => (typeof body[k] === "string" ? (body[k] as string) : "");

/** The item, the supervisor and any payment started by card, each as this action needs. */
async function targetsOf(sub: NonNullable<Awaited<ReturnType<typeof submissionOf>>>, action: ItemAction, body: Record<string, unknown>) {
  if (action === "delete_item") {
    const id = arg(body, "item_id");
    if (!UUID_RE.test(id)) return { item: null };
    const [item] = await db.select().from(accreditationAdminItems).where(and(eq(accreditationAdminItems.id, id), eq(accreditationAdminItems.submissionId, sub.id))).limit(1);
    return { item: item ?? null };
  }
  if (action === "ask_supervisor") {
    const id = arg(body, "supervisor_id");
    if (!UUID_RE.test(id)) return { supervisor: null };
    const [sv] = await db.select().from(supervisionArrangements).where(and(eq(supervisionArrangements.id, id), eq(supervisionArrangements.submissionId, sub.id))).limit(1);
    return { supervisor: sv ?? null };
  }
  if (action === "mark_fee_paid") {
    const { startedFeePayments } = await import("./accreditation-officer.js");
    return { started: await startedFeePayments(sub.id) };
  }
  return {};
}

/**
 * May `actor` make this change to a renewal, as asked? The UKCP file at Edit,
 * as the renewal's own buttons, before anything is read. A note is the key's
 * words, shown to the member when shared: at most `QUOTED` characters, no
 * link, phone number or hidden character, and no file (a file is added in
 * Harbour). Then the renewal, and what the action needs: a fee still owed;
 * an item on this renewal; a supervisor it names, with an address to email
 * and a renewal not yet decided.
 */
export async function assertRenewalItem(actor: Actor, renewalId: string, body: Record<string, unknown>) {
  assertCan(actor, "person.ukcp-file", "edit");
  if (!isItemAction(body.action)) throw new ServiceError("invalid", `Say which: ${RENEWAL_ITEM_ACTIONS.join(", ")}.`);
  const action = body.action;
  const note = noteOf(body);
  if (action === "add_note") {
    if (!note) throw new ServiceError("invalid", "A note needs some words.");
    const { assertKeyText } = await import("./agent-member-changes.js");
    assertKeyText("note", "", note, QUOTED, `add it in Harbour, signed in: ${baseUrl()}/admin/renewals`);
    if (body.shared !== undefined && typeof body.shared !== "boolean") throw new ServiceError("invalid", "shared is true or false.");
  } else if (note || body.shared !== undefined) throw new ServiceError("invalid", "A note goes with add_note only.");
  if (action !== "delete_item" && body.item_id !== undefined) throw new ServiceError("invalid", "item_id goes with delete_item only.");
  if (action !== "ask_supervisor" && body.supervisor_id !== undefined) throw new ServiceError("invalid", "supervisor_id goes with ask_supervisor only.");
  const sub = await submissionOf(renewalId);
  if (!sub) throw new ServiceError("not_found", "No such renewal. Name it by its id from ukcp_renewal.");
  await countRead(actor, [sub.memberId]);
  const person = await personOf(sub.memberId);
  if (!person) throw new ServiceError("not_found", "No such renewal.");
  const t = await targetsOf(sub, action, body);
  if (action === "mark_fee_paid") {
    if (sub.feePaid) throw new ServiceError("invalid", "Its fee is already paid.");
    if (sub.feeAmountPennies <= 0) throw new ServiceError("invalid", "This renewal has no fee to pay.");
  }
  if (action === "delete_item" && !t.item) throw new ServiceError("not_found", "No such note or file on this renewal. Name it by its id from ukcp_renewal's admin_items.");
  if (action === "ask_supervisor") {
    if (!t.supervisor) throw new ServiceError("not_found", "No such supervisor on this renewal. Name them by their id from ukcp_renewal's supervisors.");
    if (sub.status === "approved") throw new ServiceError("invalid", "This renewal is approved: asking a supervisor again would clear a confirmation it was approved on.");
    if (!t.supervisor.supervisorEmail?.trim()) throw new ServiceError("invalid", "They gave no email address for this supervisor: ask them in Harbour, signed in, where you can copy the link.");
    // The address is the member's own words: one the owner can't read as a
    // plain address is asked in Harbour, signed in.
    if (!isPlainEmail(t.supervisor.supervisorEmail.trim())) throw new ServiceError("invalid", "The supervisor's address they gave isn't a plain email address: ask them in Harbour, signed in.");
    const { isEmailConfigured } = await import("./email.js");
    if (!isEmailConfigured()) throw new ServiceError("invalid", "Harbour isn't sending email, so the supervisor can't be asked from here: ask them in Harbour, signed in.");
  }
  return { sub, person, action, note, shared: body.shared === true, ...t };
}

/** Make it, as the owner allowed: the renewal's own buttons, through the
 *  services they call, which audit each change once. */
export async function renewalItemForKey(actor: Actor, renewalId: string, body: Record<string, unknown>): Promise<{ person: Person; action: ItemAction; done: Record<string, unknown> }> {
  const plan = await assertRenewalItem(actor, renewalId, body);
  const officer = await import("./accreditation-officer.js");
  if (plan.action === "mark_fee_paid") {
    // Closes any card payment they started first (`closeStartedFeePayments`).
    const r = await officer.payRegistrationFee(actor, renewalId);
    if (!r) throw new ServiceError("not_found", "No such renewal.");
    if (r.byCard) {
      // Read back from the renewal, not assumed from the card payment.
      const [now] = await db.select({ paid: accreditationSubmissions.feePaid }).from(accreditationSubmissions).where(eq(accreditationSubmissions.id, renewalId)).limit(1);
      return { person: plan.person, action: plan.action, done: { fee_paid: now?.paid ?? false, recorded: false, note: "They had just paid it by card, so nothing was recorded." } };
    }
    return { person: plan.person, action: plan.action, done: { fee_paid: true, recorded: true, amount_pennies: plan.sub.feeAmountPennies } };
  }
  if (plan.action === "add_note") {
    const view = await officer.addAdminItem(actor, renewalId, { visibleToMember: plan.shared, body: plan.note });
    if (!view) throw new ServiceError("not_found", "No such renewal.");
    const added = [...view.adminItems].reverse().find((i) => i.body === plan.note);
    return { person: plan.person, action: plan.action, done: { added: true, item_id: added?.id ?? null, shared: plan.shared } };
  }
  if (plan.action === "delete_item") {
    if (!(await officer.deleteAdminItem(actor, plan.item!.id))) throw new ServiceError("not_found", "No such note or file on this renewal.");
    return { person: plan.person, action: plan.action, done: { deleted: true, item_id: plan.item!.id } };
  }
  const { requestSupervisorConfirmation } = await import("./accreditation-supervision.js");
  const r = await requestSupervisorConfirmation(actor, plan.supervisor!.id, { baseUrl: baseUrl() });
  if (!r) throw new ServiceError("not_found", "No such supervisor on this renewal.");
  // 🛑 NEVER THE LINK: one that was not emailed comes back to the screen alone
  // (requestSupervisorConfirmation), so a key never holds a way to confirm on
  // the supervisor's behalf.
  return { person: plan.person, action: plan.action, done: { emailed: r.emailed, ...(r.emailed ? {} : { note: "The email didn't go: ask them again in Harbour, signed in, where you can copy the link." }) } };
}
