import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventPeople, eventProposalClaims, eventProposals, events, formSubmissions, memberCommunications, members } from "../db/schema/index.js";
import { forKey } from "../lib/api-key-grants.js";
import { readsPersonEvent, roleCan, roleCanEvent } from "../lib/capabilities.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { callState, maxProposalBodyBytes, proposalErrors, readProposalPost, SESSION_KIND_LABEL, validateProposalCore, type CallState } from "../lib/conference-proposals.js";
import {
  DECISION_LABEL,
  isProposalDecision,
  MAX_DECISION_NOTE,
  PRIVACY_CASE_PATTERN,
  proposalAnswer,
  proposalsCsvFilename,
  proposalsCsvTable,
  type ProposalDecision,
  type ProposalDetail,
  type ProposalRow,
  type ProposalsList,
} from "../lib/proposal-review.js";
import { baseUrl } from "../lib/env.js";
import { bytesMatchMime } from "../lib/file-signatures.js";
import { answerField, answerText, FILE_DEFAULTS, FILE_TYPE_ACCEPT, fileTypesPhrase, type FormQuestion, type RawAnswer, type StoredFile } from "../lib/forms.js";
import { londonDayKey } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf, withoutTitle } from "../lib/member-name.js";
import { announceAudit, recordAudit, recordAuditIn } from "./audit.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, eventRefusal } from "./event-access.js";
import { eventGuests, eventPeopleForEditor, setEventPeople } from "./event-people.js";
import { activeQuestions, copyForm, createForm, deleteFormIfUnanswered, readSubmission, readSubmissions, saveSubmission } from "./forms.js";
import { deleteObject, getObject, putObject } from "./storage.js";

// AN EVENT'S CALL FOR PROPOSALS — the host side of the form builder
// (docs/conference-proposals.md). The form is a general one (services/forms.ts)
// and knows nothing about the event; the event points at it through
// `events.proposals_form_id`, and this file is the only place that link is made.
//
// 🛑 WHO MAY EDIT the questions: whoever may write to the event, which is
// Events staff on any event and a Conference organiser on a conference
// (services/event-access.ts; services/forms.ts asks it for an Events form).
// WHO MAY REVIEW the proposals: `canReviewProposals`, below.

const formTitle = (eventTitle: string) => `Call for proposals: ${eventTitle}`;

/** The event's proposal form, or null before anybody has added a question. */
export async function getEventProposalForm(actor: Actor, eventId: string): Promise<{ formId: string | null }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "read");
  const [ev] = await db.select({ formId: events.proposalsFormId }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  return { formId: ev.formId };
}

/**
 * The event's proposal form, made on first use. The builder calls this when the
 * first question is added, so an event nobody has touched carries no empty form.
 *
 * Locked on the event row, so two first questions added at once make one form.
 */
export async function ensureEventProposalForm(actor: Actor, eventId: string): Promise<{ formId: string }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  return db.transaction(async (tx) => {
    const [ev] = await tx
      .select({ title: events.title, formId: events.proposalsFormId })
      .from(events)
      .where(eq(events.id, eventId))
      .for("update")
      .limit(1);
    if (!ev) throw new ServiceError("not_found", "No such event.");
    if (ev.formId) return { formId: ev.formId };
    const { id } = await createForm(actor, { title: formTitle(ev.title), section: "events" }, tx);
    await tx.update(events).set({ proposalsFormId: id }).where(eq(events.id, eventId));
    return { formId: id };
  });
}

/**
 * Give a duplicated event a copy of the original's questions, so next year's
 * conference starts from this year's form. Called by `duplicateEvent`; does
 * nothing when the original has no form.
 */
export async function copyEventProposalForm(actor: Actor, fromEventId: string, toEventId: string): Promise<void> {
  const [from] = await db.select({ formId: events.proposalsFormId }).from(events).where(eq(events.id, fromEventId)).limit(1);
  if (!from?.formId) return;
  const [to] = await db.select({ title: events.title }).from(events).where(eq(events.id, toEventId)).limit(1);
  if (!to) return;
  await db.transaction(async (tx) => {
    const { id } = await copyForm(actor, from.formId!, formTitle(to.title), tx);
    await tx.update(events).set({ proposalsFormId: id }).where(eq(events.id, toEventId));
  });
}

/** After an event is deleted: its form goes too, unless somebody answered it. */
export async function dropProposalFormOf(formId: string | null): Promise<void> {
  if (formId) await deleteFormIfUnanswered(formId);
}

// ── The closing day ──────────────────────────────────────────────────────────

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
/** "2027-03-01", and a real day: `2027-02-30` is refused rather than rolled on. */
const isDayKey = (v: string): boolean => DAY_KEY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/**
 * Set the last day the call takes proposals, or clear it. Setting it is what
 * OPENS the call (lib/conference-proposals.ts, `callState`); clearing it takes
 * the form off the public page. A day in the past closes the call now.
 */
export async function setProposalsCloseOn(actor: Actor, eventId: string, closeOn: string | null): Promise<{ closeOn: string | null }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  if (closeOn !== null && !isDayKey(closeOn)) throw new ServiceError("invalid", "Choose a date.");
  const [before] = await db.select({ closeOn: events.proposalsCloseOn }).from(events).where(eq(events.id, eventId)).limit(1);
  const [row] = await db.update(events).set({ proposalsCloseOn: closeOn }).where(eq(events.id, eventId)).returning({ closeOn: events.proposalsCloseOn });
  if (!row) throw new ServiceError("not_found", "No such event.");
  // The call's emails follow its closing day, the way an issue's calls follow
  // its deadline (services/conference-calls.ts). Imported late: that file
  // imports campaigns.ts, which a public proposal route has no need to load.
  if ((before?.closeOn ?? null) !== row.closeOn) {
    const { syncConferenceCalls } = await import("./conference-calls.js");
    await syncConferenceCalls(actor, eventId, before?.closeOn ?? null);
  }
  return { closeOn: row.closeOn };
}

// ── The call, as the public meets it ────────────────────────────────────────

export type PublicCall = {
  eventId: string;
  slug: string;
  title: string;
  startsAt: Date;
  formId: string;
  /** The last day, as a London calendar day ("2027-03-01"). */
  closesOn: string;
  state: Exclude<CallState, "none">;
  questions: FormQuestion[];
};

async function callFor(where: SQL, now: Date): Promise<PublicCall | null> {
  const [ev] = await db
    .select({
      id: events.id,
      slug: events.slug,
      title: events.title,
      startsAt: events.startsAt,
      published: events.published,
      cancelledAt: events.cancelledAt,
      formId: events.proposalsFormId,
      closeOn: events.proposalsCloseOn,
    })
    .from(events)
    .where(where)
    .limit(1);
  if (!ev?.formId) return null;
  const questions = await activeQuestions(ev.formId);
  const state = callState({ closeOn: ev.closeOn, today: londonDayKey(now), questions: questions.length, published: ev.published, cancelled: ev.cancelledAt != null });
  if (state === "none" || !ev.closeOn) return null;
  return { eventId: ev.id, slug: ev.slug, title: ev.title, startsAt: ev.startsAt, formId: ev.formId, closesOn: ev.closeOn, state, questions };
}

/** The call on a published event, for the propose page. Null when there is
 *  nothing to show: no closing day, no questions, or the event is not live. */
export async function publicCall(slug: string, now: Date = new Date()): Promise<PublicCall | null> {
  if (!slug) return null;
  return callFor(eq(events.slug, slug), now);
}

/** The same, by id, for the event page's own block. */
export async function publicCallForEvent(eventId: string, now: Date = new Date()): Promise<PublicCall | null> {
  if (!UUID_RE.test(eventId)) return null;
  return callFor(eq(events.id, eventId), now);
}

