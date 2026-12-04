
import { and, eq, inArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, memberNotes, members } from "../db/schema/index.js";
import { fullDate, pounds } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { renewalKindFor } from "../lib/reaccreditation.js";
import { isDayKey, isUkcpRound, periodLabel, type UkcpRound } from "../lib/registration-cycle.js";
import { countRead, personOf } from "./agent-people-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// PEOPLE'S HELD CHANGES TO ONE RECORD (phase 3b): deleting a staff note
// (`delete_staff_note`, can't be undone) and the UKCP register's fields
// (`set_ukcp_registration`: registered through the Society, the first
// registration date, the round). Built as services/agent-member-changes.ts:
// assert…, …Subject, …ForKey, through the services the screens call, audited
// "via key" by them.

type Person = NonNullable<Awaited<ReturnType<typeof personOf>>>;

// ── Deleting a staff note ────────────────────────────────────────────────────

/** The note, on this person's record, or null. */
async function noteOf(memberId: string, noteId: unknown) {
  if (typeof noteId !== "string" || !UUID_RE.test(noteId) || !UUID_RE.test(memberId)) return null;
  const [n] = await db.select().from(memberNotes).where(and(eq(memberNotes.id, noteId), eq(memberNotes.memberId, memberId))).limit(1);
  return n ?? null;
}

/**
 * May `actor` delete this note, as asked? People at Edit, as the record's
 * Notes (`deleteNote`), before anything is read. Then a note on this person's
 * own record.
 */
export async function assertNoteDelete(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: Person; note: NonNullable<Awaited<ReturnType<typeof noteOf>>> }> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  const note = person ? await noteOf(memberId, body.note_id) : null;
  if (!person || !note) throw new ServiceError("not_found", "No such note on this person's record. Name it by its id from get_person's staff_notes.");
  return { person, note };
}

/** Delete it, as the owner allowed: the record's own Notes delete, which audits it. */
export async function noteDeleteForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: Person; noteId: string }> {
  const plan = await assertNoteDelete(actor, memberId, body);
  const { deleteNote } = await import("./members.js");
  if (!(await deleteNote(actor, memberId, plan.note.id))) throw new ServiceError("not_found", "No such note on this person's record.");
  return { person: plan.person, noteId: plan.note.id };
}

// ── The UKCP register ────────────────────────────────────────────────────────

/** `set_ukcp_registration`'s arguments, by the `MemberUpdate` field each sets
 *  (services/members-update.ts). */
export const UKCP_ARGS = { registered: "ukcpRegistered", first_registered: "ukcpFirstRegistered", round: "ukcpRound" } as const;

/** The update the arguments ask for: only the fields given. */
export function ukcpUpdateOf(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(UKCP_ARGS).flatMap(([arg, field]) => (args[arg] !== undefined ? [[field, args[arg]]] : [])));
}

/** The register as it stands, and the renewals it moves (a draft, or one
 *  queried back: `followRoundCorrection`, `followKindCorrection`). */
async function registerOf(memberId: string) {
  const [m] = await db.select({ registered: members.ukcpRegistered, first: members.ukcpFirstRegistered, round: members.ukcpRound }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return null;
  const open = await db
    .select({ id: accreditationSubmissions.id, year: accreditationSubmissions.year, round: accreditationSubmissions.round, kind: accreditationSubmissions.kind, fee: accreditationSubmissions.feeAmountPennies, paid: accreditationSubmissions.feePaid, updatedAt: accreditationSubmissions.updatedAt })
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, memberId), inArray(accreditationSubmissions.status, ["draft", "queried"])));
  return { ...m, open };
}

type UkcpPlan = { person: Person; was: NonNullable<Awaited<ReturnType<typeof registerOf>>>; registered: boolean; first: string | null; round: UkcpRound; moves: Moves };

/**
 * May `actor` set these UKCP register fields, as asked? Each field at Edit
 * under its own permission (UKCP registration status; the UKCP file for the
 * date and round), as the record's save asks (`assertKeyMayChangeMember`),
 * before anything is read. Then a record on file, not archived, something
 * that changes, a date as UKCP holds it, and no open five-year renewal made
 * annual: that deletes the member's reflection, which a key never does.
 */
