import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { firstJoinedByMember } from "./membership-history.js";
import { db } from "../db/client.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";
import { ONLY_TO_NOTE, onlyToStampAddresses, reachedMember, STAFF_ONLY_NOTE, STAFF_ONLY_STAMP } from "../lib/email-only-to.js";
import { fullDate } from "../lib/format.js";
import { issueName } from "../lib/issue-name.js";
import { UUID_RE } from "../lib/ids.js";
import { paymentStatusLabel, refundStateOf } from "../lib/refund-state.js";
import { adminEventHref, type MemberEventActivityKind } from "../lib/member-activity.js";
import { memberEventActivity } from "./member-activity.js";
import { memberProposalHistory } from "./event-proposals.js";
import { accreditationSubmissions, articleAuthors, auditLog, contributions, events, journalArticles, journalAuthors, journalIssueEditors, journalIssues, memberCommunications, members, memberships } from "../db/schema/index.js";
import { ServiceError, type Actor } from "./authz.js";
import { AUDIT_LABELS, type AuditAction } from "./audit.js";
import { isStaffMember } from "./staff-roles.js";
import { can, reaches, readsPersonEvent, type Capability } from "../lib/capabilities.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { assertOpensRecord } from "./members-record.js";
import { ORG_SHORT_NAME } from "../lib/org.js";

// ── The one history ledger ───────────────────────────────────────────────────

/** The kinds a history row can be. These ARE the filter chips on the record, so
 *  adding one here adds a chip; there is no second list to keep in step (§82). */
export type HistoryGroup = "membership" | "emails" | "events" | "cpd" | "journal" | "changes";

export type HistoryEntry = { id: string; when: string; date: string; group: HistoryGroup; kind: string; detail: string; href?: string };

/**
 * WHERE EACH KIND OF HISTORY ROW COMES FROM, and the row of the agreed matrix
 * it belongs to. A source the actor's role may not read is not queried. Not
 * by chip: the Membership chip holds the joining date (Membership) and the
 * subscription payments (Payments), and the CPD chip the registration fee (the
 * UKCP file) and where each year's submission got to (UKCP registration status).
 *
 * Two are read in part by a scoped grant: the events, conferences only for the
 * Conference organiser and attendance only for the Emails admin
 * (`ATTENDANCE_KINDS`).
 */
export const HISTORY_ACCESS = {
  joined: "person.membership",
  subscription: "person.payments",
  "registration-fee": "person.ukcp-file",
  events: "person.events",
  "ukcp-submissions": "person.ukcp-status",
  emails: "person.comms",
  journal: "person.basic",
  changes: "person.records",
} as const satisfies Record<string, Capability>;
export type HistorySource = keyof typeof HISTORY_ACCESS;

/** The event rows an `audience` grant reads: "attendance", a place booked and
 *  a place attended. */
export const ATTENDANCE_KINDS: ReadonlySet<MemberEventActivityKind> = new Set<MemberEventActivityKind>(["attended", "booked"]);

const CONTRIB_NOUN: Record<string, string> = {
  subscription: "Membership payment",
  donation: "Donation",
  event_ticket: "Event payment",
  article_purchase: "Journal article",
  issue_purchase: "Journal issue",
  registration_fee: "Registration fee",
};
const gbp = (p: number) => `£${(p / 100).toFixed(p % 100 === 0 ? 0 : 2)}`;

/** Which of these events are conferences (a Conference organiser's history). */
async function conferenceEventIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .where(and(inArray(events.id, [...new Set(ids)]), eq(events.category, CONFERENCE_CATEGORY)));
  return new Set(rows.map((r) => r.id));
}

/**
 * ONE history for a member, newest first, with the kind on every row (§82).
 *
 * 🛑 One ledger, exactly like Payments (§45): the unfiltered list IS the
 * timeline, and "Record changes" is a CHIP rather than a second list, so no
 * staff edit or event appears twice.
 *
 * 🛑 WHAT IS DELIBERATELY NOT IN HERE, because it is somewhere else:
 *   · donations and article/issue purchases — money, and Payments owns money.
 *   · staff notes — they have their own drawer, where they can be written.
 *
 * Authorization: each source is read only where the actor's role may read
 * its row of the matrix (`HISTORY_ACCESS`). An Events admin gets the events and
 * what the member has published; an Emails admin the emails sent, the events
 * attended and what was published; a People-write role everything.
 */