/**
 * 🛑 WHAT THE UPLOAD ROUTE KNOWS BEFORE IT READS A BYTE: whether the call is
 * open and how large a post this form can take (docs/conventions.md, "An upload
 * route authorises BEFORE it reads the body"). It reads the event and its
 * questions, never the request.
 */
export async function proposalPostGate(eventId: string, now: Date = new Date()): Promise<{ slug: string; open: boolean; maxBytes: number } | null> {
  const call = await publicCallForEvent(eventId, now);
  if (!call) return null;
  return { slug: call.slug, open: call.state === "open", maxBytes: maxProposalBodyBytes(call.questions) };
}

// ── Sending a proposal ──────────────────────────────────────────────────────

/** A stored file's extension, from the one type list the form allows. */
const EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** What the person called the file, without any path a browser put on it. */
const cleanName = (name: string): string =>
  (name.split(/[\\/]/).pop() ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200) || "file";

export type SubmitResult = { ok: true; proposalId: string } | { ok: false; reason: "closed" } | { ok: false; reason: "invalid"; errors: Record<string, string> };

/**
 * Take a proposal: the fixed core, the organisers' questions, and any files.
 *
 * WHO: a signed-in person's own record, never a name or email they type
 * ("never ask a member for something the Society already holds"); anybody
 * else gives a name and email and is a guest.
 *
 * 🛑 A GUEST IS NEVER LINKED TO A MEMBER BY THE ADDRESS THEY TYPED. Nothing
 * here looks the address up at all, so neither the
 * answer nor the time it takes can say whether it belongs to somebody: the
 * receipt, which is where a match makes a difference, is sent from a queue
 * (`sendProposalReceipt`).
 *
 * Checked in full before anything is stored, with the same rules the form
 * applied in the browser (lib/conference-proposals.ts); files are then stored,
 * and the submission and proposal written in one transaction. A failure after
 * the files are stored removes them.
 */
