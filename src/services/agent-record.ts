import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, agentChanges, agentChangesSeen, apiKeyHolds, apiKeyJobs, apiKeys, committeeAppointments, committeePositions, emailCampaigns, eventOrganisers, eventPeople, eventProposals, eventTickets, events, members, sitePages } from "../db/schema/index.js";
import { holdsRole } from "../lib/capabilities.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import type { McpToolName } from "../lib/mcp-tools.js";
import { UNDOABLE, undoLine, type UndoPlan } from "./agent-undo.js";
import type { KeyIdentity } from "./api-key-guard.js";
import { ServiceError, type Actor } from "./authz.js";

// THE RECORD OF WHAT AGENTS CHANGE ("By an agent", /account/agents; docs/agents.md
// §6). Every write a key makes through a tool runs at once and is one row here,
// with the person's ask in the key's words, the record it acted on by name and
// what it changed in a line. The key's owner reads their keys' rows, a
// superadmin every key's, newest first and grouped by run, with Undo where
// Harbour can put the change back (services/agent-undo.ts). A `kind` "refused"
// row is a call Harbour refused as its own (`recordAgentRefusal`).
//
// 🛑 WHAT IS KEPT, AND FOR HOW LONG:
// - What Undo puts back (`undo`) and the line of values (`line`): 30 days
//   (`UNDO_DAYS`), cleared by the nightly housekeeping (services/jobs.ts).
// - The key's words (`request`) and the record's name (`target`): kept with
//   the row, as the audit log keeps `detail.keyRequest` (no end date), until
//   the person it acted on (`subject_id`) is erased. Then both go, with the
//   values (`eraseFromAgentRecord`). The audit log differs here: its rows are
//   the Society's evidence and keep `keyRequest` and `subject_label` through
//   an erasure; this record is the owner's view, so a person leaves it.
// Every tool that acts on one person sets `subject_id` (its `person_id`, or
// `SUBJECT_OF`); a call on many people (speakers, attendance, proposals
// decided, UKCP renewals approved) names its event or list, never a person.
// Each change also keeps, in `undo.people`, the bare ids of everyone it
// touched (`peopleTouched`), which outlive the 30 days, so an erasure still
// finds the row. A row that kept no ids and acted on no one person, which an
// erasure could never find (a refusal, or one cleared before ids were kept),
// loses the key's words at 30 days.

/** Writes by one key this close together are one run. */
export const RUN_GAP_MS = 30 * 60_000;
/** How long a change keeps what Undo puts back. */
export const UNDO_DAYS = 30;
/** The most rows the view reads. */
const VIEW_LIMIT = 500;

/** "update_contact_details" as "Update contact details". */
export const toolWords = (tool: string): string => (tool.charAt(0).toUpperCase() + tool.slice(1)).replace(/_/g, " ");

/** Undo's plan, read before the tool runs, or null when it has none. Never
 *  throws: a write is never stopped for want of an Undo. */
export async function undoBefore(actor: Actor, tool: McpToolName, args: Record<string, unknown>): Promise<UndoPlan | null> {
  const u = UNDOABLE[tool];
  if (!u) return null;
  try {
    return await u.before(actor, args);
  } catch {
    return null;
  }
}

const unwrap = (v: unknown): string | null => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "untrusted_member_text" in v) return unwrap((v as Record<string, unknown>).untrusted_member_text);
  return null;
};

const idIn = (o: unknown, k: string): string | null => {
  const v = o && typeof o === "object" ? (o as Record<string, unknown>)[k] : null;
  return typeof v === "string" && UUID_RE.test(v) ? v : null;
};

async function appointee(id: string | null): Promise<string | null> {
  if (!id) return null;
  const [row] = await db.select({ memberId: committeeAppointments.memberId }).from(committeeAppointments).where(eq(committeeAppointments.id, id)).limit(1);
  return row?.memberId ?? null;
}

/** The person a call acted on, for a tool whose arguments carry no
 *  `person_id`: read from what it answered, its Undo plan or the record. */
