// API keys for AI agents: the detection layer's thresholds and the rules that
// sort a request, in one place (services/api-key-guard.ts applies them).
// Client-safe: pure data and functions, no DB.

import type { KeyHold } from "./api-key-rules.js";
import { keyRuleFor } from "./api-key-routes.js";
import { MCP_TOOL_PREFIX } from "./mcp-tools.js";
//
// The numbers are sized for a member of staff directing an agent through one
// task: "change Jane Norman's email", "export next month's attendees". A task
// like that makes a handful of writes. A loop gone wrong, or an agent steered
// by text it read, makes hundreds, and these stop it well before then.

/** The prefix every key starts with, so a leaked one is recognisable. */
export const API_KEY_PREFIX = "hbk_";

export const API_KEY_LIMITS = {
  /** Any request the key sends, per key per minute. One a second is far
   *  beyond a person reading what their agent does, and well short of a
   *  scrape. */
  requestsPerMinute: 60,
  /** Writes per key per hour. */
  writesPerHour: 60,
  /** Distinct records a key may write to per hour: the bulk limit. A real
   *  task touches a few; past this it is a mass change made one at a time. */
  distinctRecordsPerHour: 20,
  /** Distinct people a key's responses return per hour: the read cap. Every
   *  route that returns people is marked so in lib/api-key-routes.ts, one
   *  person's record and lists alike (an event's attendees, a search, an
   *  evidence file), and each person counts once an hour however they were
   *  reached. A task such as "check who on this event's list has renewed"
   *  reaches a few dozen; the register is several hundred, so pulling it
   *  record by record or list by list trips this within the first hour and
   *  its owner hears of it. One list longer than the hour has left is refused. */
  personReadsPerHour: 100,
  /** Distinct people all of one owner's keys may return in a day: the daily
   *  budget, so a patient key that stays under the hourly cap still stops.
   *  Three busy hours of it: a conference's attendees, the accreditation
   *  queue and the day's lookups fit; the register (some 2,300 people) does
   *  not, so reading it slowly trips on the first day. */
  personReadsPerDay: 300,
  /** Requests one key may have in flight at once. Past this the request is
   *  refused before it takes a database connection, so one key's parallel
   *  burst cannot occupy the pool other people's requests need. */
  inFlightPerKey: 2,
  /** Changes to a person's sign-in email per key per hour. Low, because one
   *  wrong email address locks a member out. */
  sensitiveWritesPerHour: 5,
  /** Sign-in email changes across all one owner's keys in a day. A
   *  day's corrections in the office are a handful; this is four hours at
   *  the hourly limit. */
  sensitiveWritesPerDay: 20,
  /** Distinct records all one owner's keys may write to in a day: the bulk
   *  limit's daily half, three hours of it. */
  distinctRecordsPerDay: 60,
  /** Keys one person may hold at once, revoked and expired ones aside. The
   *  daily budgets are the owner's, shared by all their keys. */
  liveKeysPerOwner: 3,
  /** At most one alert email (and one audit row) per key, per kind, in this
   *  many seconds. */
  alertEverySeconds: 3600,
  /** How long the request log behind the limits is kept. */
  requestLogDays: 7,
} as const;

/** The expiry choices when a key is made, in days. Every key expires: the
 *  longest is a year, and rolling a key renews it. */
export const API_KEY_EXPIRY_CHOICES = [
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
] as const;
export const API_KEY_LONGEST_DAYS = 365;

/** The path as Astro routes on it: decoded, single slashes, no trailing one,
 *  lower case, so an encoded or doubled path cannot slip past the rules
 *  below. Null for a malformed escape. */
export function normaliseKeyPath(pathname: string): string | null {
  try {
    return decodeURI(pathname).replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1").toLowerCase();
  } catch {
    return null;
  }
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
export const isWriteMethod = (method: string): boolean => !SAFE.has(method.toUpperCase());

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A write sending one of these fields to an existing record is sensitive: a
 *  person's sign-in email (lib/api-key-routes.ts `KEY_WRITES`, the agent
 *  tools). A create's is not (`classifyKeyRequest`). */
const SENSITIVE_FIELDS = new Set(["email"]);

/** The routes whose POST makes a new record. Each create is its own record
 *  for the bulk limits (`create`), so twenty drafts are twenty records, and a
 *  create that failed is one more, never a record every later create matches. */
const CREATE_ROUTES: ReadonlySet<string> = new Set(["/api/mcp/tools/create_event_draft", "/api/mcp/tools/create_page_draft", "/api/mcp/tools/create_venue", "/api/mcp/tools/create_campaign_draft", "/api/mcp/tools/organise_files/[id]", "/api/mcp/tools/save_template", "/api/mcp/tools/create_person", "/api/mcp/tools/save_view/[id]", "/api/mcp/tools/change_article/[id]"]);


/** The body as the rules read it: its top-level fields and its top-level
 *  lists. */