export async function getMemberHistory(actor: Actor, memberId: string): Promise<HistoryEntry[]> {
  assertOpensRecord(actor);
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "Member not found.");
  const [m] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");
  /** The actor reads the whole of `source`. A scoped grant is not the whole;
   *  the events below read one themselves. */
  const reads = (source: HistorySource) => can(actor, HISTORY_ACCESS[source], "read");

  // 🛑 JOINED IS THE MEMBERSHIP'S START, NOT THE ROW'S CREATION DATE. The record
  // header says "Member since 1995" off the first membership start
  // (`firstJoinedByMember`), and
  // `members.createdAt` is when the WordPress import ran, not when anybody
  // joined. A person with no started membership (a contact, a guest speaker, an
  // unfinished join) never joined, so has no Joined row.
  const firstJoined = (await firstJoinedByMember([memberId])).get(memberId);
  const entries: { id: string; at: Date; group: HistoryGroup; kind: string; detail: string; href?: string }[] = [];
  if (reads("joined") && firstJoined) entries.push({ id: `joined:${m.id}`, at: firstJoined, group: "membership", kind: "Membership", detail: `Joined the ${ORG_SHORT_NAME}` });

  // 🛑 ENFORCED IN THE QUERY, not by hiding chips: /api/members/<id>/history
  // returns this list as it is. A source the role may not read is not asked
  // for (HISTORY_ACCESS above).
  const contribTypes = [...(reads("subscription") ? ["subscription" as const] : []), ...(reads("registration-fee") ? ["registration_fee" as const] : [])];
  const contribs =
    contribTypes.length === 0
      ? []
      : await db
          .select({ id: contributions.id, type: contributions.type, amountPennies: contributions.amountPennies, status: contributions.status, refundNote: contributions.refundNote, createdAt: contributions.createdAt })
          .from(contributions)
          .where(and(eq(contributions.memberId, memberId), inArray(contributions.type, contribTypes)));
  for (const c of contribs) {
    // Money lives in the Payments ledger. What survives here is the SUBSCRIPTION
    // and the UKCP registration fee, because those are the events that moved the
    // member's standing — not the fact that a card was charged.
    const group: HistoryGroup | null = c.type === "subscription" ? "membership" : c.type === "registration_fee" ? "cpd" : null;
    if (!group) continue;
    const status = paymentStatusLabel(c.status, refundStateOf(c.refundNote, c.status));
    entries.push({
      id: `contrib:${c.id}`,
      at: c.createdAt,
      group,
      kind: group === "cpd" ? "CPD" : "Membership",
      detail: `${CONTRIB_NOUN[c.type] ?? "Payment"} · ${gbp(c.amountPennies)}${status !== "Paid" ? ` (${status.toLowerCase()})` : ""}`,
    });
  }

  // WHAT THIS PERSON HAS DONE WITH THE SOCIETY'S EVENTS — spoken at one, hosted
  // one, organised one, sat in one, or held a place. Spec §2's "profile activity
  // history", and it is the Events chip of this ledger rather than a section of
  // its own: a second list that is a subset of this one is the §82 mistake, and
  // §82 is why there is a ledger at all.
  //
  // Assembled in services/member-activity.ts, in ONE query across the three
  // tables the three facts live in, with the words in client-safe
  // lib/member-activity.ts so the public profile can read them unchanged the day
  // §2's open visibility question is answered.
  //
  // 🛑 AND EVERY ONE OF THEM IS A DOOR: the one screen that answers "what has
  // this person done with us" must lead to the thing it names, as the
  // broadcast rows below do.
  //
  // Read in part by a scoped grant: a Conference organiser sees the rows for
  // conferences only; an Emails admin, attendance only (booked and attended,
  // not spoken at, hosted or organised). Holding both, either's rows
  // (`readsPersonEvent`).
  const readsEvents = reaches(actor, HISTORY_ACCESS.events);
  const activity = readsEvents ? await memberEventActivity(memberId) : [];
  const conferenceIds = reads("events") ? null : await conferenceEventIds(activity.map((a) => a.eventId));
  const shown = conferenceIds ? activity.filter((x) => readsPersonEvent(actor, { conference: conferenceIds.has(x.eventId), attendance: ATTENDANCE_KINDS.has(x.kind) })) : activity;
  for (const a of shown) entries.push({ id: `event:${a.kind}:${a.refId}`, at: a.at, group: "events", kind: "Event", detail: a.detail, href: adminEventHref(a.eventId) });

  // Their conference proposals, accepted or not, each leading to the proposal
  // for whoever may open it. Under Events: a proposal is something this person
  // did with an event, so it is read on the same grant as the rows above, and
  // is not attendance. `memberProposalHistory` filters them by that rule.
  if (readsEvents)
    for (const p of await memberProposalHistory(actor, memberId))
      entries.push({ id: `proposal:${p.id}`, at: p.at, group: "events", kind: "Proposal", detail: p.detail, ...(p.href ? { href: p.href } : {}) });

  const subs = !reads("ukcp-submissions")
    ? []
    : await db
        .select({ id: accreditationSubmissions.id, year: accreditationSubmissions.year, status: accreditationSubmissions.status, updatedAt: accreditationSubmissions.updatedAt })
        .from(accreditationSubmissions)
        .where(eq(accreditationSubmissions.memberId, memberId));
  for (const s of subs)
    entries.push({ id: `cpd:${s.id}`, at: s.updatedAt, group: "cpd", kind: "CPD", detail: `Registration ${s.year - 1}/${String(s.year).slice(-2)} · ${s.status}` });

  const emails = !reads("emails")
    ? []
    : await db
        .select({
          id: memberCommunications.id,
          subject: memberCommunications.subject,
          kind: memberCommunications.kind,
          sentAt: memberCommunications.sentAt,
          campaignId: memberCommunications.campaignId,
          redirectedTo: memberCommunications.redirectedTo,
          // A send SES did not answer keeps only these words as its body.
          unconfirmed: sql<boolean>`${memberCommunications.body} = ${WELCOME_UNCONFIRMED}`,
        })
        .from(memberCommunications)
        .where(eq(memberCommunications.memberId, memberId));
  // Asked once, and only when a row needs it: a staff-only row reached this
  // person if they hold a staff role (lib/email-only-to.ts).
  const staffNow = emails.some((e) => e.redirectedTo === STAFF_ONLY_STAMP) && (await isStaffMember(memberId));
  // And a list-mode row reached them if their sign-in address is on it.
  const signIn = emails.some((e) => onlyToStampAddresses(e.redirectedTo))
    ? ((await db.select({ email: members.email }).from(members).where(eq(members.id, memberId)))[0]?.email ?? null)
    : null;
  for (const e of emails)
    // A broadcast row leads to its campaign: a row without its link is as much
    // a loss as no row.
    //
    // 🛑 AND A ROW THAT DID NOT REACH THEM SAYS SO, ON THE ROW. This ledger is
    // where the office answers "was she told?", and while EMAIL_REDIRECT_TO is
    // set (lib/email-redirect.ts) the message went to a tester instead; while
    // EMAIL_ONLY_TO=staff it went nowhere unless she holds a staff role. The
    // row still belongs here (the send really happened) but unqualified it is
    // the record claiming a member was written to when she was not.
    entries.push({
      id: `email:${e.id}`,
      at: e.sentAt,
      group: "emails",
      kind: "Email",
      detail: reachedMember(e.redirectedTo, staffNow, signIn)
        ? e.unconfirmed
          ? `${e.subject} · ${WELCOME_UNCONFIRMED}`
          : e.subject
        : e.redirectedTo === STAFF_ONLY_STAMP
          ? `${e.subject} · ${STAFF_ONLY_NOTE}`
          : onlyToStampAddresses(e.redirectedTo)
            ? `${e.subject} · ${ONLY_TO_NOTE}`
            : `${e.subject} · redirected to ${e.redirectedTo} — this member did not receive it`,
      href: e.campaignId ? `/admin/emails/${e.campaignId}` : undefined,
    });

  // Journal authorship, via the author↔member link. Gated on `person.basic`
  // (HISTORY_ACCESS), and returns only what a history row needs: it does not
  // borrow the JOURNAL section's gate.
  const articles = !reads("journal")
    ? []
    : await db
    .select({ id: journalArticles.id, title: journalArticles.title, volume: journalIssues.volume, number: journalIssues.number, publishedAt: journalArticles.publishedAt })
    .from(journalAuthors)
    .innerJoin(articleAuthors, eq(articleAuthors.authorId, journalAuthors.id))
    .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(eq(journalAuthors.memberId, memberId));
  for (const a of articles) {
    if (!a.publishedAt) continue;
    const ref = a.volume != null ? ` · ${issueName(a)}` : "";
    entries.push({ id: `article:${a.id}`, at: a.publishedAt, group: "journal", kind: "Journal", detail: `${a.title}${ref}` });
  }

  // Issues this member EDITED ("Editor of 2 issues").
  const edited = !reads("journal")
    ? []
    : await db
    .select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number, publishedAt: journalIssues.publishedAt })
    .from(journalIssueEditors)
    .innerJoin(journalIssues, eq(journalIssues.id, journalIssueEditors.issueId))
    .where(eq(journalIssueEditors.memberId, memberId));
  for (const i of edited) {
    if (!i.publishedAt) continue;
    entries.push({ id: `edited:${i.id}`, at: i.publishedAt, group: "journal", kind: "Journal", detail: `${issueName(i)} · editor` });
  }

  if (reads("changes")) {
    const changes = await db
      .select({ id: auditLog.id, action: auditLog.action, actorLabel: auditLog.actorLabel, createdAt: auditLog.createdAt })
      .from(auditLog)
      .where(eq(auditLog.subjectId, memberId))
      .orderBy(desc(auditLog.createdAt))
      .limit(200);
    for (const c of changes)
      entries.push({
        id: `audit:${c.id}`,
        at: c.createdAt,
        group: "changes",
        kind: "Record change",
        detail: `${AUDIT_LABELS[c.action as AuditAction] ?? c.action} by ${c.actorLabel}`,
      });
  }

  return entries
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .map((e) => ({ id: e.id, when: e.at.toISOString(), date: fullDate(e.at), group: e.group, kind: e.kind, detail: e.detail, ...(e.href ? { href: e.href } : {}) }));
}
