// The words an API key's route table is written in (lib/api-key-routes.ts),
// shared by each area's tool table (lib/mcp-tools/<area>.ts). Client-safe:
// pure data. A leaf: it imports neither table, so the areas can build their
// rows from it while the tables import the areas.

import { isReportKey, REPORTS } from "./reports.js";
import type { ModuleName } from "./modules.js";

/** How a tool call counts as a request: a read is a GET, a change a POST. A
 *  write's `[id]` is filled from the argument `id` names, or the first given
 *  of several (lib/mcp-tools.ts). */
/** `module`: the optional module the tool belongs to (lib/modules.ts), when
 *  its area does not say; not listed while that module is off. */
export type McpToolRoute = { method: "GET" | "POST"; route: string; id?: string | readonly string[]; module?: ModuleName };

/** The four risks an agent adds that the screen does not (docs/agents-parity.md,
 *  "The model"): 1 steering (it acts on text anyone may have written), 2 speed
 *  and volume, 3 no screen (the wrong record, nobody looking), 4 standing
 *  access. Every hold on an MCP tool names the one it answers
 *  (tests/unit/agent-parity.test.ts). */
export type AgentRisk = 1 | 2 | 3 | 4;

/** 🛑 HARBOUR'S ALONE (docs/agents.md §6): what no undo reaches, refused to
 *  every key in one line naming where in Harbour it is done. Every other call
 *  runs at once and is recorded for its owner (services/agent-record.ts).
 *  `what` completes "an agent can't …"; `where` says where in Harbour, signed
 *  in. `when`: only for a call whose arguments make it so; `or`: a second
 *  rule asked when this one's `when` is false. */
export type KeyHold = { hold: "alone"; what: string; where: string; risk: AgentRisk; when?: (body: Record<string, unknown>) => boolean; or?: KeyHold };
/** Returns people. `people` is the path's `[param]` naming the one person, or
 *  "response" when the handler counts the people it returns. `rule` is how
 *  the route is otherwise treated (ordinary unless named). A person by
 *  `[param]` as the whole entry counts on every method; "response" as the
 *  whole entry counts on reads only, and a write that answers with people is
 *  marked under its own method. */
export type KeyPeopleRead = { people: string; rule?: "ordinary" | KeyHold };
export type KeyRouteRule = "ordinary" | "cookie" | KeyHold | KeyPeopleRead;
export type KeyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type KeyRouteEntry = KeyRouteRule | Partial<Record<KeyMethod, KeyRouteRule>>;

export const aloneOf = (what: string, risk: AgentRisk, where: string): KeyHold => ({ hold: "alone", what, risk, where });

/** The line an agent reads when Harbour keeps a call to itself. */
export const aloneLine = (rule: Pick<KeyHold, "what" | "where">): string => `Harbour keeps this to itself: an agent can't ${rule.what}. Do it in Harbour, signed in: ${rule.where}.`;
export const person = (param: string, rule?: KeyPeopleRead["rule"]): KeyPeopleRead => (rule ? { people: param, rule } : { people: param });
export const peopleListed: KeyPeopleRead = { people: "response" };

/** A report marked `countsOnly` (lib/reports.ts): it names nobody. */
export const countsOnlyReport = (key: unknown): boolean => typeof key === "string" && isReportKey(key) && REPORTS[key].countsOnly === true;