export async function submitProposal(
  input: { eventId: string; actor: Actor; getAll: (name: string) => (string | File)[] },
  now: Date = new Date(),
): Promise<SubmitResult> {
  const call = await publicCallForEvent(input.eventId, now);
  if (!call) throw new ServiceError("not_found", "No such call for proposals.");
  if (call.state !== "open") return { ok: false, reason: "closed" };

  const [member] = input.actor?.id
    ? await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, input.actor.id), isNull(members.deletedAt)))
        .limit(1)
    : [];
  const guest = !member;

  const { questions } = call;
  const read = readProposalPost(input.getAll, questions, guest);
  const errors = proposalErrors(questions, read, guest);

  // The bytes, checked against the type the browser declared: a file called
  // .pdf that is not one is refused with the same words as a wrong type.
  const bytes = new Map<File, Uint8Array>();
  for (const q of questions) {
    if (q.kind !== "file") continue;
    const chosen = read.files[q.id] ?? [];
    for (const f of chosen) bytes.set(f, new Uint8Array(await f.arrayBuffer()));
    const field = answerField(q.id);
    if (errors[field]) continue;
    const types = q.fileTypes ?? FILE_DEFAULTS.fileTypes;
    const allowed = new Set(types.flatMap((t) => FILE_TYPE_ACCEPT[t].mime));
    if (chosen.some((f) => !allowed.has(f.type) || !bytesMatchMime(bytes.get(f)!, f.type))) errors[field] = `Upload ${fileTypesPhrase(types)} only.`;
  }
  if (Object.keys(errors).length > 0) return { ok: false, reason: "invalid", errors };

  const core = validateProposalCore(read.core, { guest });
  if (!core.ok) return { ok: false, reason: "invalid", errors: core.errors };

  const stored: string[] = [];
  try {
    const raw: Record<string, RawAnswer> = { ...read.answers };
    for (const q of questions) {
      if (q.kind !== "file") continue;
      const files: StoredFile[] = [];
      for (const f of read.files[q.id] ?? []) {
        const key = `forms/${call.formId}/${randomUUID()}.${EXT[f.type] ?? "bin"}`;
        if (!(await putObject(key, bytes.get(f)!, f.type))) throw new Error("A proposal's file could not be stored.");
        stored.push(key);
        files.push({ key, name: cleanName(f.name), bytes: f.size, type: f.type });
      }
      raw[q.id] = files;
    }

    const proposalId = await db.transaction(async (tx) => {
      // Serialise a guest insert with retirement of the same address
      // (members_preserve_guest_proposals), without looking up a member.
      if (core.value.guest) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('proposal:' || lower(trim(${core.value.guest.email})), 0))`);
      const saved = await saveSubmission(call.formId, raw, { tx });
      // The questions changed between the check and the save. Rare enough that
      // the answer is to ask again rather than to reconcile.
      if (!saved.ok) throw new StaleForm(saved.errors);
      const [row] = await tx
        .insert(eventProposals)
        .values({
          eventId: call.eventId,
          submissionId: saved.submissionId,
          memberId: member?.id ?? null,
          guestName: core.value.guest?.name ?? null,
          guestEmail: core.value.guest?.email ?? null,
          title: core.value.title,
          summary: core.value.summary,
          sessionKind: core.value.sessionKind,
        })
        .returning({ id: eventProposals.id });
      return row!.id;
    });

    const { enqueueProposalReceipt } = await import("./jobs.js");
    await enqueueProposalReceipt(proposalId);
    return { ok: true, proposalId };
  } catch (err) {
    await Promise.all(stored.map((k) => deleteObject(k, { everywhere: true })));
    if (err instanceof StaleForm) return { ok: false, reason: "invalid", errors: Object.fromEntries(Object.entries(err.errors).map(([id, e]) => [answerField(id), e])) };
    throw err;
  }
}

class StaleForm extends Error {
  constructor(readonly errors: Record<string, string>) {
    super("The form changed while it was being answered.");
  }
}

// ── The receipt ─────────────────────────────────────────────────────────────

/** How long a receipt's "add it to my membership" link lives. Long enough to
 *  outlast a call and its reviewing; after that the Proposals tab can link a
 *  guest proposal whose address matches a member (docs/conference-proposals.md). */
export const CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const currentProposalAddress = and(isNull(eventProposals.guestRecordId), eq(eventProposals.guestReviewRequired, false));

const tokenId = (token: string): string => createHash("sha256").update(token).digest("hex");

export type ReceiptSent = {
  key: "proposal-received" | "proposal-received-claim" | "proposal-received-guest";
  to: string;
  subject: string;
  text: string;
  html: string;
  sent: boolean;
  /** Only on the member-match receipt. */
  claimUrl?: string;
};

/**
 * Email the proposer their receipt. Runs from the job queue (services/jobs.ts),
 * never on the request, so the time the form takes to answer is the same
 * whoever sent it.
 *
 * 🛑 THE ADDRESS DECIDES WHICH RECEIPT, AND ONLY THE INBOX LEARNS IT. A member
 * signed in gets a copy of everything they sent. A guest whose typed address
 * belongs to a member gets the same copy in the claim variant, carrying a
 * single-use link; following it while signed in as THAT member links the
 * proposal (`claimProposal`). The address alone links nothing.
 *
 * 🛑 A GUEST FROM ANY OTHER ADDRESS IS TOLD ONLY THAT IT ARRIVED: no name, no
 * title, no answers. The form is public and the address is typed, so a copy
 * would make the Society send anybody's words to any address.
 *
 * Dormant email is not an error: the receipt is simply not sent. A transient
 * SES failure throws, so the queue retries it.
 */
export async function sendProposalReceipt(proposalId: string, now: Date = new Date()): Promise<ReceiptSent | null> {
  if (!UUID_RE.test(proposalId)) return null;
  const [p] = await db
    .select({
      id: eventProposals.id,
      submissionId: eventProposals.submissionId,
      memberId: eventProposals.memberId,
      guestName: eventProposals.guestName,
      guestEmail: eventProposals.guestEmail,
      title: eventProposals.title,
      summary: eventProposals.summary,
      sessionKind: eventProposals.sessionKind,
      eventTitle: events.title,
    })
    .from(eventProposals)
    .innerJoin(events, eq(events.id, eventProposals.eventId))
    // An old address may now reach somebody else. Never send to it.
    .where(and(eq(eventProposals.id, proposalId), currentProposalAddress))
    .limit(1);
  if (!p) return null;

  let to: string;
  let firstName: string;
  let recipientMemberId: string | null = null;
  let claimUrl: string | undefined;
  if (p.memberId) {
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(eq(members.id, p.memberId)).limit(1);
    if (!m) return null;
    to = m.email;
    firstName = m.first;
    recipientMemberId = p.memberId;
  } else {
    to = p.guestEmail ?? "";
    // The first word AFTER a title: "Dr Ada Nkemelu" is "Dear Ada,".
    firstName = withoutTitle(p.guestName ?? "").split(" ")[0] ?? "";
    // 🛑 NOT AN ARCHIVED RECORD. Its link would lead to a sign-in that refuses
    // an archived record (`canSignIn`, services/member-archive.ts), so a former
    // member long filed away gets the plain receipt. Reviewers still see the
    // record and can Link it (`membersByEmail`).
    const [match] = await db
      .select({ id: members.id })
      .from(eventProposals)
      // Check the guest address in the same snapshot as its holder. A change
      // since the job read the proposal must not issue a new holder a link.
      .leftJoin(members, and(eq(eventProposals.guestManualOnly, false), eq(members.email, eventProposals.guestEmail), isNull(members.deletedAt), ne(members.filingState, "archived")))
      .where(and(eq(eventProposals.id, p.id), eq(eventProposals.guestEmail, to), currentProposalAddress))
      .limit(1);
    if (!match) return null;
    if (match.id) {
      recipientMemberId = match.id;
      // One live link per proposal: a retried send replaces the last one.
      await db.delete(eventProposalClaims).where(eq(eventProposalClaims.proposalId, p.id));
      const token = randomBytes(32).toString("base64url");
      await db.insert(eventProposalClaims).values({ id: tokenId(token), proposalId: p.id, memberId: match.id, expiresAt: new Date(now.getTime() + CLAIM_TTL_MS) });
      claimUrl = `${baseUrl()}/proposals/claim/${token}`;
    }
  }

  const key = claimUrl ? "proposal-received-claim" : p.memberId ? "proposal-received" : "proposal-received-guest";
  const { sendSystemEmail } = await import("./system-emails.js");
  const { result, subject, text, html } =
    key === "proposal-received-guest"
      ? await sendSystemEmail(key, to, { vars: { event_title: p.eventTitle } })
      : await sendSystemEmail(key, to, {
          vars: { first_name: firstName, event_title: p.eventTitle, session_title: p.title, session_kind: SESSION_KIND_LABEL[p.sessionKind] },
          answers: [{ label: "Summary", value: p.summary }, ...(await readSubmission(p.submissionId)).map((a) => ({ label: a.label, value: answerText(a.value) }))],
          ...(claimUrl ? { ctaUrl: claimUrl } : {}),
        });

  // Logged on the record of the member it reached, like every other system
  // email — and only when it really went (contact-messages.ts: `sent` means
  // delivered).
  if (result.ok && recipientMemberId) {
    const kind = `proposal-received:${p.id}`;
    await db.insert(memberCommunications).values({ memberId: recipientMemberId, channel: "email", kind, subject, body: text, sentBy: "system", externalRef: kind }).onConflictDoNothing();
  }
  if (!result.ok && result.reason === "error") throw new Error(`proposal receipt ${p.id}: ${result.detail ?? "send failed"}`);
  return { key, to, subject, text, html, sent: result.ok, ...(claimUrl ? { claimUrl } : {}) };
}

// ── Adding a guest proposal to a membership ─────────────────────────────────

export type ClaimView =
  | { state: "invalid" }
  | { state: "sign_in" | "other_account" | "claimed"; title: string; eventTitle: string; eventSlug: string };

/**
 * Follow a receipt's "add it to my membership" link.
 *
 * 🛑 ONLY THE MEMBER IT WAS SENT FOR. The link proves the inbox; being signed in
 * as the member whose address that is proves the account. Signed out, the page
 * asks them to sign in and comes back; signed in as anybody else, it refuses and
 * links nothing. Used once: a second visit by the same member shows the
 * proposal as theirs, anybody else's shows the link as spent.
 */
export async function claimProposal(actor: Actor, token: string, now: Date = new Date()): Promise<ClaimView> {
  if (!token || token.length > 200) return { state: "invalid" };
  const [c] = await db
    .select({
      claimMemberId: eventProposalClaims.memberId,
      guestRecordId: eventProposals.guestRecordId,
      guestReviewRequired: eventProposals.guestReviewRequired,
      guestManualOnly: eventProposals.guestManualOnly,
      expiresAt: eventProposalClaims.expiresAt,
      usedAt: eventProposalClaims.usedAt,
      proposalId: eventProposals.id,
      proposalMemberId: eventProposals.memberId,
      title: eventProposals.title,
      eventTitle: events.title,
      eventSlug: events.slug,
    })
    .from(eventProposalClaims)
    .innerJoin(eventProposals, eq(eventProposals.id, eventProposalClaims.proposalId))
    .innerJoin(events, eq(events.id, eventProposals.eventId))
    .where(eq(eventProposalClaims.id, tokenId(token)))
    .limit(1);
  if (!c || c.guestManualOnly || c.guestReviewRequired || (c.guestRecordId && (c.guestRecordId !== c.claimMemberId || actor?.id !== c.claimMemberId))) return { state: "invalid" };
  const view = { title: c.title, eventTitle: c.eventTitle, eventSlug: c.eventSlug };
  if (actor?.id && c.proposalMemberId === actor.id) return { state: "claimed", ...view };
  if (c.usedAt || c.expiresAt.getTime() < now.getTime() || c.proposalMemberId) return { state: "invalid" };
  if (!actor?.id) return { state: "sign_in", ...view };
  if (actor.id !== c.claimMemberId) return { state: "other_account", ...view };

  const linked = await db.transaction(async (tx) => {
    // Take locks in the same order as a review. A receipt read before
    // resolution may have been revoked while waiting for the proposal.
    await tx.select({ id: eventProposals.id }).from(eventProposals).where(eq(eventProposals.id, c.proposalId)).for("update");
    const [receipt] = await tx.select({ id: eventProposalClaims.id }).from(eventProposalClaims)
      .where(and(eq(eventProposalClaims.id, tokenId(token)), eq(eventProposalClaims.memberId, actor.id!), isNull(eventProposalClaims.usedAt))).for("update");
    if (!receipt) return false;
    const [row] = await tx
      .update(eventProposals)
      .set({ memberId: actor.id!, guestName: null, guestEmail: null, guestRecordId: null, updatedAt: now })
      .where(and(eq(eventProposals.id, c.proposalId), isNull(eventProposals.memberId), eq(eventProposals.guestReviewRequired, false), eq(eventProposals.guestManualOnly, false), or(isNull(eventProposals.guestRecordId), eq(eventProposals.guestRecordId, actor.id!))))
      .returning({ id: eventProposals.id });
    if (!row) return false;
    await tx.update(eventProposalClaims).set({ usedAt: now }).where(eq(eventProposalClaims.id, tokenId(token)));
    return true;
  });
  return linked ? { state: "claimed", ...view } : { state: "invalid" };
}

// ── Reviewing the proposals ────────────────────────────────────────────────

/** What the reviewer rule needs to know of the event under review. */
export type ReviewedEvent = { id: string; title: string; slug: string; category: string | null };

/**
 * 🛑 WHO MAY REVIEW: superadmins,
 * Events admins, and a Conference organiser on a conference. A committee
 * position grants nothing.
 *
 * THE ONE PLACE THE RULE LIVES. Every read and act below reaches it through
 * `reviewedEvent`, so the API refuses whatever the admin does or does not draw.
 * It takes the event because the Conference organiser reviews a conference's
 * proposals and no other event's: `roleCanEvent` asks the event's category
 * (lib/capabilities.ts), so superadmins and Events admins pass on any event
 * and the organiser only where the category is Conference.
 */
export function canReviewProposals(actor: Actor, event: Pick<ReviewedEvent, "category">): boolean {
  return roleCanEvent(actor, event.category, "write");
}

/** The event under review, once `canReviewProposals` allows the actor it. */
async function reviewedEvent(actor: Actor, eventId: string): Promise<ReviewedEvent> {
  const [ev] = UUID_RE.test(eventId)
    ? await db.select({ id: events.id, title: events.title, slug: events.slug, category: events.category }).from(events).where(eq(events.id, eventId)).limit(1)
    : [];
  if (!ev) throw new ServiceError("not_found", "No such event.");
  // A key is told the permission it lacks (services/authz.ts).
  if (!canReviewProposals(actor, ev)) throw actor?.viaKey ? eventRefusal(actor, ev.category, "write") : new ServiceError("forbidden", "Proposal reviewers only.");
  return ev;
}

/** A proposing member's name, from the columns `proposalColumns` carries. */
const proposerName = (r: { memberFullName: string | null; memberFirst: string | null; memberLast: string | null }): string =>
  nameOf({ fullName: r.memberFullName, firstName: r.memberFirst, lastName: r.memberLast });
/** A speaker's name as two lists compare it. */
const sameName = (s: string | null | undefined): string => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
/** An address as two lists compare it. */
const sameEmail = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase();

const proposalColumns = {
  id: eventProposals.id,
  submissionId: eventProposals.submissionId,
  title: eventProposals.title,
  summary: eventProposals.summary,
  sessionKind: eventProposals.sessionKind,
  createdAt: eventProposals.createdAt,
  decision: eventProposals.decision,
  decisionNote: eventProposals.decisionNote,
  decidedAt: eventProposals.decidedAt,
  decidedBy: eventProposals.decidedBy,
  memberId: eventProposals.memberId,
  guestName: eventProposals.guestName,
  guestEmail: eventProposals.guestEmail,
  guestRecordId: eventProposals.guestRecordId,
  guestReviewRequired: eventProposals.guestReviewRequired,
  memberFullName: members.fullName,
  memberFirst: members.firstName,
  memberLast: members.lastName,
  memberEmail: members.email,
};

const proposalsWhere = (where: SQL) =>
  db
    .select(proposalColumns)
    .from(eventProposals)
    .leftJoin(members, eq(members.id, eventProposals.memberId))
    .where(where)
    .orderBy(desc(eventProposals.createdAt), asc(eventProposals.id));

type Stored = Awaited<ReturnType<typeof proposalsWhere>>[number];

/**
 * The members whose address is one of these, today. Asked when
 * the screen is drawn, never stored: a member who changes their address stops
 * matching, and one who joins starts to.
 */
async function membersByEmail(emails: readonly (string | null)[]): Promise<Map<string, { memberId: string; name: string }>> {
  const want = [...new Set(emails.map((e) => (e ?? "").trim().toLowerCase()).filter(Boolean))];
  const out = new Map<string, { memberId: string; name: string }>();
  if (want.length === 0) return out;
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email })
    .from(members)
    .where(and(inArray(sql`lower(${members.email})`, want), isNull(members.deletedAt)));
  for (const r of rows) out.set(r.email.trim().toLowerCase(), { memberId: r.id, name: nameOf(r) });
  return out;
}

type Speaking = { memberIds: Set<string>; names: Set<string>; emails: Set<string> };

/** Who is already speaking at the event: its speakers on the people list, and its
 *  guest speakers by name and by address. */
async function speakersOf(eventId: string): Promise<Speaking> {
  const [ev] = await db.select({ speakers: events.speakers }).from(events).where(eq(events.id, eventId)).limit(1);
  // A host who does not speak (role 'host') is not on the programme yet.
  const linked = await db.select({ memberId: eventPeople.memberId }).from(eventPeople).where(and(eq(eventPeople.eventId, eventId), eq(eventPeople.role, "speaker")));
  const guests = await eventGuests(eventId, ev?.speakers ?? []);
  return {
    memberIds: new Set(linked.map((l) => l.memberId)),
    names: new Set(guests.map((sp) => sameName(sp.name))),
    emails: new Set(guests.map((sp) => sameEmail(sp.email)).filter(Boolean)),
  };
}

/**
 * Whether a member is on the programme already: linked, or a guest speaker
 * with their address.
 *
 * 🛑 THE GUEST LIST COUNTS FOR A MEMBER TOO. A guest proposal is added to the
 * guest speakers, and Link (or the receipt's claim link) then makes it a
 * member's proposal. Asked of the linked people alone, "Add to speakers" would
 * come back and put the same person on the programme twice.
 */
const memberSpeaking = (speaking: Speaking, memberId: string, email: string | null): boolean =>
  speaking.memberIds.has(memberId) || (!!sameEmail(email) && speaking.emails.has(sameEmail(email)));

/** Whether each proposer is on the programme now, as the tab's "In speakers"
 *  reads it, for a key's card. */
export async function proposerOnProgramme(eventId: string): Promise<(p: { memberId: string | null; memberEmail: string | null; guestName: string | null }) => boolean> {
  const speaking = await speakersOf(eventId);
  return (p) => (p.memberId ? memberSpeaking(speaking, p.memberId, p.memberEmail) : speaking.names.has(sameName(p.guestName)));
}

/** One proposal's row. For a key, the proposer's and the matched member's
 *  names and the address need Name and email (lib/api-key-grants.ts `forKey`). */
function toRow(actor: Actor, r: Stored, matches: Map<string, { memberId: string; name: string }>, speaking: Speaking): ProposalRow {
  const [proposer] = forKey(actor, [r.memberId ? { name: proposerName(r), email: r.memberEmail ?? "", memberId: r.memberId } : { name: r.guestName ?? "", email: r.guestEmail ?? "", memberId: null }], { basic: ["name", "email"] });
  const found = r.memberId || r.guestRecordId || r.guestReviewRequired ? null : (matches.get((r.guestEmail ?? "").trim().toLowerCase()) ?? null);
  return {
    id: r.id,
    ...(r.guestReviewRequired
      ? { privacyReview: "held" as const, canResolvePrivacy: canResolvePrivacy(actor) }
      : r.guestRecordId ? { privacyReview: "resolved" as const, canResolvePrivacy: false } : {}),
    title: r.title,
    sessionKind: r.sessionKind,
    sentAt: r.createdAt.toISOString(),
    decision: r.decision,
    proposer: proposer!,
    match: found && forKey(actor, [found], { basic: ["name"] })[0]!,
    inSpeakers: r.memberId ? memberSpeaking(speaking, r.memberId, r.memberEmail) : speaking.names.has(sameName(r.guestName)),
  };
}

/** In addition to reviewing this event, a human reviewer needs the
 * access used for a person's erasure inventory. */
function canResolvePrivacy(actor: Actor): boolean {
  return !!actor?.id && !actor.viaKey && roleCan(actor, "people", "write");
}

/** Erasure takes its inventory before removing objects from storage. Do
 * not let a reviewer attach another submission after that snapshot. The
 * transaction holds only this advisory lock during external work. */
export async function withProposalPrivacyLock<T>(memberId: string, run: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`proposal-privacy:${memberId.toLowerCase()}`}, 0)) as acquired`);
    if (!lock?.acquired) throw new ServiceError("invalid", "A privacy review or erasure is in progress. Reload the record and check again.");
    return run(tx);
  });
}