export async function assertUkcpRegister(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<UkcpPlan> {
  const update = ukcpUpdateOf(body);
  if (Object.keys(update).length === 0) throw new ServiceError("invalid", "Give registered, first_registered or round.");
  const { assertKeyMayChangeMember } = await import("./members.js");
  await assertKeyMayChangeMember(actor, memberId, update);
  if (body.registered !== undefined && typeof body.registered !== "boolean") throw new ServiceError("invalid", "registered is true or false.");
  if (body.round !== undefined && !isUkcpRound(body.round)) throw new ServiceError("invalid", "The round is june or october.");
  if (body.first_registered !== undefined && body.first_registered !== null && !(typeof body.first_registered === "string" && isDayKey(body.first_registered))) throw new ServiceError("invalid", "first_registered is a date (YYYY-MM-DD), or null to clear it.");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  const was = person ? await registerOf(memberId) : null;
  if (!person || !was) throw new ServiceError("not_found", "No such person.");
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived.");
  const registered = typeof body.registered === "boolean" ? body.registered : was.registered;
  const first = body.first_registered !== undefined ? ((body.first_registered as string | null) ?? null) : was.first;
  const round = isUkcpRound(body.round) ? body.round : was.round;
  const { londonDayKey } = await import("../lib/format.js");
  if (first && first > londonDayKey(new Date())) throw new ServiceError("invalid", "The first registration date can't be in the future.");
  if (registered === was.registered && first === was.first && round === was.round) throw new ServiceError("invalid", "Nothing would change: the register already says that.");
  const moves = await renewalMoves(was.open, first, round);
  return { person, was, registered, first, round, moves };
}

/** What the open renewals become: a line each, the renewals whose fee
 *  changes (whose started card payments are closed first), and those
 *  payments, bound. */
type Moves = { lines: string[]; refee: string[]; started: { id: string; sessionId: string | null; amountPennies: number }[] };

/** What each open renewal becomes: its period, its kind and an unpaid one's
 *  fee, with any card payment started at the old fee. */
async function renewalMoves(open: NonNullable<Awaited<ReturnType<typeof registerOf>>>["open"], first: string | null, round: UkcpRound): Promise<Moves> {
  const settings = await import("./settings.js");
  const { startedFeePayments } = await import("./accreditation-officer.js");
  const out: Moves = { lines: [], refee: [], started: [] };
  for (const sub of [...open].sort((a, b) => a.year - b.year)) {
    const kind = renewalKindFor(sub.year, first, round);
    if (sub.kind === "five_year" && kind === "annual") {
      throw new ServiceError("invalid", `That makes their five-year renewal for ${periodLabel(sub.year, sub.round)} an annual one, which deletes their reflection and summary: make this change in Harbour, signed in, on their record.`);
    }
    const parts: string[] = [];
    if (round !== sub.round) parts.push(`moves from ${periodLabel(sub.year, sub.round)} to ${periodLabel(sub.year, round)}`);
    if (kind !== sub.kind) {
      if (sub.paid) parts.push(`becomes the five-year re-accreditation, its fee staying ${pounds(sub.fee)}, already paid`);
      else {
        const fee = await settings.getUkcpReaccreditationFeePennies().catch(() => null);
        if (fee === null) throw new ServiceError("invalid", "The UKCP fees aren't set in Harbour, so their renewal's fee can't follow: set them in Settings first.");
        parts.push(`becomes the five-year re-accreditation${fee !== sub.fee ? `, its fee from ${pounds(sub.fee)} to ${pounds(fee)}` : ""}`);
        if (fee !== sub.fee) {
          out.refee.push(sub.id);
          const started = await startedFeePayments(sub.id);
          out.started.push(...started.map((c) => ({ id: c.id, sessionId: c.sessionId, amountPennies: c.amountPennies })));
          if (started.length > 0) parts.push(`(they started paying ${pounds(started[0]!.amountPennies)} by card on ${fullDate(started[0]!.createdAt)}: Harbour closes that payment page first, and if they have already paid on it, nothing changes)`);
        }
      }
    }
    if (parts.length) out.lines.push(`Their ${sub.kind === "five_year" ? "five-year" : "annual"} renewal for ${periodLabel(sub.year, sub.round)}, still open to them, ${parts.join(" and ")}`);
  }
  return out;
}

/** Set them, as the owner allowed: any card payment started at a fee that
 *  changes is closed first, then the record's own save, which audits the
 *  fields and moves the open renewals. */
export async function ukcpRegisterForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<UkcpPlan> {
  const plan = await assertUkcpRegister(actor, memberId, body);
  const { closeStartedFeePayments, FEE_STRIPE_UNKNOWN, withFeeLock } = await import("./accreditation-officer.js");
  const unknown = FEE_STRIPE_UNKNOWN.replace("the fee isn't recorded", "nothing is changed");
  // Under each re-feed renewal's fee lock, so no payment page opens at the
  // old fee between closing the started ones and the fee changing. The
  // renewals whose fee changes are read again inside it: one the member
  // started since the check holds no lock here, so nothing is changed.
  const done = await withFeeLock(plan.moves.refee, async () => {
    const now = await registerOf(memberId);
    if (!now) return null;
    const { refee } = await renewalMoves(now.open, plan.first, plan.round);
    if (refee.some((id) => !plan.moves.refee.includes(id))) throw new ServiceError("invalid", "They have just started a renewal, so nothing is changed: ask again if the register still needs it.");
    for (const id of refee) {
      const r = await closeStartedFeePayments(id);
      if (r === "unknown") throw new ServiceError("invalid", unknown);
      if (r === "paid") throw new ServiceError("invalid", "They have just paid their renewal's fee by card, so nothing is changed: ask again if the register still needs it.");
    }
    const { updateMember } = await import("./members.js");
    return updateMember(actor, memberId, ukcpUpdateOf(body));
  });
  if (done === "busy") throw new ServiceError("invalid", unknown);
  if (!done) throw new ServiceError("not_found", "No such person.");
  return plan;
}
