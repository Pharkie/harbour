import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { classifyKeyRequest } from "../../src/lib/api-key-limits.js";
import { countsOnlyReport, isWholeEntry, KEY_ROUTES, KEY_WRITES, keyRuleFor } from "../../src/lib/api-key-routes.js";
import { MCP_PATH, MCP_TOOL_PREFIX, MCP_TOOL_ROUTES } from "../../src/lib/mcp-tools.js";
import { REPORT_KEYS, REPORTS } from "../../src/lib/reports.js";

// 🛑 THE GATE ON WHAT AN API KEY CAN REACH (lib/api-key-routes.ts): the MCP
// endpoint, and through it the agent tools, and nothing else ,
// "tools only"). Every route under src/pages/api but /api/mcp is refused to
// every key, reads included, so a new route reaches no key at all.

const API = join(import.meta.dirname, "../../src/pages/api");
function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? routeFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const ID = "00000000-0000-4000-8000-000000000000";
const routes = routeFiles(API).flatMap((abs) => {
  const pattern = `/api/${relative(API, abs).replace(/\.ts$/, "").replace(/(^|\/)index$/, "")}`;
  const path = pattern.replace(/\[\w+\]/g, ID).toLowerCase();
  const methods = [...readFileSync(abs, "utf8").matchAll(/export (?:const|async function) (GET|POST|PUT|PATCH|DELETE|ALL)\b/g)].map((m) => m[1]!);
  return methods.map((method) => ({ method, pattern, path }));
});

const alone = (method: string, path: string, body: Record<string, unknown> = {}) => {
  const c = classifyKeyRequest(method, path, body);
  return c.refused ? "refused" : (c.alone?.what ?? null);
};

describe("🛑 tools only: a key reaches the MCP endpoint and nothing else", () => {
  it("refuses every route under src/pages/api, on every method, but the MCP endpoint's POST", () => {
    expect(routes.length).toBeGreaterThan(300);
    const open = routes.filter((r) => !classifyKeyRequest(r.method, r.path, {}).refused).map((r) => `${r.method} ${r.pattern}`);
    expect(open.sort()).toEqual(["GET /api/mcp", "POST /api/mcp"].filter((r) => routes.some((x) => `${x.method} ${x.pattern}` === r)));
  });

  it("opens one REST write, the MCP endpoint", () => {
    expect(KEY_WRITES).toEqual({ [`POST ${MCP_PATH}`]: expect.any(String) });
  });

  it("names no route but /api/** and the MCP endpoint and its tools", () => {
    const keys = Object.keys(KEY_ROUTES).filter((k) => k !== "/api/**" && k !== MCP_PATH && !k.startsWith(MCP_TOOL_PREFIX));
    expect(keys).toEqual([]);
    expect(KEY_ROUTES["/api/**"]).toBe("cookie");
  });

  it("gives every tool a route in the table, and the table no tool that does not exist", () => {
    const tools = Object.values(MCP_TOOL_ROUTES).map((t) => t.route);
    const table = Object.keys(KEY_ROUTES).filter((k) => k.startsWith(MCP_TOOL_PREFIX));
    expect(table.sort()).toEqual([...tools].sort());
  });

  it("keeps a per-method rule only for a tool's own method", () => {
    for (const [key, entry] of Object.entries(KEY_ROUTES)) {
      if (isWholeEntry(entry)) continue;
      const tool = Object.values(MCP_TOOL_ROUTES).find((t) => t.route === key);
      expect(tool, key).toBeDefined();
      expect(Object.keys(entry), key).toEqual([tool!.method]);
    }
  });

  it.each([
    ["GET", "/api/members"],
    ["GET", `/api/members/${ID}`],
    ["PATCH", `/api/members/${ID}`],
    ["GET", "/api/events"],
    ["POST", `/api/events/${ID}/attendees/export`],
    ["GET", "/api/accreditation/queue"],
    ["GET", "/api/reports/members-by-tier"],
    ["GET", "/api/people/lookup"],
    ["GET", "/api/audit"],
    ["POST", "/api/members/merge"],
    ["GET", "/api/no-such-route"],
  ])("refuses %s %s through a key", (method, path) => {
    expect(alone(method, path)).toBe("refused");
  });

  it("asks a HEAD as a GET, and still refuses it", () => {
    expect(keyRuleFor("HEAD", "/api/events")).toMatchObject({ rule: "cookie" });
  });
});