const SUBJECT_OF: Partial<Record<McpToolName, (args: Record<string, unknown>, out: unknown, plan: UndoPlan | null) => Promise<string | null> | string | null>> = {
  create_person: (_args, out) => idIn(out, "id"),
  // The record kept: the one merged away is gone, its rows moved to this one.
  merge_people: (args) => idIn(args, "keep_id"),
  appoint_to_committee: async (args, out) => idIn(args, "person_id") ?? (await appointee(idIn(args, "appointment_id") ?? idIn(out, "appointment_id"))),
  // The appointment is gone: who held it was read before the call.
  end_committee_appointment: (_args, _out, plan) => idIn(plan, "memberId"),
  cancel_booking: async (args) => {
    const id = idIn(args, "booking_id");
    if (!id) return null;
    const [t] = await db.select({ memberId: eventTickets.memberId }).from(eventTickets).where(eq(eventTickets.id, id)).limit(1);
    return t?.memberId ?? null;
  },
  review_ukcp_renewal: (_args, out) => idIn(out, "person_id"),
  ukcp_renewal_items: (_args, out) => idIn(out, "person_id"),
  // The proposer, a guest's proposal linked to a member included. Deleting a
  // proposal is Harbour's alone, and taking someone off a waiting list too, so
  // no call that runs removes the row naming its person.
  triage_proposal: (args) => proposer(idIn(args, "proposal_id")),
};

async function proposer(id: string | null): Promise<string | null> {
  if (!id) return null;
  const [row] = await db.select({ memberId: eventProposals.memberId }).from(eventProposals).where(eq(eventProposals.id, id)).limit(1);
  return row?.memberId ?? null;
}

/** Calls that reach people their arguments need not name: the programme of
 *  their event, and for the last three its bookings too. */
const PROGRAMME_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>(["update_event_draft", "change_live_event", "delete_event_draft", "message_attendees", "cancel_event", "issue_cpd_certificates"]);
const BOOKING_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>(["message_attendees", "cancel_event", "issue_cpd_certificates"]);

/** Who a call may touch that it won't name once it has run (a speaker taken
 *  off), read before it runs. Never throws. */
export async function peopleBefore(tool: McpToolName, args: Record<string, unknown>): Promise<string[]> {
  const eventId = idIn(args, "event_id");
  if (!eventId || !PROGRAMME_TOOLS.has(tool)) return [];
  // A change to an event's words reaches nobody on it.
  if ((tool === "update_event_draft" || tool === "change_live_event") && args.speakers === undefined && args.organiser_ids === undefined) return [];
  try {
    const rows = await Promise.all([
      db.select({ id: eventPeople.memberId }).from(eventPeople).where(eq(eventPeople.eventId, eventId)),
      db.select({ id: eventOrganisers.memberId }).from(eventOrganisers).where(eq(eventOrganisers.eventId, eventId)),
      BOOKING_TOOLS.has(tool) ? db.select({ id: eventTickets.memberId }).from(eventTickets).where(eq(eventTickets.eventId, eventId)) : [],
    ]);
    return rows.flat().flatMap((r) => (r.id ? [r.id] : []));
  } catch (e) {
    console.error("[agent-record] people not read before", tool, e);
    return [];
  }
}

/** Every uuid anywhere in a value. */
function uuidsIn(v: unknown, into: Set<string>): void {
  if (typeof v === "string") {
    if (UUID_RE.test(v)) into.add(v);
  } else if (v && typeof v === "object") for (const x of Object.values(v)) uuidsIn(x, into);
}

/** The ids of the people a call touched: those it names, the holders of the
 *  bookings, proposals, renewals and appointments it names, and `before`. */
async function peopleTouched(args: unknown, out: unknown, plan: unknown, before: string[]): Promise<string[]> {
  const named = new Set<string>();
  uuidsIn([args, out, plan], named);
  const ids = [...named];
  const rows = ids.length
    ? await Promise.all([
        db.select({ id: members.id }).from(members).where(inArray(members.id, ids)),
        db.select({ id: eventTickets.memberId }).from(eventTickets).where(inArray(eventTickets.id, ids)),
        db.select({ id: eventProposals.memberId }).from(eventProposals).where(inArray(eventProposals.id, ids)),
        db.select({ id: accreditationSubmissions.memberId }).from(accreditationSubmissions).where(inArray(accreditationSubmissions.id, ids)),
        db.select({ id: committeeAppointments.memberId }).from(committeeAppointments).where(inArray(committeeAppointments.id, ids)),
      ])
    : [];
  return [...new Set([...before, ...rows.flat().flatMap((r) => (r.id ? [r.id] : []))])];
}

/** A plan that puts something back, not only the ids of those touched. */
const canPutBack = (plan: unknown): boolean => plan !== null && (plan as UndoPlan).kind !== "people";

