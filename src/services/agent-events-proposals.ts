import { and, eq, inArray, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventProposals, events, members } from "../db/schema/index.js";
import { MAX_KEY_DECISIONS } from "../lib/mcp-tools/events.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { isProposalDecision, MAX_DECISION_NOTE, type ProposalDecision } from "../lib/proposal-review.js";
import { assertVisible } from "./agent-changes.js";
import { assertPlain, eventInHarbour } from "./agent-events-changes.js";
import { ServiceError, type Actor } from "./authz.js";

// AN EVENT'S PROPOSALS THROUGH A KEY (phase 3a): accepting or declining them
// (`decide_proposals`), and adding an accepted proposer to the event's
// speakers (`triage_proposal`'s add_to_speakers). Each through the service the
// Proposals tab calls (services/event-proposals.ts), whose gate is the one
// rule on who reviews: superadmins, the Events admin, and a Conference
// organiser on a conference only (`canReviewProposals`).
//
// 🛑 A PROPOSAL IS THE PUBLIC'S WORDS. Its title, its proposer's name and a
// guest's address were typed on the call's form by anyone at all; the card
// quotes them as the proposer's and flags a name that mixes alphabets. The
// key's own note, which goes in each proposer's email as the Society's, is
// quoted as the key's and may hold no link, phone number, hidden character or
// lookalike word.
//
// 🛑 DECLINING IS WHERE A PROPOSAL ENDS. Deleting one (phase 3b) is held and
// can't be undone: marking it spam is the reviewers' (the tab's button), and a
// plain delete, which has no button, only a guest's proposal and only for
// Events at Edit on every event (`assertProposalRemoval`).

const proposalCols = {
  id: eventProposals.id,
  eventId: eventProposals.eventId,
  title: eventProposals.title,
  sessionKind: eventProposals.sessionKind,
  decision: eventProposals.decision,
  decidedAt: eventProposals.decidedAt,
  memberId: eventProposals.memberId,
  guestName: eventProposals.guestName,
  guestEmail: eventProposals.guestEmail,
  guestRecordId: eventProposals.guestRecordId,
  guestReviewRequired: eventProposals.guestReviewRequired,
  guestManualOnly: eventProposals.guestManualOnly,
  fullName: members.fullName,
  firstName: members.firstName,
  lastName: members.lastName,
  memberEmail: members.email,
};

async function proposalsOf(eventId: string, ids: string[]) {
  const wanted = ids.filter((i) => UUID_RE.test(i));
  if (wanted.length === 0) return [];
  return db
    .select(proposalCols)
    .from(eventProposals)
    .leftJoin(members, and(eq(members.id, eventProposals.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventProposals.eventId, eventId), inArray(eventProposals.id, wanted)));
}
type ProposalRowOf = Awaited<ReturnType<typeof proposalsOf>>[number];

/** Who sent it, as the card names them: a member by their record, a guest by
 *  what they typed. */
const proposerOf = (p: ProposalRowOf): { name: string; email: string; member: boolean } =>
  p.memberId ? { name: nameOf(p), email: p.memberEmail ?? "", member: true } : { name: p.guestName ?? "", email: p.guestEmail ?? "", member: false };

const idsOf = (body: Record<string, unknown>): string[] => (Array.isArray(body.proposal_ids) ? [...new Set(body.proposal_ids.filter((x): x is string => typeof x === "string"))] : []);
const noteOf = (body: Record<string, unknown>): string => (typeof body.note === "string" ? body.note.trim() : "");

async function eventRow(eventId: string) {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db.select({ id: events.id, title: events.title, startsAt: events.startsAt, published: events.published, cancelledAt: events.cancelledAt, speakers: events.speakers }).from(events).where(eq(events.id, eventId)).limit(1);
  return ev ?? null;
}

// ── Accepting or declining ───────────────────────────────────────────────────

export type DecisionPlan = { decision: ProposalDecision; note: string; ids: string[] };

/**
 * May `actor` decide these proposals, as asked? The Proposals tab's gate
 * first (`listProposals`). Then a decision, at most fifty proposals, each this
 * event's and not carrying that decision already (the tab sends those
 * nothing, so the card would name an email that never goes), and a note the
 * owner can read as it will be emailed. Each proposer is counted as read.
 */