/** Only correct the private export/erasure association. A guest byline,
 * an account claim and permission to make contact are separate decisions. */
export async function resolveProposalPrivacy(actor: Actor, eventId: string, proposalId: string, input: unknown): Promise<ProposalDetail> {
  await reviewedEvent(actor, eventId);
  if (!canResolvePrivacy(actor)) throw new ServiceError("forbidden", "Sign in with access to edit people and review this event.");
  const { memberId, name, email, reference, verified } = (input ?? {}) as Record<string, unknown>;
  if (verified !== true || typeof reference !== "string" || !new RegExp(`^${PRIVACY_CASE_PATTERN}$`).test(reference)) {
    throw new ServiceError("invalid", "Confirm the evidence and enter a case number of up to 12 digits.");
  }
  if (!UUID_RE.test(proposalId) || typeof memberId !== "string" || !UUID_RE.test(memberId)) {
    throw new ServiceError("invalid", "Choose a person for this proposal.");
  }
  const auditId = await withProposalPrivacyLock(memberId, async (tx) => {
    // Match the person the reviewer saw, never a lookup by guest email.
    // Lock the person first, as address changes and merges do.
    const [person] = await tx.select({ firstName: members.firstName, lastName: members.lastName, fullName: members.fullName, email: members.email })
      .from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt), isNull(members.mergedIntoId), ne(members.filingState, "archived"))).for("update");
    if (!person || person.email !== email || nameOf(person) !== name) {
      throw new ServiceError("invalid", "This record has changed or is unavailable. Check the person again.");
    }
    const [changed] = await tx.update(eventProposals)
      .set({ guestRecordId: memberId, guestReviewRequired: false, guestManualOnly: false, updatedAt: new Date() })
      .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId), eq(eventProposals.guestReviewRequired, true),
        isNull(eventProposals.memberId), isNull(eventProposals.guestRecordId)))
      .returning({ id: eventProposals.id });
    if (!changed) throw new ServiceError("invalid", "This proposal is no longer awaiting review. Reload the proposal.");
    await tx.delete(eventProposalClaims).where(eq(eventProposalClaims.proposalId, proposalId));
    return recordAuditIn(tx, { actor, action: "event.proposal_privacy_resolved", subjectId: memberId, detail: { eventId, proposalId, memberId, reference } });
  });
  await announceAudit(auditId, "event.proposal_privacy_resolved");
  return getProposal(actor, eventId, proposalId);
}