/** The record a call acted on, by name, and the person where it is one. */
async function agentTargetOf(tool: McpToolName, args: Record<string, unknown>, out: unknown, plan: UndoPlan | null): Promise<{ target: string | null; subjectId: string | null }> {
  const id = (k: string): string | null => idIn(args, k);
  const personId = id("person_id") ?? (await SUBJECT_OF[tool]?.(args, out, plan)) ?? null;
  if (personId) {
    const [p] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, personId)).limit(1);
    if (p) return { target: nameOf(p) || p.email, subjectId: personId };
  }
  const o = (out && typeof out === "object" ? out : {}) as Record<string, unknown>;
  const eventId = id("event_id");
  if (eventId) {
    const [e] = await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1);
    if (e) return { target: e.title, subjectId: null };
  }
  const pageId = id("page_id");
  if (pageId) {
    const [pg] = await db.select({ slug: sitePages.slug }).from(sitePages).where(eq(sitePages.id, pageId)).limit(1);
    if (pg) return { target: `/${pg.slug}`, subjectId: null };
  }
  const campaignId = id("campaign_id");
  if (campaignId) {
    const [c] = await db.select({ subject: emailCampaigns.subject }).from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
    if (c) return { target: c.subject, subjectId: null };
  }
  const postId = id("post_id");
  if (postId) {
    const [c] = await db.select({ title: committeePositions.title }).from(committeePositions).where(eq(committeePositions.id, postId)).limit(1);
    if (c) return { target: c.title, subjectId: null };
  }
  const slug = unwrap(o.address) ?? (typeof args.slug === "string" ? `/${args.slug.replace(/^\/+/, "")}` : null);
  const named = unwrap(o.name) ?? unwrap(o.title) ?? unwrap(o.subject) ?? slug ?? unwrap(args.title) ?? unwrap(args.subject) ?? unwrap(args.name);
  return { target: named, subjectId: null };
}

/**
 * Record a write a key made, once it has run. Never throws: the write has
 * happened, and a lost row is logged rather than turned into an error the
 * agent would retry.
 */
export async function recordAgentChange(
  actor: Actor,
  key: KeyIdentity,
  tool: McpToolName,
  args: Record<string, unknown>,
  request: string | null,
  out: unknown,
  plan: UndoPlan | null,
  before: string[] = [],
): Promise<void> {
  try {
    const u = UNDOABLE[tool];
    let undo: UndoPlan | null = plan;
    if (undo && u?.after) undo = await u.after(actor, args, out, undo).catch(() => null);
    const { target, subjectId } = await agentTargetOf(tool, args, out, plan);
    // `others` is who else held a post when it was ended (agent-undo.ts):
    // the call did not touch them.
    const { others: _others, ...scanned } = (undo ?? plan ?? {}) as Record<string, unknown>;
    const people = await peopleTouched(args, out, scanned, before).catch((e) => (console.error("[agent-record] people not kept", tool, e), null));
    await db.insert(agentChanges).values({
      kind: "change",
      keyId: key.id,
      keyName: key.name,
      ownerId: key.memberId,
      tool,
      request,
      target,
      subjectId,
      line: undo ? undoLine(undo) : null,
      // `changes` is empty for the previous version, which reads it on Undo.
      undo: people?.length ? { ...(undo ?? { kind: "people", changes: [] }), people } : undo,
    });
  } catch (e) {
    console.error("[agent-record] change not recorded", tool, e);
  }
}

/** Record a call Harbour refused because it keeps it to itself, with the line
 *  the agent read. Never throws. */
export async function recordAgentRefusal(key: KeyIdentity, tool: string, request: string | null, line: string): Promise<void> {
  try {
    await db.insert(agentChanges).values({ kind: "refused", keyId: key.id, keyName: key.name, ownerId: key.memberId, tool, request, line });
  } catch (e) {
    console.error("[agent-record] refusal not recorded", tool, e);
  }
}

export type AgentChangeRow = {
  id: string;
  at: string;
  kind: "change" | "refused";
  keyName: string;
  /** Whose key, for a superadmin reading another person's key; null for their own. */
  ownerName: string | null;
  tool: string;
  toolWords: string;
  request: string | null;
  target: string | null;
  line: string | null;
  undoable: boolean;
  undoneAt: string | null;
};

export type AgentRun = { keyName: string; ownerName: string | null; from: string; to: string; changes: AgentChangeRow[] };

/** Who may read a change: its key's owner, or a superadmin. */
const everyKey = (actor: Actor): boolean => holdsRole(actor, "superadmin");

/** The changes and refusals `actor` may read, newest first, grouped by run: one
 *  key's rows, each within `RUN_GAP_MS` of the one before. */