export async function assertProposalDecision(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<DecisionPlan> {
  const { assertProposalContact, listProposals } = await import("./event-proposals.js");
  await listProposals(actor, eventId);
  const decision = body.decision;
  if (!isProposalDecision(decision)) throw new ServiceError("invalid", 'Say the decision: "accepted" or "declined".');
  const ids = idsOf(body);
  if (ids.length === 0) throw new ServiceError("invalid", "Name at least one proposal: event_proposals gives their ids.");
  if (ids.length > MAX_KEY_DECISIONS) throw new ServiceError("invalid", `A key decides at most ${MAX_KEY_DECISIONS} proposals in one call.`);
  const rows = await proposalsOf(eventId, ids);
  if (rows.length !== ids.length) throw new ServiceError("not_found", "One of those is not a proposal on this event: event_proposals gives their ids.");
  if (rows.some((r) => r.decision === decision)) throw new ServiceError("invalid", `One of those is ${decision} already, and would be sent nothing: leave it out.`);
  for (const row of rows) assertProposalContact(row);
  const note = noteOf(body);
  if (note) {
    const where = `decide it on the event's Proposals tab in Harbour: ${eventInHarbour(eventId)}?tab=proposals`;
    assertPlain("note", "", note, where, { phones: true });
    if (note.length > MAX_DECISION_NOTE) throw new ServiceError("invalid", `Keep the note under ${MAX_DECISION_NOTE} characters.`);
  }
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, rows.map((r) => r.memberId ?? `proposal:${r.id}`));
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
  return { decision, note, ids };
}

/** Decide them, as the owner allowed: the Proposals tab's own decision on
 *  the ticked rows (`decideProposals`), which queues each proposer's email,
 *  filed "Decided proposals" via the key. */
export async function decideProposalsForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; decision: ProposalDecision; decided: number }> {
  const plan = await assertProposalDecision(actor, eventId, body);
  const { decideProposals } = await import("./event-proposals.js");
  const done = await decideProposals(actor, eventId, { ids: plan.ids, decision: plan.decision, note: plan.note });
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.proposals_decided", subjectLabel: done.list.eventTitle, detail: { eventId, decision: plan.decision, proposals: plan.ids, decided: done.decided } });
  return { event_id: eventId, decision: plan.decision, decided: done.decided };
}

// ── Adding the proposer to the speakers ──────────────────────────────────────

/**
 * May `actor` add this proposal's proposer to the event's speakers? The
 * Proposals tab's gate (`getProposal`). Then an event not cancelled, a
 * proposal accepted, a proposer not already on the programme (where the tab's
 * button adds nothing), and, for a guest, a name with no hidden character,
 * which the event's page would show as the card can't.
 */
export async function assertProposalSpeaker(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ proposalId: string }> {
  const { getProposal } = await import("./event-proposals.js");
  const proposalId = typeof body.proposal_id === "string" ? body.proposal_id : "";
  const p = await getProposal(actor, eventId, proposalId);
  const ev = await eventRow(eventId);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  if (ev.cancelledAt) throw new ServiceError("invalid", "This event is cancelled.");
  if (p.decision !== "accepted") throw new ServiceError("invalid", "Accept the proposal first: decide_proposals.");
  if (p.inSpeakers) throw new ServiceError("invalid", "The proposer is among the event's speakers already.");
  const [row] = await proposalsOf(eventId, [proposalId]);
  if (!row) throw new ServiceError("not_found", "No such proposal.");
  if (!row.memberId) {
    const { assertGuestCanJoin, assertProposalContact } = await import("./event-proposals.js");
    assertProposalContact(row);
    await assertGuestCanJoin(eventId, { name: row.guestName, email: row.guestEmail });
  }
  // 🛑 THEIR BRIEFING GOES AT ONCE when the event is on the site and to come:
  // Harbour's alone (services/agent-soon-email.ts).
  const { assertNoSoonEmail, briefingTimes } = await import("./agent-soon-email.js");
  assertNoSoonEmail(await briefingTimes(eventId, row.memberId ? { members: [row.memberId] } : { addresses: row.guestEmail ? [row.guestEmail] : [] }), "Events, on the event, Proposals");
  try {
    assertVisible("proposer's name", "", proposerOf(row).name);
  } catch {
    throw new ServiceError("invalid", `The proposer's name has a hidden character, which the event's page would show as the owner can't read it. Add them on the event's page in Harbour: ${eventInHarbour(eventId)}`);
  }
  return { proposalId };
}