/** Every proposal an event has had, newest first, for the Proposals tab. */
export async function listProposals(actor: Actor, eventId: string): Promise<ProposalsList> {
  const ev = await reviewedEvent(actor, eventId);
  const rows = await proposalsWhere(eq(eventProposals.eventId, eventId));
  const matches = await membersByEmail(rows.map((r) => r.guestEmail));
  const speaking = await speakersOf(eventId);
  return {
    eventTitle: ev.title,
    eventSlug: ev.slug,
    proposals: rows.map((r) => toRow(actor, r, matches, speaking)),
  };
}

/**
 * One proposal, opened: the core, the decision, and every answer READ FROM
 * `form_answers` ALONE, in the order its snapshot recorded
 * (docs/conference-proposals.md, "How answers are kept").
 */
export async function getProposal(actor: Actor, eventId: string, proposalId: string): Promise<ProposalDetail> {
  await reviewedEvent(actor, eventId);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such proposal.");
  const [r] = await proposalsWhere(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId))!);
  if (!r) throw new ServiceError("not_found", "No such proposal.");
  const matches = await membersByEmail([r.guestEmail]);
  const speaking = await speakersOf(eventId);
  const [by] = r.decidedBy
    ? await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, r.decidedBy)).limit(1)
    : [];
  return {
    ...toRow(actor, r, matches, speaking),
    summary: r.summary,
    decisionNote: r.decisionNote,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    decidedBy: by ? nameOf(by) : null,
    answers: (await readSubmission(r.submissionId)).map(proposalAnswer),
  };
}

/** The note, checked: trimmed, and short enough for an email. */
function decisionNote(input: { decision?: unknown; note?: unknown }): { decision: ProposalDecision; note: string } {
  if (!isProposalDecision(input.decision)) throw new ServiceError("invalid", "Accept or decline.");
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > MAX_DECISION_NOTE) throw new ServiceError("invalid", `Keep the message under ${MAX_DECISION_NOTE} characters.`);
  return { decision: input.decision, note };
}

/** The original inbox may now belong to somebody else. The guest record
 *  is never authority to send the proposal to the member's new address. */
export function assertProposalContact(row: { guestRecordId: string | null; guestReviewRequired: boolean; guestManualOnly: boolean }): void {
  if (row.guestManualOnly && !row.guestReviewRequired) throw new ServiceError("invalid", "Someone registered with this address after the proposal arrived. Check who sent it before linking it to a record.");
  if (row.guestRecordId || row.guestReviewRequired) throw new ServiceError("invalid", "This proposal may use a former address. Check the proposer’s details with the office first.");
}

async function saveDecisions(actor: Actor, where: SQL, decision: ProposalDecision, note: string, now: Date) {
  // Roll back the entire selection if one decision cannot be emailed.
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(eventProposals)
      .set({ decision, decisionNote: note || null, decidedAt: now, decidedBy: actor?.id && UUID_RE.test(actor.id) ? actor.id : null, updatedAt: now })
      .where(where)
      .returning({ id: eventProposals.id, guestRecordId: eventProposals.guestRecordId, guestReviewRequired: eventProposals.guestReviewRequired, guestManualOnly: eventProposals.guestManualOnly });
    for (const row of rows) assertProposalContact(row);
    return rows;
  });
}

/**
 * Accept or decline, with a note that goes into the proposer's email.
 *
 * 🛑 A DECISION CAN BE CHANGED, AND EACH CHANGE EMAILS. The email is queued
 * with the moment of the decision it is for (`enqueueProposalDecision`), and
 * the send checks that moment is still the proposal's: a decision changed
 * before the queue reached it sends only the latest, and one changed after
 * sends the new decision as a second email. Nothing takes back an email that
 * has gone.
 */
export async function decideProposal(
  actor: Actor,
  eventId: string,
  proposalId: string,
  input: { decision?: unknown; note?: unknown },
  now: Date = new Date(),
): Promise<ProposalDetail> {
  await reviewedEvent(actor, eventId);
  const { decision, note } = decisionNote(input);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such proposal.");
  const [row] = await saveDecisions(actor, and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId))!, decision, note, now);
  if (!row) throw new ServiceError("not_found", "No such proposal.");
  const { enqueueProposalDecision } = await import("./jobs.js");
  await enqueueProposalDecision(proposalId, now);
  return getProposal(actor, eventId, proposalId);
}

/** The most proposals one bulk decision takes: a conference's worth, twice. */
export const MAX_BULK_DECISIONS = 500;

/**
 * ACCEPT OR DECLINE SEVERAL AT ONCE, from the ticked rows
 * of the Proposals tab. Each proposal is decided exactly as `decideProposal`
 * decides one, with the same note, and each proposer is sent their own email
 * from the queue: nobody learns who else was on the list.
 *
 * 🛑 A PROPOSAL ALREADY CARRYING THIS DECISION IS LEFT ALONE, and is sent
 * nothing. Singly there is no way to accept an accepted proposal again, so a
 * tick on one in a bulk accept must not become a second "accepted" email.
 * Ids that are not this event's proposals are ignored in the same way.
 */