export async function agentRuns(actor: Actor): Promise<{ runs: AgentRun[]; everyKey: boolean }> {
  if (!actor?.id || actor.viaKey) throw new ServiceError("forbidden", "Sign in to Harbour to read this.");
  const all = everyKey(actor);
  const rows = await db
    .select({
      id: agentChanges.id,
      at: agentChanges.at,
      kind: agentChanges.kind,
      keyId: agentChanges.keyId,
      keyName: agentChanges.keyName,
      ownerId: agentChanges.ownerId,
      tool: agentChanges.tool,
      request: agentChanges.request,
      target: agentChanges.target,
      line: agentChanges.line,
      undo: agentChanges.undo,
      undoneAt: agentChanges.undoneAt,
      ownerFull: members.fullName,
      ownerFirst: members.firstName,
      ownerLast: members.lastName,
      ownerEmail: members.email,
    })
    .from(agentChanges)
    .leftJoin(members, eq(members.id, agentChanges.ownerId))
    .where(all ? undefined : eq(agentChanges.ownerId, actor.id))
    .orderBy(desc(agentChanges.at))
    .limit(VIEW_LIMIT);

  const runs: AgentRun[] = [];
  let last: { key: string; at: number; run: AgentRun } | null = null;
  for (const r of rows) {
    const runKey = `${r.keyId ?? ""}|${r.keyName}|${r.ownerId ?? ""}`;
    const at = r.at.getTime();
    // A superadmin reads whose key it was; their own reads as theirs.
    const ownerName = all && r.ownerId !== actor.id ? nameOf({ fullName: r.ownerFull, firstName: r.ownerFirst, lastName: r.ownerLast }) || r.ownerEmail || "A former member of staff" : null;
    const row: AgentChangeRow = {
      id: r.id,
      at: r.at.toISOString(),
      kind: r.kind,
      keyName: r.keyName,
      ownerName,
      tool: r.tool,
      toolWords: toolWords(r.tool),
      request: r.request,
      target: r.target,
      line: r.line,
      undoable: r.kind === "change" && canPutBack(r.undo) && r.undoneAt === null && r.tool in UNDOABLE && Date.now() - r.at.getTime() <= UNDO_DAYS * 86_400_000,
      undoneAt: r.undoneAt?.toISOString() ?? null,
    };
    if (last && last.key === runKey && last.at - at <= RUN_GAP_MS) {
      last.run.changes.push(row);
      last.run.from = row.at;
      last.at = at;
    } else {
      const run: AgentRun = { keyName: r.keyName, ownerName, from: row.at, to: row.at, changes: [row] };
      runs.push(run);
      last = { key: runKey, at, run };
    }
  }
  return { runs, everyKey: all };
}

/**
 * Undo one change, as `actor` (the key's owner or a superadmin), through the
 * same services the change went through. Refused, naming what changed, when
 * the record is no longer as the agent left it; refused for a change with no
 * Undo, one undone already, or one older than `UNDO_DAYS`.
 */
export async function undoAgentChange(actor: Actor, id: string): Promise<{ undone: true }> {
  if (!actor?.id || actor.viaKey) throw new ServiceError("forbidden", "Sign in to Harbour to undo a change.");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "That change is not in the record.");
  const [row] = await db.select().from(agentChanges).where(eq(agentChanges.id, id)).limit(1);
  if (!row || (row.ownerId !== actor.id && !everyKey(actor))) throw new ServiceError("not_found", "That change is not in the record.");
  if (row.undoneAt) throw new ServiceError("invalid", "That change has been undone already.");
  const u = UNDOABLE[row.tool as McpToolName];
  if (row.kind !== "change" || !u || !row.undo || !canPutBack(row.undo)) throw new ServiceError("invalid", "Harbour can't undo that change here. Change it in Harbour.");
  // The nightly housekeeping clears the plan after `UNDO_DAYS`; refused here
  // too, so a change it has not reached yet is no different.
  if (Date.now() - row.at.getTime() > UNDO_DAYS * 86_400_000) throw new ServiceError("invalid", "That change is too old to undo here. Change it in Harbour.");
  // Claimed first, so two presses never undo it twice.
  const [claimed] = await db
    .update(agentChanges)
    .set({ undoneAt: new Date(), undoneBy: actor.id })
    .where(and(eq(agentChanges.id, id), sql`${agentChanges.undoneAt} is null`))
    .returning({ id: agentChanges.id });
  if (!claimed) throw new ServiceError("invalid", "That change has been undone already.");
  try {
    await u.undo(actor, row.undo as UndoPlan);
  } catch (e) {
    await db.update(agentChanges).set({ undoneAt: null, undoneBy: null }).where(eq(agentChanges.id, id));
    throw e;
  }
  return { undone: true };
}

