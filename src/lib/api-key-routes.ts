// 🛑 WHAT AN API KEY MAY REACH: THE AGENT TOOLS, AND NOTHING ELSE. Client-safe:
// pure data.
//
// 🛑 TOOLS ONLY. A key connects through the MCP endpoint
// (/api/mcp) and uses the agent tools (lib/mcp-tools.ts, services/mcp.ts),
// which mark the text people typed as untrusted. Every other route under /api,
// reads included, is refused to every key, whatever its permissions: Harbour's
// own screens are a person's, signed in. A refused request is answered with
// where in Harbour to do it, and recorded by route (services/api-key-guard.ts
// `refuseKeyRequest`).
//
// The table says how the detection layer treats each tool's route
// (services/api-key-guard.ts):
//
//   "ordinary"   ordinary staff work, under the velocity and bulk limits
//   held(...)    held until the key's owner confirms it on their account page:
//                a report naming people, an export from People, publishing,
//                a sign-in email change. `what` is Harbour's own words for it,
//                shown to the owner and in the owner's alert.
//   people(...)  ordinary, and returns people: each counts toward the key's
//                hourly cap on distinct people (lib/api-key-limits.ts
//                `personReadsPerHour`). `person("id")` names the one person by
//                the path's [param], counted before the tool runs;
//                `peopleListed` is a list whose tool counts the people it
//                returns (services/mcp-shared.ts `countPeople`) before it answers,
//                and an answer that did not is refused.
//   "cookie"     never through a key: everything else under /api.
//
// tests/unit/api-key-routes.test.ts walks src/pages/api and fails on any route
// but /api/mcp a key reaches; tests/unit/mcp-tools.test.ts fails on a tool with
// no entry here. Each tool's row is written in its area's file
// (lib/mcp-tools/<area>.ts) in the words of lib/api-key-rules.ts.
//
// Keys use Astro's file names: `[param]` is one segment, and a trailing `/**`
// covers everything under a prefix.

import { countsOnlyReport, type KeyHold, type KeyMethod as Method, type KeyPeopleRead, type KeyRouteEntry as Entry, type KeyRouteRule } from "./api-key-rules.js";
import { MCP_KEY_ROUTES, MCP_TOOL_PREFIX } from "./mcp-tools.js";

export { countsOnlyReport };
export type { KeyHold, KeyPeopleRead, KeyRouteRule };

/**
 * 🛑 THE ONE REST WRITE A KEY MAY MAKE: the MCP endpoint, whose messages are
 * each screened as their tool's route. tests/unit/api-key-routes.test.ts holds
 * it to this one line.
 */
export const KEY_WRITES: Record<string, string> = {
  "POST /api/mcp": "The agent tools: each call is screened as its own tool's route, below.",
};

export const KEY_ROUTES: Record<string, Entry> = {
  // ── Every route but the MCP endpoint ───────────────────────────────────────
  "/api/**": "cookie",

  // ── The MCP endpoint and its tools (lib/mcp-tools.ts) ──────────────────────
  // /api/mcp itself is screened message by message by its handler: each tool
  // call as its tool's route below, anything else as a GET of /api/mcp.
  "/api/mcp": "ordinary",
  // Each area's rows (lib/mcp-tools/<area>.ts): its tools, their holds in
  // Harbour's own words, and the people they count.
  ...MCP_KEY_ROUTES,
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Compiled = { key: string; entry: Entry; pattern: RegExp; rank: number[] };

/** Each key as a pattern, with Astro's precedence: per segment, a fixed word
 *  beats a `[param]`, which beats a `/**` prefix. */
const COMPILED: Compiled[] = Object.entries(KEY_ROUTES).map(([key, entry]) => {
  const prefix = key.endsWith("/**");
  const segs = (prefix ? key.slice(0, -3) : key).split("/").slice(1);
  const source = segs.map((s) => (/^\[\w+\]$/.test(s) ? "[^/]+" : escape(s.toLowerCase()))).join("/");
  const pattern = new RegExp(`^/${source}${prefix ? "(/.*)?" : ""}$`);
  const rank = [...segs.map((s) => (/^\[\w+\]$/.test(s) ? 1 : 2)), prefix ? 0 : 3];
  return { key, entry, pattern, rank };
});

const outranks = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) return x > y;
  }
  return false;
};

/** The table entry a normalised path routes to, as Astro would pick it. */
export function keyRouteFor(path: string): { key: string; entry: Entry } | null {
  let best: Compiled | null = null;
  for (const c of COMPILED) if (c.pattern.test(path) && (!best || outranks(c.rank, best.rank))) best = c;
  return best ? { key: best.key, entry: best.entry } : null;
}

/** A write a key may make: on `KEY_WRITES`, or one of the agent tools. */
export const keyMayWrite = (method: string, key: string): boolean => key.startsWith(MCP_TOOL_PREFIX) || Object.hasOwn(KEY_WRITES, `${method} ${key}`);

/**
 * How a key may use this method on this path, with the route's table key, or
 * null when the route is not in the table (refused). HEAD is asked as GET. A
 * write the key may not make (`keyMayWrite`) is "cookie".
 */
export function keyRuleFor(method: string, path: string): { key: string; rule: KeyRouteRule; perMethod: boolean } | null {
  const found = keyRouteFor(path);
  if (!found) return null;
  const m = (method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()) as Method;
  if (!["GET", "OPTIONS"].includes(m) && !keyMayWrite(m, found.key)) return { key: found.key, rule: "cookie", perMethod: false };
  const { entry } = found;
  const whole = isWholeEntry(entry);
  const rule = whole ? entry : entry[m];
  return rule ? { key: found.key, rule, perMethod: !whole } : null;
}

/** An entry that is one rule for every method, not a rule per method. */
export const isWholeEntry = (entry: Entry): entry is KeyRouteRule => typeof entry === "string" || "hold" in entry || "people" in entry;