export async function decideProposals(
  actor: Actor,
  eventId: string,
  input: { ids?: unknown; decision?: unknown; note?: unknown },
  now: Date = new Date(),
): Promise<{ decided: number; list: ProposalsList }> {
  await reviewedEvent(actor, eventId);
  const { decision, note } = decisionNote(input);
  const ids = Array.isArray(input.ids) ? [...new Set(input.ids.filter((i): i is string => typeof i === "string" && UUID_RE.test(i)))] : [];
  if (ids.length === 0) throw new ServiceError("invalid", "Choose at least one proposal.");
  if (ids.length > MAX_BULK_DECISIONS) throw new ServiceError("invalid", `Choose at most ${MAX_BULK_DECISIONS} proposals.`);
  const rows = await saveDecisions(actor, and(inArray(eventProposals.id, ids), eq(eventProposals.eventId, eventId), or(isNull(eventProposals.decision), ne(eventProposals.decision, decision)))!, decision, note, now);
  const { enqueueProposalDecision } = await import("./jobs.js");
  for (const r of rows) await enqueueProposalDecision(r.id, now);
  return { decided: rows.length, list: await listProposals(actor, eventId) };
}

export type DecisionSent = {
  key: "proposal-accepted" | "proposal-declined";
  to: string;
  subject: string;
  text: string;
  html: string;
  sent: boolean;
};

/**
 * Email the proposer the decision. Runs from the job queue, like the receipt.
 *
 * 🛑 OVERTAKEN IS NOT SENT: `decidedAt` is the moment of the decision this job
 * was queued for, and a proposal decided again since has its own job. Null
 * when there is nothing to send.
 */
export async function sendProposalDecision(proposalId: string, decidedAt: string): Promise<DecisionSent | null> {
  if (!UUID_RE.test(proposalId)) return null;
  const [p] = await db
    .select({
      id: eventProposals.id,
      memberId: eventProposals.memberId,
      guestName: eventProposals.guestName,
      guestEmail: eventProposals.guestEmail,
      title: eventProposals.title,
      sessionKind: eventProposals.sessionKind,
      decision: eventProposals.decision,
      decisionNote: eventProposals.decisionNote,
      decidedAt: eventProposals.decidedAt,
      eventTitle: events.title,
      memberEmail: members.email,
      memberFirst: members.firstName,
    })
    .from(eventProposals)
    .innerJoin(events, eq(events.id, eventProposals.eventId))
    .leftJoin(members, eq(members.id, eventProposals.memberId))
    // An old address may now reach somebody else. Never send to it.
    .where(and(eq(eventProposals.id, proposalId), currentProposalAddress, eq(eventProposals.guestManualOnly, false)))
    .limit(1);
  if (!p?.decision || !p.decidedAt || p.decidedAt.toISOString() !== decidedAt) return null;

  const to = p.memberId ? (p.memberEmail ?? "") : (p.guestEmail ?? "");
  if (!to) return null;
  const firstName = p.memberId ? (p.memberFirst ?? "") : (withoutTitle(p.guestName ?? "").split(" ")[0] ?? "");
  const key = p.decision === "accepted" ? "proposal-accepted" : "proposal-declined";
  const { sendSystemEmail } = await import("./system-emails.js");
  const { result, subject, text, html } = await sendSystemEmail(key, to, {
    vars: { first_name: firstName, event_title: p.eventTitle, session_title: p.title, session_kind: SESSION_KIND_LABEL[p.sessionKind], note: p.decisionNote ?? "" },
  });
  if (result.ok && p.memberId) {
    const kind = `${key}:${p.id}:${p.decidedAt.getTime()}`;
    await db.insert(memberCommunications).values({ memberId: p.memberId, channel: "email", kind, subject, body: text, sentBy: "system", externalRef: kind }).onConflictDoNothing();
  }
  if (!result.ok && result.reason === "error") throw new Error(`proposal decision ${p.id}: ${result.detail ?? "send failed"}`);
  return { key, to, subject, text, html, sent: result.ok };
}

/** The refusal for a guest proposer who is on the programme already. */
export const ON_PROGRAMME_ALREADY = "They are on the programme already; change them on the event's page.";

/**
 * Refuse a guest proposer the event's people list holds already under another
 * entry, by the person their address is or by name, and a list of guest
 * speakers already full.
 *
 * 🛑 ONE PERSON, ONE ENTRY: adding them as a guest would turn a host's or a
 * speaker's linked entry into a guest one (`setEventGuests` upserts on the
 * person), or leave a second, unlinked one. Either is the event page's to sort.
 */
export async function assertGuestCanJoin(eventId: string, guest: { name: string | null; email: string | null }): Promise<void> {
  const [ev] = await db.select({ speakers: events.speakers }).from(events).where(eq(events.id, eventId)).limit(1);
  const people = await db
    .select({ name: eventPeople.name, email: members.email, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(eventPeople)
    .innerJoin(members, eq(members.id, eventPeople.memberId))
    .where(eq(eventPeople.eventId, eventId));
  const name = sameName(guest.name);
  const email = sameEmail(guest.email);
  const free = (ev?.speakers ?? []).filter((s) => !s.personId);
  const named = (n: string | null | undefined) => !!name && sameName(n) === name;
  const addressed = (e: string | null | undefined) => !!email && sameEmail(e) === email;
  if (people.some((p) => addressed(p.email) || named(p.name) || named(nameOf(p))) || free.some((s) => addressed(s.email) || named(s.name))) {
    throw new ServiceError("invalid", ON_PROGRAMME_ALREADY);
  }
  const { MAX_EVENT_SPEAKERS } = await import("./events-fields.js");
  const guests = await eventGuests(eventId, ev?.speakers ?? []);
  if (guests.length >= MAX_EVENT_SPEAKERS) throw new ServiceError("invalid", `The event has ${MAX_EVENT_SPEAKERS} guest speakers, the most it lists: take one off on the event's page first.`);
}

/**
 * ADD TO SPEAKERS, through the same two lists the event editor keeps: a
 * member joins the event's linked people as a speaker, a
 * guest joins its guest speakers. Appended, never reordered, and a second
 * press adds nothing. Accepted proposals only.
 */
export async function addProposalToSpeakers(actor: Actor, eventId: string, proposalId: string): Promise<ProposalDetail> {
  await reviewedEvent(actor, eventId);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such proposal.");
  const [p] = await db
    .select({ memberId: eventProposals.memberId, guestName: eventProposals.guestName, guestEmail: eventProposals.guestEmail, guestRecordId: eventProposals.guestRecordId, guestReviewRequired: eventProposals.guestReviewRequired, guestManualOnly: eventProposals.guestManualOnly, decision: eventProposals.decision })
    .from(eventProposals)
    .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId)))
    .limit(1);
  if (!p) throw new ServiceError("not_found", "No such proposal.");
  if (p.decision !== "accepted") throw new ServiceError("invalid", "Accept the proposal first.");
  if (p.memberId) {
    const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, p.memberId)).limit(1);
    if (!memberSpeaking(await speakersOf(eventId), p.memberId, m?.email ?? null)) {
      const linked = await eventPeopleForEditor(eventId);
      await setEventPeople(eventId, [...linked, { memberId: p.memberId, name: "", role: "speaker" }]);
    }
  } else {
    const [ev] = await db.select({ speakers: events.speakers }).from(events).where(eq(events.id, eventId)).limit(1);
    const current = await eventGuests(eventId, ev?.speakers ?? []);
    // Adding a guest can itself have created their person record. A repeat
    // press remains a no-op and must not resend their briefing.
    if (current.some((sp) => sameName(sp.name) === sameName(p.guestName))) return getProposal(actor, eventId, proposalId);
    assertProposalContact(p);
    await assertGuestCanJoin(eventId, { name: p.guestName, email: p.guestEmail });
    // The editor's own shaping, so a speaker added here is one the editor
    // would have saved. Loaded late: services/events.ts imports this file.
    const { cleanSpeakers, saveGuestSpeakers } = await import("./events.js");
    await db.transaction(async (tx) => {
      // Lock before creating a guest contact. A concurrent registration must
      // have committed its manual-only flag before this check, or wait.
      const [guest] = await tx
        .select({ id: eventProposals.id })
        .from(eventProposals)
        .where(and(eq(eventProposals.id, proposalId), isNull(eventProposals.memberId), eq(eventProposals.decision, "accepted"), currentProposalAddress, eq(eventProposals.guestManualOnly, false)))
        .for("update");
      if (!guest) throw new ServiceError("invalid", "The proposal or its address has changed. Reload the proposal.");
      const speakers = await saveGuestSpeakers(tx, actor, eventId, cleanSpeakers([...current, { name: p.guestName ?? "", bio: "", imageId: null, email: p.guestEmail ?? "" }]));
      // Only this transaction can have marked this locked row. A contact
      // created for this proposal is not a later registration. Preserve its
      // queued acceptance, leaving any other proposals on that address alone.
      await tx.update(eventProposals).set({ guestManualOnly: false }).where(and(eq(eventProposals.id, guest.id), eq(eventProposals.guestManualOnly, true)));
      await tx.update(events).set({ speakers }).where(eq(events.id, eventId));
    });
  }
  // Their details, if the event is on the site and still to come. Best-effort.
  try {
    const { sendSpeakerBriefings } = await import("./event-speaker-emails.js");
    await sendSpeakerBriefings(eventId);
  } catch (err) {
    console.warn(`event ${eventId}: the new speaker's details were not sent`, err);
  }
  return getProposal(actor, eventId, proposalId);
}

