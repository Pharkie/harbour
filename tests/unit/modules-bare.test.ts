import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

// A site config that names neither the modules nor a newsletter: the public
// default at its barest (docs/open-source-split.md, phase 4c).
vi.mock("../../src/site/config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/site/config.js")>();
  const { modules: _modules, newsletter: _newsletter, ...rest } = real.siteConfig;
  return { siteConfig: rest };
});

describe("no modules and no newsletter configured", () => {
  it("leaves /newsletter to the installation's own page", async () => {
    const { moduleOffPath, NEWSLETTER } = await import("../../src/lib/modules.js");
    const { pathIsOffline } = await import("../../src/lib/site-sections.js");
    expect(NEWSLETTER).toEqual({ name: "Newsletter", path: "/newsletter" });
    expect(moduleOffPath("/newsletter")).toBe(false);
    expect(pathIsOffline("/newsletter", [])).toBe(false);
    expect(moduleOffPath("/api/reports/postal-list")).toBe(true);
  });

  // Hidden, not unoffered: a member's Journal opt-out still suppresses and a
  // Journal email still carries its unsubscribe link (services/email-prefs.ts).
  it("hides the Journal email category but keeps it a member's choice", async () => {
    const { CAMPAIGN_CATEGORIES, isMemberSelectable, MEMBER_EMAIL_CATEGORIES } = await import("../../src/lib/email-prefs.js");
    expect(MEMBER_EMAIL_CATEGORIES.map((c) => c.key)).not.toContain("journal");
    expect(CAMPAIGN_CATEGORIES.map((c) => c.key)).not.toContain("journal");
    expect(isMemberSelectable("journal")).toBe(true);
    const { subscribedToCategory } = await import("../../src/services/email-prefs.js");
    expect(subscribedToCategory("journal")).not.toEqual(subscribedToCategory("ad-hoc"));
  });

  it("drops the journal from list_payments' kinds and the server's hold line", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { registerAllTools } = await import("../../src/services/mcp.js");
    const server = new McpServer({ name: "harbour", version: "1.0.0" });
    registerAllTools(server, { actor: { id: "x", role: "superadmin", roles: ["superadmin"] }, key: { id: "k", name: "Claude", memberId: "x", ownerName: "X" } } as never);
    const tool = (server as unknown as { _registeredTools: Record<string, { description: string }> })._registeredTools.list_payments!;
    expect(tool.description).toContain("by kind (membership, donation, events)");
  });

  it("names no journal in the access matrix's report headings", async () => {
    const { accessMatrix } = await import("../../src/lib/access-matrix.js");
    for (const r of accessMatrix().reports.rows) expect(r.group, r.key).not.toMatch(/journal/i);
  });
});

// An off module's address answers 404 before an offline section's 503 could
// name it ("We have taken Journal offline").
describe("middleware order", () => {
  it("runs the module gate before the offline sections' gate", () => {
    const src = readFileSync(new URL("../../src/middleware.ts", import.meta.url), "utf8");
    const moduleGate = src.indexOf("if (moduleOffPath(path))");
    const sectionGate = src.indexOf("pathIsOffline(matchPath, off)");
    expect(moduleGate).toBeGreaterThan(0);
    expect(sectionGate).toBeGreaterThan(moduleGate);
  });
});
