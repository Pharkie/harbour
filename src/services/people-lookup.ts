import { and, asc, count, ilike, inArray, isNull, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import { forKey } from "../lib/api-key-grants.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { LOOKUP_DEFAULT_LIMIT, LOOKUP_MAX_IDS, LOOKUP_MAX_LIMIT, LOOKUP_MIN_CHARS, type LookupResult, type PersonHit } from "../lib/people-lookup.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { currentMemberIds } from "./membership-check.js";
import { consume } from "./rate-limit.js";

// THE ONE LOOKUP EVERY PERSON PICKER USES (docs/staff-permissions.md §2.5).
//
// A picker has to find a person, and that is all it has to do: the speaker on
// an event, the event's organiser, an issue's editors, a campaign's individual
// recipients and test addresses. None of them loads `/api/members`, the whole
// People list, so picking a name does not need the People tab.
//
// 🛑 IT RETURNS FOUR THINGS AND NOTHING ELSE: id, name, email, and whether they
// are a member now. That is the "Name and email" row of the agreed matrix
// (person.basic), except that a key reads member-or-not only under Membership
// (lib/api-key-grants.ts `forKey`): without it `member` comes back null. No tier, no status beyond member-or-not, no address, no
// filing state. A field added to `PersonHit` is a field every picker role can
// read, so it needs a row of that matrix, not a convenience.
//
// 🛑 IT SEARCHES EVERY PERSON RECORD, archived ones included: every row of
// `members` that has not been deleted. People's default hides archived
// records, but archiving is a filing decision and the record "stays findable
// by staff".
//
// 🛑 A SEARCH, NEVER A LIST. Two characters at least, a handful of rows per
// answer, and `LOOKUP_PER_HOUR` searches per person, so a role that may pick a
// person cannot page the whole register out of it with a script of two-letter
// queries. `total` says how many matched in all, which is what the picker's
// "…and N more, keep typing" needs.

export type { LookupResult, PersonHit } from "../lib/people-lookup.js";

/** Searches one person may run in an hour, across the pickers. */
export const LOOKUP_PER_HOUR = 600;

/** Count one search by `who` (a member's id), refusing past `LOOKUP_PER_HOUR`.
 *  Call it after the gate and BEFORE the database is asked, so a refusal says
 *  nothing about what was asked for. */
export async function countLookup(who: string | undefined): Promise<void> {
  if (!(await consume(`lookup:${who ?? "unknown"}`, LOOKUP_PER_HOUR, 60 * 60))) {
    throw new ServiceError("rate_limited", "Too many searches in the last hour. Try again later.");
  }
}

/** The name `nameOf` shows, in SQL, so a search matches what the picker draws:
 *  `full_name` where it has one, else the two halves joined by a space. */
const displayName = sql<string>`coalesce(nullif(btrim(${members.fullName}), ''), concat_ws(' ', nullif(btrim(${members.firstName}), ''), nullif(btrim(${members.lastName}), '')))`;

/** `%` and `_` are wildcards to ILIKE, and `\` is its escape: typed, they are
 *  just characters. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

async function toHits(rows: { id: string; fullName: string | null; firstName: string; lastName: string; email: string }[]): Promise<PersonHit[]> {
  const live = await currentMemberIds(rows.map((r) => r.id));
  return rows.map((r) => ({ id: r.id, name: nameOf(r), email: r.email, member: live.has(r.id) }));
}

const COLUMNS = { id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email };

/**
 * People whose name or email contains `q` (case-insensitive), in name order.
 * Under `LOOKUP_MIN_CHARS` it answers nobody rather than everybody.
 */
export async function lookupPeople(actor: Actor, q: string, opts: { limit?: number } = {}): Promise<LookupResult> {
  assertCan(actor, "person.basic", "read");
  const term = q.trim();
  if (term.length < LOOKUP_MIN_CHARS) return { people: [], total: 0 };
  // Counted per person, after the gate and only for a search that runs. The
  // pickers wait for a pause in typing, so a day's work comes nowhere near it.
  await countLookup(actor?.id);
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? LOOKUP_DEFAULT_LIMIT)), LOOKUP_MAX_LIMIT);
  const pattern = `%${escapeLike(term)}%`;
  const where = and(isNull(members.deletedAt), or(ilike(displayName, pattern), ilike(members.email, pattern)));
  const [rows, [counted]] = await Promise.all([
    db.select(COLUMNS).from(members).where(where).orderBy(asc(sql`lower(${displayName})`), asc(members.email)).limit(limit),
    db.select({ n: count() }).from(members).where(where),
  ]);
  return { people: forKey(actor, await toHits(rows), { membership: ["member"] }), total: counted?.n ?? rows.length };
}

/**
 * The same four facts for people a screen already holds the ids of (a saved
 * campaign draft's recipients). Unknown and deleted ids are left out.
 */
export async function peopleByIds(actor: Actor, ids: readonly string[]): Promise<PersonHit[]> {
  assertCan(actor, "person.basic", "read");
  // The search's own limit, from the same count: up to LOOKUP_MAX_IDS people
  // an answer, so without it ids gathered elsewhere would page out name and
  // email faster than any search.
  await countLookup(actor?.id);
  return forKey(actor, await resolvePeople(ids), { membership: ["member"] });
}

/**
 * `peopleByIds` WITHOUT THE GATE, for a service that has already decided the
 * actor may read the record these people hang off: an event's organiser, on
 * the event's own payload (events.getEventForAdmin, behind the event's gate).
 * Never call it from a route.
 */
export async function resolvePeople(ids: readonly (string | null | undefined)[]): Promise<PersonHit[]> {
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string" && UUID_RE.test(id)))].slice(0, LOOKUP_MAX_IDS);
  if (wanted.length === 0) return [];
  const rows = await db.select(COLUMNS).from(members).where(and(inArray(members.id, wanted), isNull(members.deletedAt)));
  return toHits(rows);
}