/**
 * LINK A GUEST PROPOSAL TO THE MEMBER WHOSE ADDRESS IT CARRIES:
 * what the receipt's claim link does, done by a reviewer. The member is worked
 * out here from the address as it stands now, never taken from the request, so
 * nothing can link a proposal to anybody else.
 */
export async function linkProposalToMember(actor: Actor, eventId: string, proposalId: string, now: Date = new Date()): Promise<ProposalDetail> {
  const ev = await reviewedEvent(actor, eventId);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such proposal.");
  const [p] = await db
    .select({ memberId: eventProposals.memberId, guestName: eventProposals.guestName, guestEmail: eventProposals.guestEmail })
    .from(eventProposals)
    .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId)))
    .limit(1);
  if (!p) throw new ServiceError("not_found", "No such proposal.");
  if (!p.memberId) {
    const match = (await membersByEmail([p.guestEmail])).get((p.guestEmail ?? "").trim().toLowerCase());
    if (!match) throw new ServiceError("invalid", "No member has this address now.");
    const [linked] = await db
      .update(eventProposals)
      .set({ memberId: match.memberId, guestName: null, guestEmail: null, updatedAt: now })
      .where(and(eq(eventProposals.id, proposalId), isNull(eventProposals.memberId), currentProposalAddress))
      .returning({ id: eventProposals.id });
    if (!linked) throw new ServiceError("invalid", "This proposal or the address on it has changed. Reload the proposal.");
    // 🛑 A KEY'S LINK IS AUDITED WITH WHAT IT CLEARS: there is no unlink, so
    // the guest's name and address live on only here. Signed in, the link
    // stays off the trail, as the screen's triage does.
    if (actor?.viaKey) {
      await recordAudit({ actor, action: "event.proposal_linked", subjectId: match.memberId, subjectLabel: ev.title, detail: { eventId, proposalId, guestName: p.guestName, guestEmail: p.guestEmail } });
    }
  }
  return getProposal(actor, eventId, proposalId);
}

/** One file a proposal's answers hold, for a reviewer to download. Only a key
 *  those answers name is served, whatever the request asks for. */
export async function proposalFile(actor: Actor, eventId: string, proposalId: string, key: string): Promise<{ bytes: Uint8Array; name: string; type: string }> {
  await reviewedEvent(actor, eventId);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such file.");
  const [p] = await db
    .select({ submissionId: eventProposals.submissionId })
    .from(eventProposals)
    .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId)))
    .limit(1);
  if (!p) throw new ServiceError("not_found", "No such file.");
  const file = (await readSubmission(p.submissionId)).flatMap((a) => ("files" in a.value ? a.value.files : [])).find((f) => f.key === key);
  const bytes = file ? await getObject(file.key) : null;
  if (!file || !bytes) throw new ServiceError("not_found", "No such file.");
  return { bytes, name: file.name, type: file.type };
}

/**
 * The event's proposals as a CSV (lib/proposal-review.ts has the columns),
 * oldest first. Personal data leaving Harbour, so it is audited, and the bytes
 * and the audit line are one operation (src/admin/download.ts).
 */
export async function exportProposalsCsv(
  actor: Actor,
  eventId: string,
  opts: { beforeAudit?: (people: string[]) => Promise<void> } = {},
): Promise<{ filename: string; csv: string; count: number; header: string[]; body: string[][] }> {
  const ev = await reviewedEvent(actor, eventId);
  const rows = (await proposalsWhere(eq(eventProposals.eventId, eventId))).reverse();
  // A key's tool counts the proposers before anything leaves (services/mcp.ts).
  await opts.beforeAudit?.(rows.map((r) => r.memberId ?? `proposal:${r.id}`));
  const answers = await readSubmissions(rows.map((r) => r.submissionId));
  const { header, body } = proposalsCsvTable(
    // For a key, the names and addresses need Name and email (`forKey`).
    forKey(actor, rows.map((r) => ({
      sentAt: r.createdAt,
      decision: r.decision,
      title: r.title,
      sessionKind: r.sessionKind,
      name: r.memberId ? proposerName(r) : (r.guestName ?? ""),
      email: r.memberId ? (r.memberEmail ?? "") : (r.guestEmail ?? ""),
      member: r.memberId !== null,
      summary: r.summary,
      note: r.decisionNote,
      answers: answers.get(r.submissionId) ?? [],
    })), { basic: ["name", "email"], membership: ["member"] }),
  );
  const { toCsv } = await import("./exports.js");
  const csv = toCsv(header, body);
  // No `subjectId`: it is a foreign key to members (see updateEvent).
  await recordAudit({ actor, action: "export.event_proposals", subjectLabel: ev.title, detail: { eventId, rows: rows.length } });
  return { filename: proposalsCsvFilename(ev.slug), csv, count: rows.length, header, body };
}

// ── Removing a proposal, and what a member's record holds ───────────────────

/** Every stored file a submission's answers point at. */
async function fileKeysOf(submissionId: string): Promise<string[]> {
  return (await readSubmission(submissionId)).flatMap((a) => ("files" in a.value ? a.value.files.map((f) => f.key) : []));
}

/**
 * Delete one proposal: its answers, its files and the proposal itself. For a
 * guest who asks to be forgotten (they have no record to erase) and for the
 * test that made one. Whoever may write to the event, the same people who
 * review it.
 */
export async function deleteProposal(actor: Actor, eventId: string, proposalId: string): Promise<boolean> {
  if (!UUID_RE.test(proposalId) || !UUID_RE.test(eventId)) return false;
  await assertEventAccess(actor, eventId, "write");
  const [p] = await db
    .select({ submissionId: eventProposals.submissionId })
    .from(eventProposals)
    .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId)))
    .limit(1);
  if (!p) return false;
  await removeSubmission(p.submissionId);
  return true;
}