export type KeyBody = Record<string, unknown>;

export function bodyShape(body: KeyBody): { fields: string[]; longestList: number; scalarItems: number; items: string[] } {
  const entries = Object.entries(body);
  const lists = entries.map(([, v]) => (Array.isArray(v) ? v : []));
  // 🛑 EVERY LIST, NOT THE LONGEST: a list of junk beside the real ids would
  // otherwise be the one counted, and the ids would never be.
  const scalars = lists.flatMap((l) => l.filter((v) => typeof v === "string" || typeof v === "number").map(String));
  return {
    fields: entries.map(([k]) => k).filter(Boolean),
    longestList: Math.max(0, ...lists.map((l) => l.length)),
    scalarItems: scalars.length,
    // Each id any list names, as the bulk limit counts records.
    items: [...new Set(scalars)].slice(0, 100),
  };
}

export type KeyRequestClass =
  | { refused: true }
  | {
      refused: false;
      /** The route's table key, as Harbour names it. */
      route: string;
      write: boolean;
      /** Harbour keeps it to itself (lib/api-key-rules.ts `aloneOf`): the
       *  rule, whose line the key reads, or null when it runs. */
      alone: KeyHold | null;
      sensitive: boolean;
      /** The record a write touches, when the path names one. */
      record: string | null;
      /** A create (`CREATE_ROUTES`): its record is made unique per request
       *  when it is logged (services/api-key-guard.ts). */
      create: boolean;
      /** Each id in a write's body lists, and every id in its path after the
       *  first: each counts as a record toward the bulk limit, so a mass
       *  change in small batches is seen. */
      items: string[];
      /** The person a read opens, by the path's `[param]` the route table
       *  names (lib/api-key-routes.ts `person`), for the hourly read cap. */
      personRead: string | null;
      /** The handler counts the people it returns (`peopleListed`). */
      peopleListed: boolean;
    };

/** The value of the path's `[name]` segment against the route's table key. */
export function paramOf(route: string, path: string, name: string): string | null {
  const i = route.split("/").indexOf(`[${name}]`);
  return i < 0 ? null : (path.split("/")[i] ?? null);
}

/** The rule that applies to this body: the rule's own, or its `or`. */
function aloneBy(rule: KeyHold, body: KeyBody): KeyHold | null {
  if (!rule.when || rule.when(body)) return rule;
  return rule.or ? aloneBy(rule.or, body) : null;
}

/** How the detection layer treats this request: refused (not in the table, or
 *  cookie-only), or ordinary, Harbour's alone or sensitive (lib/api-key-routes.ts). */
export function classifyKeyRequest(method: string, path: string, body: KeyBody): KeyRequestClass {
  const found = keyRuleFor(method, path);
  if (!found || found.rule === "cookie") return { refused: true };
  const { key: route, perMethod } = found;
  const write = isWriteMethod(method);
  // A people mark counts on the method it is under; as the whole entry, a
  // person by [param] counts on every method (a write answers with their
  // record too), a list on reads. Otherwise the route is as its own rule says.
  const mark = typeof found.rule === "object" && "people" in found.rule ? found.rule.people : null;
  const people = mark && (perMethod || !write || mark !== "response") ? mark : null;
  const rule = typeof found.rule === "object" && "people" in found.rule ? (found.rule.rule ?? "ordinary") : found.rule;
  const shape = bodyShape(body);
  const alone = typeof rule === "object" ? aloneBy(rule, body) : null;
  // Every id the path names is a record: a proposal under an event is not the event.
  const pathIds = [...new Set((path.match(UUID) ?? []).map((u) => u.toLowerCase()))];
  // A create names no id: its collection, or its MCP tool's whole route, which
  // `noteKeyCreated` then points at the record it made.
  const record = write ? (pathIds[0] ?? (path.startsWith(MCP_TOOL_PREFIX) ? path : path.split("/").slice(0, 4).join("/"))) : null;
  const personRead = people && people !== "response" ? (paramOf(route, path, people) ?? "none") : null;
  const items = write ? [...new Set([...pathIds.slice(1), ...shape.items])].slice(0, 100) : [];
  const create = write && method.toUpperCase() === "POST" && pathIds.length === 0 && CREATE_ROUTES.has(route);
  // 🛑 A NEW RECORD'S EMAIL CHANGES NOBODY'S SIGN-IN: a person added with an
  // address (`create_person`), made or refused, spends none of the sign-in
  // email allowance. The people it adds count toward the key's hourly cap.
  const sensitive = write && !create && shape.fields.some((f) => SENSITIVE_FIELDS.has(f.toLowerCase()));
  return { refused: false, route, write, alone, sensitive, record, create, items, personRead, peopleListed: people === "response" };
}

/** A path a key can never use with this method: cookie-only, or no route. */
export const keyMayNotUse = (method: string, path: string): boolean => classifyKeyRequest(method, path, {}).refused;