describe("what Harbour keeps to itself, and what the tools count", () => {
  it("keeps a sign-in email change to itself, and runs an export, a report naming people and publishing", () => {
    expect(alone("POST", `/api/mcp/tools/update_contact_details/${ID}`, { email: "jane@example.org" })).toBe("change a person's sign-in email address");
    expect(alone("POST", `/api/mcp/tools/update_contact_details/${ID}`, { phone: "1" })).toBeNull();
    expect(alone("GET", "/api/mcp/tools/export_people_csv")).toBeNull();
    expect(alone("GET", "/api/mcp/tools/run_report", { report: "renewals-due" })).toBeNull();
    expect(alone("POST", `/api/mcp/tools/publish_event/${ID}`)).toBeNull();
    expect(alone("POST", `/api/mcp/tools/publish_page/${ID}`)).toBeNull();
  });

  it("runs the changes to what is live, and keeps the wording of Harbour's own emails to itself", () => {
    expect(alone("POST", `/api/mcp/tools/change_live_page/${ID}`, { lead: "x" })).toBeNull();
    expect(alone("POST", "/api/mcp/tools/rename_journal_author", { name: "a", new_name: "b" })).toBeNull();
    expect(alone("POST", "/api/mcp/tools/set_submissions_close", { volume: 37, number: 2 })).toBeNull();
    expect(alone("POST", `/api/mcp/tools/change_membership_tier/${ID}`, { tier: "UK member" })).toBeNull();
    for (const path of ["/api/mcp/tools/reorder_menu", `/api/mcp/tools/move_menu_item/${ID}`, "/api/mcp/tools/add_menu_item", `/api/mcp/tools/remove_menu_item/${ID}`]) expect(alone("POST", path, {}), path).toBeNull();
    expect(alone("POST", "/api/mcp/tools/change_system_email", { email_key: "membership-renewal-due" })).toBe("change the wording of the emails Harbour sends by itself");
    for (const path of ["/api/mcp/tools/find_pages", `/api/mcp/tools/get_page/${ID}`, "/api/mcp/tools/system_emails", "/api/mcp/tools/get_menu"]) expect(alone("GET", path), path).toBeNull();
    // A tier change answers with the person's name: it counts as opening them.
    expect(classifyKeyRequest("POST", `/api/mcp/tools/change_membership_tier/${ID}`, {})).toMatchObject({ personRead: ID, write: true, record: ID });
    // The system email's key is not a sign-in email: not sensitive.
    expect(classifyKeyRequest("POST", "/api/mcp/tools/change_system_email", { email_key: "x", body: "y" })).toMatchObject({ sensitive: false });
  });

  it("marks only the reports that name nobody as counts only", () => {
    // 🛑 A new report counts its people until it is marked countsOnly and added here.
    const unheld = REPORT_KEYS.filter((k) => countsOnlyReport(k)).sort();
    expect(unheld).toEqual(
      ["conference-tickets", "donations-by-place", "email-campaigns", "equality-monitoring", "events", "gift-aid", "members-by-country", "membership-breakdown", "membership-over-time", "sales"].sort(),
    );
    for (const k of unheld) expect(REPORTS[k].needs.some((cap) => cap.startsWith("person.") || cap.startsWith("people."))).toBe(false);
    expect(countsOnlyReport("no-such-report")).toBe(false);
  });

  it("names the person a tool opens, and marks each tool that lists people", () => {
    const c = (method: string, path: string) => classifyKeyRequest(method, path, {});
    expect(c("GET", `/api/mcp/tools/get_person/${ID}`)).toMatchObject({ personRead: ID });
    expect(c("POST", `/api/mcp/tools/set_directory_listing/${ID}`)).toMatchObject({ personRead: ID });
    for (const tool of ["search_people", "event_attendees", "export_attendees_csv", "ukcp_renewals_waiting", "event_proposals", "export_event_proposals", "export_event_catering"]) {
      expect(c("GET", `/api/mcp/tools/${tool}`), tool).toMatchObject({ peopleListed: true });
    }
    expect(c("GET", "/api/mcp/tools/list_events")).toMatchObject({ peopleListed: false, personRead: null });
  });
});