/** The submission, and the cascade takes its answers, the proposal and any
 *  pending claim link with it; then the files its answers stored. */
async function removeSubmission(submissionId: string): Promise<void> {
  const keys = await fileKeysOf(submissionId);
  // Both the spam and guest removal routes must respect a privacy hold.
  // Once resolved, erasure goes through the verified record's inventory.
  await db.transaction(async (tx) => {
    const [guest] = await tx.select({ id: eventProposals.id }).from(eventProposals)
      .where(and(eq(eventProposals.submissionId, submissionId), currentProposalAddress)).for("update");
    if (!guest) throw new ServiceError("invalid", "Check the privacy status before removing this proposal.");
    await tx.delete(formSubmissions).where(eq(formSubmissions.id, submissionId));
  });
  // `everywhere`: with R2 on, the box keeps a copy of each file too. A guest who
  // asks to be forgotten has no record for the erase to reach, so this is
  // their erase, and the copy goes with the rest.
  await Promise.all(keys.map((k) => deleteObject(k, { everywhere: true })));
}

/**
 * MARK AS SPAM AND DELETE: the one way a proposal leaves
 * the Proposals tab. Declining always emails, and a spammer's address should
 * get nothing, so this SENDS NOTHING. It is named for spam, and asks first, so
 * that nobody reaches for it to be rid of a genuine proposal: those are
 * declined.
 *
 * The reviewers' act (`reviewedEvent`), not the event editors': it sits beside
 * Accept and Decline. The audit line is the only trace, since the answers and
 * files go with it.
 */
export async function deleteSpamProposal(actor: Actor, eventId: string, proposalId: string): Promise<void> {
  const ev = await reviewedEvent(actor, eventId);
  if (!UUID_RE.test(proposalId)) throw new ServiceError("not_found", "No such proposal.");
  const [p] = await db
    .select({ submissionId: eventProposals.submissionId, title: eventProposals.title })
    .from(eventProposals)
    .where(and(eq(eventProposals.id, proposalId), eq(eventProposals.eventId, eventId)))
    .limit(1);
  if (!p) throw new ServiceError("not_found", "No such proposal.");
  await removeSubmission(p.submissionId);
  await recordAudit({ actor, action: "event.proposal_spam_deleted", subjectLabel: ev.title, detail: { eventId, proposal: p.title } });
}

/**
 * A member's proposals, as rows of their record's history ledger. Every one,
 * whatever became of it, dated the day it was sent.
 *
 * 🛑 THE ROW LEADS TO THE PROPOSAL ONLY FOR SOMEBODY WHO MAY OPEN IT. Anyone who
 * reads the record sees the row; `canReviewProposals` decides the link, so a
 * role that cannot review that event's proposals is not handed a door that
 * bounces. Only the proposals the reader's roles read of a person's events, by
 * the rule the ledger's event rows follow (`readsPersonEvent`): a proposal is
 * not attendance, so a Conference organiser's are the conferences'.
 */
export async function memberProposalHistory(actor: Actor, memberId: string): Promise<{ id: string; at: Date; detail: string; href?: string }[]> {
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db
    .select({ id: eventProposals.id, title: eventProposals.title, decision: eventProposals.decision, at: eventProposals.createdAt, eventId: events.id, eventTitle: events.title, category: events.category })
    .from(eventProposals)
    .innerJoin(events, eq(events.id, eventProposals.eventId))
    .where(eq(eventProposals.memberId, memberId));
  return rows
    .filter((r) => readsPersonEvent(actor, { conference: r.category === CONFERENCE_CATEGORY, attendance: false }))
    .map((r) => ({
      id: r.id,
      at: r.at,
      detail: `${r.title} · ${r.eventTitle} · ${r.decision ? DECISION_LABEL[r.decision].toLowerCase() : "not decided"}`,
      ...(canReviewProposals(actor, r) ? { href: `/admin/events/${r.eventId}?tab=proposals&proposal=${r.id}` } : {}),
    }));
}

/**
 * A proposal that is this person's: linked to them, or sent signed-out under
 * their own address and never claimed. The former record takes precedence
 * over a current address match, exclusively for erasure and export.
 */
function ownProposal(memberId: string) {
  return or(
    eq(eventProposals.memberId, memberId),
    and(
      isNull(eventProposals.memberId),
      eq(eventProposals.guestReviewRequired, false),
      eq(eventProposals.guestManualOnly, false),
      or(
        eq(eventProposals.guestRecordId, memberId),
        and(isNull(eventProposals.guestRecordId), sql`lower(trim(${eventProposals.guestEmail})) = (select lower(trim(${members.email})) from ${members} where ${members.id} = ${memberId} and ${members.deletedAt} is null)`),
      ),
    ),
  );
}

/**
 * What an erasure has to take for a member's proposals, which the cascade
 * cannot reach on its own: `form_answers` holds no member id, so the erase
 * deletes these SUBMISSIONS (and their stored files) before the member row.
 */
export async function memberProposalHoldings(memberId: string): Promise<{ count: number; submissionIds: string[]; fileKeys: string[]; signedOut: { guestName: string | null; title: string }[] }> {
  const rows = await db
    .select({ submissionId: eventProposals.submissionId, memberId: eventProposals.memberId, guestName: eventProposals.guestName, title: eventProposals.title })
    .from(eventProposals)
    .where(ownProposal(memberId));
  const submissionIds = rows.map((r) => r.submissionId);
  const fileKeys = (await Promise.all(submissionIds.map(fileKeysOf))).flat();
  // Matched by address alone, so the dialog names each: staff can see one that
  // is not theirs (someone typing another's address) before erasing.
  const signedOut = rows.filter((r) => !r.memberId).map((r) => ({ guestName: r.guestName, title: r.title }));
  return { count: rows.length, submissionIds, fileKeys, signedOut };
}

/** Delete a member's proposal submissions (their proposals go by cascade). */
export async function deleteMemberProposals(submissionIds: string[]): Promise<void> {
  if (submissionIds.length) await db.delete(formSubmissions).where(inArray(formSubmissions.id, submissionIds));
}

/**
 * A member's proposals for their record's export: the core, and every answer
 * as it was given (the snapshot, from `form_answers` alone). Files travel as
 * their names; the export carries no file bytes.
 */
export async function proposalsForExport(memberId: string) {
  const rows = await db
    .select({
      id: eventProposals.id,
      submissionId: eventProposals.submissionId,
      event: events.title,
      eventSlug: events.slug,
      title: eventProposals.title,
      summary: eventProposals.summary,
      sessionKind: eventProposals.sessionKind,
      createdAt: eventProposals.createdAt,
      linkedTo: eventProposals.memberId,
      guestName: eventProposals.guestName,
    })
    .from(eventProposals)
    .innerJoin(events, eq(events.id, eventProposals.eventId))
    .where(ownProposal(memberId))
    .orderBy(desc(eventProposals.createdAt), asc(eventProposals.id));
  return Promise.all(
    rows.map(async (r) => ({
      event: r.event,
      eventSlug: r.eventSlug,
      title: r.title,
      summary: r.summary,
      sessionKind: r.sessionKind,
      sentAt: r.createdAt.toISOString(),
      // Found by the typed address alone, which nobody verified: the name it was
      // sent under, so staff can see one that is not theirs.
      ...(r.linkedTo ? {} : { sentSignedOutAs: r.guestName }),
      answers: (await readSubmission(r.submissionId)).map((a) => ({ question: a.label, kind: a.kind, answer: answerText(a.value) })),
    })),
  );
}