/** What Undo keeps goes `UNDO_DAYS` on (the nightly housekeeping,
 *  services/jobs.ts), all but the ids of the people touched. The row stays,
 *  without its values. Answers how many. */
export async function pruneAgentUndo(): Promise<number> {
  const old = lt(agentChanges.at, sql`now() - (${UNDO_DAYS} * interval '1 day')`);
  const cleared = await db
    .update(agentChanges)
    .set({ undo: sql`CASE WHEN jsonb_array_length(${agentChanges.undo} -> 'people') > 0 THEN jsonb_build_object('kind', 'people', 'changes', '[]'::jsonb, 'people', ${agentChanges.undo} -> 'people') END`, line: null })
    .where(and(isNotNull(agentChanges.undo), sql`(${agentChanges.undo} ->> 'kind' is distinct from 'people' or ${agentChanges.undo} -> 'people' = '[]'::jsonb)`, old))
    .returning({ id: agentChanges.id });
  await db.update(agentChanges).set({ request: null }).where(and(isNull(agentChanges.undo), isNull(agentChanges.subjectId), isNotNull(agentChanges.request), old));
  return cleared.length;
}

/** An erased person leaves the record: who it was, the key's words about
 *  them, and every value kept. */
export async function eraseFromAgentRecord(memberId: string): Promise<void> {
  await db.update(agentChanges).set({ target: "An erased person", line: null, undo: null, request: null }).where(eq(agentChanges.subjectId, memberId));
  // A change to several people acts on an event or a list: it keeps that name
  // and loses the rest. One recorded before the ids were kept still has a
  // speaker's in its values.
  const held = (side: "from" | "to") => sql`${agentChanges.undo} @> ${JSON.stringify({ changes: [{ field: "speakers", [side]: [{ person_id: memberId }] }] })}::jsonb`;
  const touched = sql`${agentChanges.undo} @> ${JSON.stringify({ people: [memberId] })}::jsonb`;
  await db.update(agentChanges).set({ line: null, undo: null, request: null }).where(or(touched, held("from"), held("to")));
}

/** How many changes `actor`'s own keys made since they last read the record
 *  (their account page's line); 0 when none, or they hold no key. */
export async function unseenAgentChanges(actor: Actor): Promise<number> {
  if (!actor?.id || actor.viaKey) return 0;
  const [seen] = await db.select({ at: agentChangesSeen.seenAt }).from(agentChangesSeen).where(eq(agentChangesSeen.memberId, actor.id)).limit(1);
  const [row] = await db
    .select({ n: count() })
    .from(agentChanges)
    .where(and(eq(agentChanges.ownerId, actor.id), eq(agentChanges.kind, "change"), seen ? gt(agentChanges.at, seen.at) : undefined));
  return row?.n ?? 0;
}

/** `actor` has read the record now. */
export async function markAgentChangesSeen(actor: Actor): Promise<void> {
  if (!actor?.id || actor.viaKey) return;
  await db.insert(agentChangesSeen).values({ memberId: actor.id }).onConflictDoUpdate({ target: agentChangesSeen.memberId, set: { seenAt: new Date() } });
}

/** How many of `actor`'s own keys' requests were still waiting for their
 *  approval when agents' calls began to run at once (17 Nov 2026): dropped,
 *  never run, and said once on "By an agent". Only what the approvals list
 *  showed: a pending request, of a key not revoked, outside a job the agent
 *  had not sent yet. 🛑 SAID ONCE: the requests counted are marked void as
 *  they are counted, which the previous version reads as never to run.
 *  EXPAND-CONTRACT: writes `api_key_holds`, which goes with that table. */
export async function droppedHolds(actor: Actor): Promise<number> {
  if (!actor?.id || actor.viaKey) return 0;
  const shown = db
    .select({ id: apiKeyHolds.id })
    .from(apiKeyHolds)
    .innerJoin(apiKeys, eq(apiKeys.id, apiKeyHolds.keyId))
    .leftJoin(apiKeyJobs, eq(apiKeyJobs.id, apiKeyHolds.jobId))
    .where(and(eq(apiKeys.memberId, actor.id), isNull(apiKeys.revokedAt), eq(apiKeyHolds.status, "pending"), or(isNull(apiKeyHolds.jobId), eq(apiKeyJobs.status, "submitted"))));
  const dropped = await db.update(apiKeyHolds).set({ status: "void" }).where(inArray(apiKeyHolds.id, shown)).returning({ id: apiKeyHolds.id });
  return dropped.length;
}
