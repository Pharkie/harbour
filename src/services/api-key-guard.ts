import { createHash, randomUUID } from "node:crypto";

import { and, count, desc, eq, gt, gte, isNull, lt, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { apiKeyPersonReads, apiKeyRequests, apiKeys, members } from "../db/schema/index.js";
import { API_KEY_LIMITS, classifyKeyRequest, normaliseKeyPath, paramOf, type KeyBody } from "../lib/api-key-limits.js";
import { aloneLine } from "../lib/api-key-rules.js";
import { keyRouteFor } from "../lib/api-key-routes.js";
import { baseUrl } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { errorStatus, ServiceError, type Actor } from "./authz.js";
import { AGENT_HOLDS } from "./agent-area-holds.js";
import type { HoldEntry } from "./agent-holds.js";
import { HarboursAlone } from "./agent-soon-email.js";
import { requestKey } from "./api-keys.js";
import { consume, refund } from "./rate-limit.js";

// The detection layer in front of every request made with an API key.
// Server-side, so the agent cannot talk past it: the
// key acts within its owner's role, and this decides whether THIS request, in
// the run of requests before it, looks like ordinary work.
//
//   blocked   → a route a key may never use: cookie-only, a write not on
//               `KEY_WRITES`, or not in the table at all (lib/api-key-routes.ts)
//   alone     → what Harbour keeps to itself (lib/api-key-rules.ts `aloneOf`):
//               403, in one line naming where in Harbour it is done, and
//               recorded for the key's owner (services/agent-record.ts)
//   limited   → over a velocity, bulk, read or sensitive-field limit: 429
//   busy      → another request with the same key, or another of the owner's
//               keys, is being screened: 429
//
// Everything else runs at once, and is recorded for the key's owner to review
// (services/agent-record.ts). Trips email the key's owner, and only them,
// and leave an audit row, at most one of each per key and kind an hour. Beside
// the hourly limits per key, a DAILY budget per owner, across all their keys, counts the people
// read, the records written to, and the sign-in email changes, under
// a lock per owner. Thresholds: lib/api-key-limits.ts.

export type KeyIdentity = { id: string; name: string; memberId: string; ownerName: string };

/** `wouldRefuse`: a dry run (`screenKeyRequest` with `dry`) that the write
 *  limits would refuse if it were sent for real, naming the limit. */
export type Screening = { ok: true; wouldRefuse?: string; alone?: true } | { ok: false; status: number; error: string; retryAfter?: number; alone?: true };

export const REFUSED = "This can't be done with an API key. Sign in to Harbour to do it.";
/** A path that is no route of Harbour's: there is nothing to sign in for. */
export const NO_SUCH_ROUTE = "Harbour has no such route for an API key.";
/** Any route under /api but the MCP endpoint (lib/api-key-routes.ts, tools only). */
export const TOOLS_ONLY = "An API key works only through Harbour's agent tools, at /api/mcp.";
/** Where in Harbour a refused request is done, when its path names one
 *  record with its own screen there: an event's or a page's editor. */
const HARBOUR_SCREENS: [RegExp, string][] = [
  [/^\/api\/events\/([0-9a-f-]{36})(\/|$)/, "/admin/events/"],
  [/^\/api\/website\/pages\/([0-9a-f-]{36})(\/|$)/, "/admin/website/pages/"],
  [/^\/api\/members\/([0-9a-f-]{36})(\/|$)/, "/admin/people/"],
];
/** Refusals recorded per key an hour; past it, nothing more is written. */
const REFUSALS_RECORDED_PER_HOUR = 20;

/**
 * 🛑 A REFUSED REQUEST SAYS WHERE TO DO IT, AND IS RECORDED BY ROUTE. The
 * answer is one the agent can pass on: its record's screen in Harbour where
 * there is one. An Activity entry "API key refused" names the route (its
 * table key, or "(no such route)", never the caller's own path) and the key,
 * once per key and route an hour, so a superadmin reading Reports → Activity
 * sees which refused routes keys ask for (lib/api-key-routes.ts `KEY_WRITES`,
 * which is how one is opened).
 *
 * 🛑 BOUNDED PER KEY: past `REFUSALS_RECORDED_PER_HOUR` refusals in an hour,
 * nothing more is recorded, the limit trips once (an audit row and the
 * owner's alert), and the key is still answered 403.
 */
export async function refuseKeyRequest(key: KeyIdentity, actor: Actor, method: string, path: string): Promise<string> {
  const found = keyRouteFor(normaliseKeyPath(path) ?? path);
  const route = `${method.toUpperCase()} ${found?.key ?? "(no such route)"}`;
  try {
    if ((await refusalRecordable(key, actor)) && (await consume(`apikey-refused:${key.id}:${route}`, 1, API_KEY_LIMITS.alertEverySeconds))) {
      const { recordAudit } = await import("./audit.js");
      await recordAudit({ actor, action: "api_key.route_refused", subjectId: key.memberId, detail: { key: key.name, route } });
    }
  } catch (err) {
    console.error("[api-keys] refusal not recorded", key.id, route, err);
  }
  for (const [pattern, screen] of HARBOUR_SCREENS) {
    const id = pattern.exec(path)?.[1];
    if (id) return `This can't be done with an API key. Do it in Harbour: ${baseUrl()}${screen}${id}`;
  }
  if (!found) return NO_SUCH_ROUTE;
  return found.key === "/api/**" ? TOOLS_ONLY : REFUSED;
}

/** One more refusal by this key may be recorded this hour: false past
 *  `REFUSALS_RECORDED_PER_HOUR`, the limit tripped as it is passed. Shared by
 *  the Activity entry above and the refusal's row in "By an agent"
 *  (services/mcp-shared.ts). */
export async function refusalRecordable(key: KeyIdentity, actor: Actor): Promise<boolean> {
  if (await consume(`apikey-refused:${key.id}`, REFUSALS_RECORDED_PER_HOUR, 3600)) return true;
  await trip(key, actor, "refused", `More than ${REFUSALS_RECORDED_PER_HOUR} refused requests in an hour`);
  return false;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Requests in flight per key, and per owner across their keys, in this
 *  process (Harbour runs one), and whether one of them is a held request
 *  running alone. */
const inFlight = new Map<string, { n: number; alone: boolean }>();
const ownerInFlight = new Map<string, { n: number; alone: boolean }>();

/** A claimed in-flight place: call it to release the place. `bindOwner`
 *  counts it against its key's owner once the key is known (false while one
 *  of the owner's requests runs alone). `claimAlone` succeeds only when no
 *  other request with the key, or with any of the owner's keys once bound, is
 *  running, and then refuses every new one until this place is released. */
export type KeyFlight = (() => void) & { claimAlone: () => boolean; bindOwner: (memberId: string) => boolean };

/**
 * 🛑 BEFORE ANY DATABASE CONNECTION. Claim one of the key's in-flight places
 * (`inFlightPerKey`), keyed by the secret's hash, so it is decided before the
 * key is even looked up. Null when the key already has its share running: the
 * middleware answers 429 with Retry-After, and a runaway agent's parallel
 * burst never occupies the connection pool everyone else needs. Otherwise a
 * release to call once the response is ready.
 */
export function claimInFlight(secret: string): KeyFlight | null {
  return claimInFlightByHash(sha256(secret));
}

/** `claimInFlight` by the secret's stored hash (`api_keys.secret_hash`): for
 *  a held request its owner's Allow runs, which holds no secret. */
export function claimInFlightByHash(k: string): KeyFlight | null {
  const now = inFlight.get(k) ?? { n: 0, alone: false };
  if (now.alone || now.n >= API_KEY_LIMITS.inFlightPerKey) return null;
  inFlight.set(k, { n: now.n + 1, alone: false });
  let done = false;
  let mine = false;
  let owner: string | null = null;
  const drop = (map: Map<string, { n: number; alone: boolean }>, id: string) => {
    const cur = map.get(id) ?? { n: 1, alone: false };
    if (cur.n <= 1) map.delete(id);
    else map.set(id, { n: cur.n - 1, alone: mine ? false : cur.alone });
  };
  const release = () => {
    if (done) return;
    done = true;
    drop(inFlight, k);
    if (owner) drop(ownerInFlight, owner);
  };
  const bindOwner = (memberId: string) => {
    if (done) return false;
    if (owner) return true;
    const cur = ownerInFlight.get(memberId) ?? { n: 0, alone: false };
    if (cur.alone) return false;
    ownerInFlight.set(memberId, { n: cur.n + 1, alone: false });
    owner = memberId;
    return true;
  };
  // 🛑 ALONE PER OWNER, NOT PER KEY: a second of the owner's keys must not
  // change a draft between the check of what the owner allowed and the
  // publish it allowed.
  const claimAlone = () => {
    const cur = inFlight.get(k);
    if (done || !cur || cur.n !== 1) return false;
    const o = owner ? ownerInFlight.get(owner) : undefined;
    if (owner && (!o || o.n !== 1)) return false;
    cur.alone = mine = true;
    if (o) o.alone = true;
    return true;
  };
  return Object.assign(release, { claimAlone, bindOwner });
}
const ago = (seconds: number) => sql`now() - (${seconds} * interval '1 second')`;

/** What the alert's reader is sent to, when it is not their own key's page
 *  (a scheduled email no key changed: the draft it went back to). */
type Cta = { next: string; button: string; url: string };

/** Email the key's OWNER about their key, whatever their role, once an hour
 *  per key and kind (or `always`). 🛑 NOBODY ELSE: another superadmin is never
 *  told about someone else's key. 🛑 THE HOUR'S ALERT IS SPENT
 *  ONLY ON A SEND THAT WENT OUT: when the owner's email was not accepted, it
 *  is logged and given back, so the next trip tries again.
 *
 *  A `held` request's alert carries the button to "Waiting for your approval"
 *  on their account page, where they allow or refuse it; any other, the
 *  button to AI agent access there, to pause the key. */
async function alert(key: KeyIdentity, kind: string, what: string, always = false, cta?: Cta): Promise<boolean> {
  const slot = `apikey-alert:${key.id}:${kind}`;
  const spent = !always;
  let sent = false;
  try {
    if (spent && !(await consume(slot, 1, API_KEY_LIMITS.alertEverySeconds))) return false;
    const [owner] = await db.select({ email: members.email }).from(members).where(and(eq(members.id, key.memberId), isNull(members.deletedAt))).limit(1);
    if (!owner?.email) console.error("[api-keys] alert not sent", key.id, kind, "the owner has no email");
    else {
      const next = cta?.next ?? "If you didn’t mean it, pause the key on your account page.";
      const { sendSystemEmail } = await import("./system-emails.js");
      const { result } = await sendSystemEmail("api-key-alert", owner.email, {
        vars: { owner: key.ownerName, key_name: key.name, what, next, button: cta?.button ?? "Open AI agent access" },
        ctaUrl: cta?.url ?? `${baseUrl()}/account#api-keys`,
      });
      if (result.ok) sent = true;
      else console.error("[api-keys] alert not sent", key.id, kind, result.reason);
    }
  } catch (err) {
    console.error("[api-keys] alert failed", key.id, err);
  }
  if (spent && !sent) await refund(slot);
  return sent;
}

/**
 * A key's create, logged against what it made: its request row named the
 * collection (`path`), as the new id was not yet known, and now names the
 * record, so `lastChangedWithKey` finds it.
 */
export async function noteKeyCreated(keyId: string, path: string, recordId: string): Promise<void> {
  const [row] = await db
    .select({ id: apiKeyRequests.id })
    .from(apiKeyRequests)
    .where(and(eq(apiKeyRequests.keyId, keyId), eq(apiKeyRequests.method, "POST"), eq(apiKeyRequests.path, path), sql`split_part(${apiKeyRequests.record}, '#', 1) = ${path}`))
    .orderBy(desc(apiKeyRequests.at))
    .limit(1);
  if (row) await db.update(apiKeyRequests).set({ record: recordId }).where(eq(apiKeyRequests.id, row.id));
}

/**
 * 🛑 THE CHECKS A ROUTE MAKES BEFORE IT RUNS: each route's `check`
 * (services/agent-<area>-holds.ts), made before the call, and before its dry
 * run, so a change the key could never make is refused in its own words.
 */
const PRE_CHECKS: Record<string, NonNullable<HoldEntry["check"]>> = Object.fromEntries(
  Object.entries(AGENT_HOLDS).flatMap(([route, entry]) => (entry.check ? [[route, entry.check]] : [])),
);

/** A trip leaves an audit row and alerts, each at most once per key and kind
 *  an hour, so a loop hammering a limit writes one row, not thousands. */
async function trip(key: KeyIdentity, actor: Actor, kind: string, what: string): Promise<void> {
  if (await consume(`apikey-trip:${key.id}:${kind}`, 1, API_KEY_LIMITS.alertEverySeconds)) {
    const { recordAudit } = await import("./audit.js");
    await recordAudit({ actor, action: "api_key.limit_tripped", subjectId: key.memberId, detail: { key: key.name, limit: kind, what } });
  }
  await alert(key, kind, what);
}

// ── The read cap: distinct people a key's responses return ─────────────────

const READS_WHAT = `Reached more than ${API_KEY_LIMITS.personReadsPerHour} people's records in an hour`;
const READS_DAY_WHAT = `Reached more than ${API_KEY_LIMITS.personReadsPerDay} people's records in a day, across all the owner's keys`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type PersonCap =
  | { within: true }
  /** Over a cap. `exhausted` when the key (or its owner, for the day) had
   *  already reached it before this request: refused, never held. */
  | { within: false; exhausted: boolean; limit: "reads" | "reads-day"; what: string };

/** Within the key's lock: are these people within the key's hourly cap and
 *  its owner's daily budget, counting each person once however often they
 *  come back? Recorded when they are, or regardless when `confirmed` (the
 *  owner said yes to this request). */
async function withinPersonCap(tx: Tx, keyId: string, people: readonly string[], confirmed = false, record = true): Promise<PersonCap> {
  if (people.length === 0) return { within: true };
  const L = API_KEY_LIMITS;
  // Every person any of the owner's keys read in the last day, and whether
  // this key read them in the last hour.
  const owner = sql`(select ${apiKeys.memberId} from ${apiKeys} where ${apiKeys.id} = ${keyId})`;
  const recent = await tx
    .select({ person: apiKeyPersonReads.person, thisHour: sql<boolean>`${apiKeyPersonReads.keyId} = ${keyId} and ${apiKeyPersonReads.at} > ${ago(3600)}` })
    .from(apiKeyPersonReads)
    .innerJoin(apiKeys, eq(apiKeys.id, apiKeyPersonReads.keyId))
    .where(and(sql`${apiKeys.memberId} = ${owner}`, gt(apiKeyPersonReads.at, ago(86_400))));
  const hour = new Set(recent.filter((r) => r.thisHour).map((r) => r.person));
  const day = new Set(recent.map((r) => r.person));
  if (!confirmed) {
    const overHour = hour.size + people.filter((p) => !hour.has(p)).length > L.personReadsPerHour;
    const overDay = day.size + people.filter((p) => !day.has(p)).length > L.personReadsPerDay;
    if (overDay) return { within: false, exhausted: day.size >= L.personReadsPerDay || hour.size >= L.personReadsPerHour, limit: "reads-day", what: READS_DAY_WHAT };
    if (overHour) return { within: false, exhausted: hour.size >= L.personReadsPerHour, limit: "reads", what: READS_WHAT };
  }
  if (!record) return { within: true };
  await tx
    .insert(apiKeyPersonReads)
    .values(people.map((person) => ({ keyId, person })))
    .onConflictDoUpdate({ target: [apiKeyPersonReads.keyId, apiKeyPersonReads.person], set: { at: sql`now()` } });
  return { within: true };
}

/** The request a keyed actor was last screened for (`screenKeyRequest`),
 *  so a list over the read cap can be held bound to it. Keyed by the actor
 *  object the middleware, or the MCP endpoint, passes on to the handler. */
type Screened = { method: string; path: string; route: string; dry: boolean };
const screenedFor = new WeakMap<object, Screened>();

async function keyIdentity(keyId: string): Promise<KeyIdentity> {
  const [k] = await db
    .select({ id: apiKeys.id, name: apiKeys.name, memberId: apiKeys.memberId, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(apiKeys)
    .innerJoin(members, eq(members.id, apiKeys.memberId))
    .where(eq(apiKeys.id, keyId))
    .limit(1);
  return { id: keyId, name: k?.name ?? "", memberId: k?.memberId ?? "", ownerName: k ? nameOf(k) : "" };
}

type Tried = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T | "busy">;
/** The lock on one owner's daily budgets, shared by all their keys, so keys
 *  fired together are counted one after another, not on the same stale count. */
const ownerLockId = (memberId: SQL | string) => sql`hashtext('api-key-owner:' || ${memberId})`;

/** A transaction under the key's lock and its owner's, each waited for up to
 *  two seconds. */
const underKeyLock =
  (keyId: string): Tried =>
  async (fn) => {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`api-key:${keyId}`}))`);
        await tx.execute(sql`select pg_advisory_xact_lock(${ownerLockId(sql`(select ${apiKeys.memberId} from ${apiKeys} where ${apiKeys.id} = ${keyId})`)})`);
        return fn(tx);
      });
    } catch (err) {
      if ((err as { code?: string }).code === "55P03") return "busy";
      throw err;
    }
  };

const BUSY: Screening = { ok: false, status: 429, retryAfter: 1, error: "Another request with this key, or another of the same person's keys, is still being checked. Send one at a time." };

/**
 * 🛑 THE ONE COUNT OF PEOPLE A KEY READS. Every handler or MCP tool that
 * returns people (a list, a search, a report, an export: `peopleListed` in
 * lib/api-key-routes.ts) passes the people it is about to return, by member
 * id (`ticket:<id>`, `proposal:<id>` and the like for someone with none),
 * BEFORE it answers. Each counts once an hour toward `personReadsPerHour`,
 * and once a day toward the owner's `personReadsPerDay` across all their
 * keys, together with every record opened by id. A request without a key
 * passes. Over either cap, none of them are returned: refused (429), audited
 * and alerted like any trip; a dry run is told so and trips nothing.
 */
export async function countPeopleRead(actor: Actor, people: Iterable<string | null | undefined>): Promise<Screening> {
  const store = requestKey.getStore();
  const viaKey = actor?.viaKey ?? store;
  if (!viaKey) return { ok: true };
  if (store) store.peopleCounted = true;
  const list = [...new Set([...people].filter((p): p is string => typeof p === "string" && p !== ""))];
  if (list.length === 0) return { ok: true };
  const dry = actor ? (screenedFor.get(actor)?.dry ?? false) : false;
  const r = await underKeyLock(viaKey.id)((tx) => withinPersonCap(tx, viaKey.id, list, false, !dry));
  if (r === "busy") return BUSY;
  if (r.within) return { ok: true };
  if (!dry) await trip(await keyIdentity(viaKey.id), actor, r.limit, r.what);
  return { ok: false, status: 429, error: `${r.what}. Wait before trying again, or do this in Harbour yourself.` };
}

/**
 * A scheduled campaign whose words or audience changed after it was scheduled,
 * or whose audience grew well past the number confirmed then, or that could
 * not be sent (services/campaigns-send.ts `runScheduledSend`): it was not sent.
 * The person who scheduled it always hears of it, with a link to the draft.
 * 🛑 A KEY'S OWNER HEARS ONLY OF THEIR OWN KEY: the owner of the key that
 * scheduled it, or of any key that wrote to it after it was scheduled, never
 * of a key that only wrote to it before. It leaves an audit row.
 */
export async function scheduledSendRefused(
  c: { id: string; subject: string; scheduledBy: string | null; scheduledByKey: string | null; scheduledOn: Date | null },
  why = "its words or audience changed after it was scheduled",
): Promise<void> {
  const keyIds = new Set<string>(c.scheduledByKey ? [c.scheduledByKey] : []);
  if (c.scheduledOn) {
    const since = await db
      .selectDistinct({ keyId: apiKeyRequests.keyId })
      .from(apiKeyRequests)
      .where(and(eq(apiKeyRequests.record, c.id), eq(apiKeyRequests.write, true), gte(apiKeyRequests.at, c.scheduledOn)));
    for (const r of since) keyIds.add(r.keyId);
  }
  const keys = (await Promise.all([...keyIds].map(keyIdentity))).filter((k) => k.memberId);
  const what = `Did not send the scheduled email “${c.subject}”: ${why}. It is a draft again.`;
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor: null, action: "campaign.scheduled_send_refused", subjectLabel: c.subject, detail: { campaignId: c.id, key: keys.map((k) => k.name).join(", ") || null } });
  const draft: Cta = { next: "Open the draft to check it and schedule it again.", button: "Open the draft", url: `${baseUrl()}/admin/emails/${c.id}` };
  if (c.scheduledBy) {
    const [owner] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, c.scheduledBy)).limit(1);
    // The scheduler's own key, when one is involved, is named to them.
    const own = keys.find((k) => k.memberId === c.scheduledBy);
    await alert(own ?? { id: `campaign:${c.id}`, name: "No key", memberId: c.scheduledBy, ownerName: owner ? nameOf(owner) : "" }, `scheduled:${c.id}`, what, true, draft);
  }
  const told = new Set(c.scheduledBy ? [c.scheduledBy] : []);
  for (const key of keys) {
    if (told.has(key.memberId)) continue;
    told.add(key.memberId);
    await alert(key, `scheduled:${c.id}`, what, true);
  }
}

/** Whether the request came with a key. */
export const viaApiKey = (actor: Actor): boolean => Boolean(actor?.viaKey ?? requestKey.getStore());

type Decision = { kind: "ok"; wouldRefuse?: string } | { kind: "busy" } | { kind: "limit"; limit: string; what: string };

/** The requests a key sent in the last minute (`allowed` rows are the held
 *  requests an owner allowed before holds ended, never the key's own). */
const sentLastMinute = (keyId: string) => and(eq(apiKeyRequests.keyId, keyId), gt(apiKeyRequests.at, ago(60)), eq(apiKeyRequests.allowed, false));

/** The refusal for a key over its per-minute limit, or null: read before any
 *  costly work a request does ahead of its screening (a route's check, or a
 *  tool reading its arguments: services/mcp-shared.ts `screened`). */
export async function overMinuteLimit(key: KeyIdentity, actor: Actor): Promise<Extract<Screening, { ok: false }> | null> {
  const L = API_KEY_LIMITS;
  const [{ n: lastMinute }] = (await db.select({ n: count() }).from(apiKeyRequests).where(sentLastMinute(key.id))) as [{ n: number }];
  if (lastMinute < L.requestsPerMinute) return null;
  const what = `More than ${L.requestsPerMinute} requests in a minute`;
  await trip(key, actor, "requests", what);
  return { ok: false, status: 429, error: `${what}. Wait before trying again, or do this in Harbour yourself.` };
}

/**
 * Screen one request made with a key. 🛑 ONE TRANSACTION UNDER A PER-KEY LOCK:
 * the counts and the row recording this request are read and written while no
 * other request with the same key can, so a burst sent in parallel is counted
 * one by one and cannot all pass on the same stale count. The lock is TRIED,
 * never waited for: a request that finds it held is refused at once (429)
 * rather than holding a pool connection while it queues, and `lock_timeout`
 * bounds any row lock the transaction meets. The middleware's in-flight cap
 * (`claimInFlight`) stops a burst before it reaches here at all.
 *
 * Order: refused paths, Harbour's alone (a 403 in one line naming where in
 * Harbour, logged and counted toward the per-minute limit), the route's own
 * check, then the per-minute limit, the write limits and the read cap.
 * `body` is the parsed body; `bodyText` what the request log binds to.
 *
 * 🛑 `dry`: a tool call's dry run (services/mcp-shared.ts `dryRun`), screened
 * under its own path. It is logged and counted toward the per-minute limit as
 * a request that writes nothing. It meets the write limits, and one that
 * would refuse it is answered as `wouldRefuse`, never tripped. It never
 * loosens a limit: only the per-minute one counts it.
 */
export async function screenKeyRequest(
  key: KeyIdentity,
  actor: Actor,
  method: string,
  path: string,
  body: KeyBody,
  bodyText: string,
  _flight?: unknown,
  dry = false,
): Promise<Screening> {
  void bodyText;
  const c = classifyKeyRequest(method, path, body);
  if (c.refused) return { ok: false, status: 403, error: await refuseKeyRequest(key, actor, method, path) };
  const L = API_KEY_LIMITS;
  if (actor) screenedFor.set(actor, { method, path, route: c.route, dry });
  // 🛑 HARBOUR'S ALONE: never runs for a key. The refusal is a request too:
  // over the per-minute limit it is refused as any request would be, and it
  // is logged and counted. A dry run is answered as the call would be.
  if (c.alone) {
    const over = await overMinuteLimit(key, actor);
    if (over) return over;
    await db.insert(apiKeyRequests).values({ keyId: key.id, method, path, write: false, sensitive: false, record: null });
    return dry ? { ok: true, wouldRefuse: aloneLine(c.alone) } : { ok: false, status: 403, error: aloneLine(c.alone), alone: true };
  }
  // A change the key could never make is refused in its route's own words.
  const check = PRE_CHECKS[c.route];
  if (check && actor) {
    // 🛑 A REFUSAL HERE IS A REQUEST TOO: over the per-minute limit, it is
    // refused as any request would be, before the check runs.
    const over = await overMinuteLimit(key, actor);
    if (over) return over;
    try {
      await check(actor, paramOf(c.route, path, "id") ?? "", body);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      await db.insert(apiKeyRequests).values({ keyId: key.id, method, path, write: false, sensitive: false, record: null });
      // A check's own Harbour's-alone refusal (services/agent-soon-email.ts):
      // answered as a rule's is, above.
      if (e instanceof HarboursAlone) return dry ? { ok: true, wouldRefuse: e.message, alone: true } : { ok: false, status: 403, error: e.message, alone: true };
      return { ok: false, status: errorStatus(e.code), error: e.message };
    }
  }

  // 🛑 EACH CREATE IS ITS OWN RECORD (lib/api-key-limits.ts `create`): the
  // collection plus this request, which `noteKeyCreated` points at what it
  // made. A create that failed stays one record, and matches no later one.
  const record = c.create && c.record ? `${c.record}#${randomUUID()}` : c.record;
  const decision = await db.transaction(async (tx): Promise<Decision> => {
    await tx.execute(sql`set local lock_timeout = '2s'`);
    const [lock] = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${`api-key:${key.id}`})) as ok`)) as unknown as [{ ok: boolean }];
    if (!lock?.ok) return { kind: "busy" };
    // The owner's daily budgets are read below for a write or a person's
    // record: under the owner's lock, tried, so another of their keys cannot
    // pass on the same count at the same moment.
    if ((c.write && !dry) || c.personRead) {
      const [owner] = (await tx.execute(sql`select pg_try_advisory_xact_lock(${ownerLockId(key.memberId)}) as ok`)) as unknown as [{ ok: boolean }];
      if (!owner?.ok) return { kind: "busy" };
    }
    const since = (seconds: number) => and(eq(apiKeyRequests.keyId, key.id), gt(apiKeyRequests.at, ago(seconds)));
    const [{ n: lastMinute }] = (await tx.select({ n: count() }).from(apiKeyRequests).where(sentLastMinute(key.id))) as [{ n: number }];
    if (lastMinute >= L.requestsPerMinute) return { kind: "limit", limit: "requests", what: `More than ${L.requestsPerMinute} requests in a minute` };

    let wouldRefuse: string | undefined;
    // The records this write touches: each id its path names, and each id in
    // its body's lists, so nine at a time is still nine records. A dry run is
    // checked for them, and records none.
    const items = c.write ? c.items : [];
    const writeLimit = async (): Promise<{ limit: string; what: string } | null> => {
      const prior = await tx
        .select({ sensitive: apiKeyRequests.sensitive, record: apiKeyRequests.record, items: apiKeyRequests.items, allowed: apiKeyRequests.allowed })
        .from(apiKeyRequests)
        .where(and(since(3600), eq(apiKeyRequests.write, true)));
      if (c.sensitive && prior.filter((r) => r.sensitive).length >= L.sensitiveWritesPerHour) {
        return { limit: "sensitive", what: `More than ${L.sensitiveWritesPerHour} changes to sign-in email addresses in an hour` };
      }
      // Requests an owner's Allow ran before holds ended (`allowed`) count toward none.
      const unallowed = prior.filter((r) => !r.allowed);
      if (unallowed.length >= L.writesPerHour) return { limit: "writes", what: `More than ${L.writesPerHour} changes in an hour` };
      const seen = new Set(unallowed.flatMap((r) => [r.record, ...(r.items ?? [])]).filter((r): r is string => Boolean(r)));
      const mine = [record, ...items].filter((r): r is string => Boolean(r));
      if (mine.some((r) => !seen.has(r)) && new Set([...seen, ...mine]).size > L.distinctRecordsPerHour) {
        return { limit: "bulk", what: `Changes to more than ${L.distinctRecordsPerHour} records in an hour` };
      }
      // The owner's daily budget, across all their keys: records written to,
      // and sign-in email changes.
      const day = await tx
        .select({ record: apiKeyRequests.record, items: apiKeyRequests.items, sensitive: apiKeyRequests.sensitive, allowed: apiKeyRequests.allowed })
        .from(apiKeyRequests)
        .innerJoin(apiKeys, eq(apiKeys.id, apiKeyRequests.keyId))
        .where(and(eq(apiKeys.memberId, key.memberId), eq(apiKeyRequests.write, true), gt(apiKeyRequests.at, ago(86_400))));
      const seenToday = new Set(day.filter((r) => !r.allowed).flatMap((r) => [r.record, ...(r.items ?? [])]).filter((r): r is string => Boolean(r)));
      if (mine.some((r) => !seenToday.has(r)) && new Set([...seenToday, ...mine]).size > L.distinctRecordsPerDay) {
        return { limit: "bulk-day", what: `Changes to more than ${L.distinctRecordsPerDay} records in a day, across all the owner's keys` };
      }
      if (c.sensitive && day.filter((r) => r.sensitive).length >= L.sensitiveWritesPerDay) {
        return { limit: "sensitive-day", what: `More than ${L.sensitiveWritesPerDay} changes to sign-in email addresses in a day, across all the owner's keys` };
      }
      return null;
    };
    if (c.write) {
      const over = await writeLimit();
      if (over && !dry) return { kind: "limit", ...over };
      wouldRefuse = over?.what;
    }

    // One person's record, named by the path: counted with every person a
    // list or file returned (`countPeopleRead`). A dry run says the cap would
    // refuse it, and records and trips nothing.
    if (c.personRead && dry) {
      const r = await withinPersonCap(tx, key.id, [c.personRead], false, false);
      if (!r.within) wouldRefuse ??= r.what;
    } else if (c.personRead) {
      const r = await withinPersonCap(tx, key.id, [c.personRead]);
      if (!r.within) return { kind: "limit", limit: r.limit, what: r.what };
    }

    const writes = c.write && !dry;
    await tx.insert(apiKeyRequests).values({ keyId: key.id, method, path, write: writes, sensitive: writes && c.sensitive, record: writes ? record : null, items: writes && items.length ? items : null });
    return { kind: "ok", wouldRefuse };
  });

  // The limits read the last day; a week of requests is kept to read back
  // what a key did, and a day of people read for the daily budget.
  if (Math.random() < 0.01) {
    await db.delete(apiKeyRequests).where(lt(apiKeyRequests.at, ago(L.requestLogDays * 86_400)));
    await db.delete(apiKeyPersonReads).where(lt(apiKeyPersonReads.at, ago(86_400)));
  }

  switch (decision.kind) {
    case "ok":
      return decision.wouldRefuse ? { ok: true, wouldRefuse: decision.wouldRefuse } : { ok: true };
    case "busy":
      return BUSY;
    case "limit":
      await trip(key, actor, decision.limit, decision.what);
      return { ok: false, status: 429, error: `${decision.what}. Wait before trying again, or do this in Harbour yourself.` };
  }
}
