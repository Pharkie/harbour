
import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, memberships, membershipTiers } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { AUTO_RENEWAL_OFF_REASONS, autoRenewalOffEmailDefault, isAutoRenewalOffReason, stripeCollects, type AutoRenewalOffReason } from "../lib/member-status.js";
import { periodLabel } from "../lib/registration-cycle.js";
import { QUOTED } from "./agent-changes.js";
import { countRead, personOf } from "./agent-people-changes.js";
import { recordAudit } from "./audit.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";

// MEMBERSHIP'S HELD CHANGES TO ONE PERSON (phase 3a): turning their
// auto-renewal off (`turn_off_auto_renewal`, the maintainer's 17 Oct ruling: membership
// staff, a reason, Stripe cancels at the period's end, the member emailed)
// and sending one UKCP renewal back with a query (`review_ukcp_renewal`).
// Built as services/agent-member-changes.ts: assert…, …Subject, …ForKey,
// through the services the screens call, audited "via key".

// ── Turning auto-renewal off ─────────────────────────────────────────────────

export const AUTO_RENEWAL_REASONS = AUTO_RENEWAL_OFF_REASONS.map((r) => r.value);

/** Whether the member is emailed: as asked, or as the dialog's box starts. */
const emailsThem = (reason: AutoRenewalOffReason, body: Record<string, unknown>): boolean => (typeof body.email_member === "boolean" ? body.email_member : autoRenewalOffEmailDefault(reason));

/** The membership Stripe renews, with its tier, or null. */
async function renewingMembership(memberId: string) {
  const { ownBillableMembership } = await import("./membership.js");
  const ms = await ownBillableMembership(memberId, new Date());
  if (!ms || !stripeCollects({ status: ms.status, renewalType: ms.renewalType, stripeSubscriptionId: ms.sub, cancelAt: ms.cancelAt })) return null;
  const [tier] = await db.select({ name: membershipTiers.name }).from(memberships).leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId)).where(eq(memberships.id, ms.id)).limit(1);
  return { ...ms, tier: tier?.name ?? "Membership" };
}

/**
 * May `actor` turn this member's auto-renewal off, as asked? People at Edit,
 * as the record's Turn off auto-renewal. A reason from the dialog's list.
 * Then a record on file whose membership Stripe is renewing by card.
 */
export async function assertAutoRenewalOff(actor: Actor, memberId: string, body: Record<string, unknown>) {
  assertSection(actor, "people", "write");
  if (!isAutoRenewalOffReason(body.reason)) throw new ServiceError("invalid", `Give a reason: ${AUTO_RENEWAL_REASONS.join(", ")}.`);
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  if (!person) throw new ServiceError("not_found", "No such person.");
  const ms = await renewingMembership(memberId);
  if (!ms) throw new ServiceError("invalid", "Nothing is renewing this membership by card.");
  return { person, ms, reason: body.reason, email: emailsThem(body.reason, body) };
}

/** Turn it off, as the owner allowed: the record's own Turn off auto-renewal. */
export async function autoRenewalOffForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; emailed: boolean }> {
  const plan = await assertAutoRenewalOff(actor, memberId, body);
  const { turnOffAutoRenewalForMember } = await import("./membership.js");
  const r = await turnOffAutoRenewalForMember(actor, memberId, { reason: plan.reason, email: plan.email });
  if (!r.ok) throw new ServiceError("invalid", r.error);
  return { person: plan.person, emailed: r.emailed };
}

// ── Sending a UKCP renewal back with a query ─────────────────────────────────

/** The renewal and its member, or null. */
async function renewalOf(renewalId: string) {
  if (!UUID_RE.test(renewalId)) return null;
  const [sub] = await db
    .select({ id: accreditationSubmissions.id, memberId: accreditationSubmissions.memberId, year: accreditationSubmissions.year, round: accreditationSubmissions.round, kind: accreditationSubmissions.kind, status: accreditationSubmissions.status, updatedAt: accreditationSubmissions.updatedAt })
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.id, renewalId))
    .limit(1);
  return sub ?? null;
}

const noteOf = (body: Record<string, unknown>): string => (typeof body.note === "string" ? body.note.trim() : "");

/**
 * May `actor` query this renewal, as asked? The UKCP file at Edit, as the
 * renewal's Query. The note is the key's words, sent to the member: at most
 * `QUOTED` characters, no link or web address, no phone number, nothing
 * hidden and no word mixing alphabets. Then a renewal the member has submitted, waiting for a
 * decision.
 */
export async function assertRenewalQuery(actor: Actor, renewalId: string, body: Record<string, unknown>) {
  assertCan(actor, "person.ukcp-file", "edit");
  const note = noteOf(body);
  const where = `query it in Harbour, signed in: ${baseUrl()}/admin/renewals`;
  const { assertKeyText } = await import("./agent-member-changes.js");
  assertKeyText("note", "", note, QUOTED, where);
  const sub = await renewalOf(renewalId);
  if (!sub) throw new ServiceError("not_found", "No such renewal. Name it by its id from ukcp_renewals_waiting.");
  await countRead(actor, [sub.memberId]);
  if (sub.status !== "submitted") throw new ServiceError("invalid", "That renewal isn't waiting for a decision.");
  const person = await personOf(sub.memberId);
  if (!person) throw new ServiceError("not_found", "No such renewal.");
  return { sub, person, note };
}

/** Query it, as the owner allowed: the renewal's own Query, which emails them. */
export async function renewalQueryForKey(actor: Actor, renewalId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; emailed: boolean }> {
  const plan = await assertRenewalQuery(actor, renewalId, body);
  const { reviewSubmission } = await import("./accreditation.js");
  const r = await reviewSubmission(actor, renewalId, "queried", plan.note || null);
  if (!r) throw new ServiceError("invalid", "That renewal isn't waiting for a decision.");
  await recordAudit({ actor, action: "accreditation.renewal_queried", subjectId: plan.sub.memberId, detail: { renewalId, period: periodLabel(plan.sub.year, plan.sub.round), emailed: r.emailed ? "yes" : "no" } });
  return { person: plan.person, emailed: r.emailed };
}