/** Add them, as the owner allowed: the Proposals tab's own Add to speakers
 *  (`addProposalToSpeakers`), filed "Added a proposer to an event's speakers"
 *  via the key. */
export async function addProposalSpeakerForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; proposal_id: string; in_speakers: boolean }> {
  const { proposalId } = await assertProposalSpeaker(actor, eventId, body);
  const { addProposalToSpeakers } = await import("./event-proposals.js");
  const done = await addProposalToSpeakers(actor, eventId, proposalId);
  const ev = await eventRow(eventId);
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.proposal_speaker_added", subjectId: done.proposer.memberId, subjectLabel: ev?.title ?? null, detail: { eventId, proposalId } });
  return { event_id: eventId, proposal_id: proposalId, in_speakers: done.inSpeakers };
}

// ── Deleting a proposal (phase 3b) ───────────────────────────────────────────

/**
 * May `actor` delete this proposal, as asked? `mark_spam` is the Proposals
 * tab's "Mark as spam and delete", the reviewers' (`deleteSpamProposal`'s
 * gate, a Conference organiser's conferences included). `delete` has no button
 * (decline is where a proposal ends): the API keeps it for a guest who asks to
 * be forgotten, who has no record for an erasure to reach. So a key deletes
 * only a guest's proposal, and only for Events at Edit on every event: a
 * Conference organiser, who has no Delete, declines (decide_proposals) or
 * marks spam. The proposer is counted as read.
 */
export async function assertProposalRemoval(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ proposalId: string; spam: boolean }> {
  const spam = body.action === "mark_spam";
  const proposalId = typeof body.proposal_id === "string" ? body.proposal_id : "";
  const { conferencesOnly, roleCan } = await import("../lib/capabilities.js");
  if (spam) {
    const { getProposal } = await import("./event-proposals.js");
    await getProposal(actor, eventId, proposalId);
  } else {
    if (actor && conferencesOnly({ ...actor, viaKey: undefined })) {
      throw new ServiceError("forbidden", "A Conference organiser has no Delete: decline the proposal (decide_proposals), which is where a proposal ends, or mark it as spam (action mark_spam).");
    }
    if (!roleCan(actor, "events", "write")) {
      const { sectionRefusal } = await import("./authz.js");
      throw sectionRefusal(actor, "events", "write");
    }
  }
  const [row] = await proposalsOf(eventId, [proposalId]);
  if (!row) throw new ServiceError("not_found", "No such proposal on this event: event_proposals gives their ids.");
  if (!spam && row.memberId) {
    throw new ServiceError("invalid", "This proposal is a member's: it goes with their record when they are erased. Decline it (decide_proposals), or mark it as spam (action mark_spam).");
  }
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, [row.memberId ?? `proposal:${row.id}`]);
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
  return { proposalId, spam };
}

/** Delete it, as the owner allowed: the tab's own Mark as spam
 *  (`deleteSpamProposal`, which files its own line via the key), or the
 *  API's delete (`deleteProposal`), filed "Deleted a proposal" via the key,
 *  with its title and never its proposer. */
export async function removeProposalForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; proposal_id: string; spam: boolean }> {
  const { proposalId, spam } = await assertProposalRemoval(actor, eventId, body);
  const svc = await import("./event-proposals.js");
  if (spam) {
    await svc.deleteSpamProposal(actor, eventId, proposalId);
    return { event_id: eventId, proposal_id: proposalId, spam };
  }
  const [p] = await proposalsOf(eventId, [proposalId]);
  const ev = await eventRow(eventId);
  if (!(await svc.deleteProposal(actor, eventId, proposalId))) throw new ServiceError("not_found", "No such proposal.");
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.proposal_deleted", subjectLabel: ev?.title ?? null, detail: { eventId, proposal: p?.title ?? null } });
  return { event_id: eventId, proposal_id: proposalId, spam };
}
