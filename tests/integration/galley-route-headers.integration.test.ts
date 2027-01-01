import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set BEFORE services are imported: storage.ts reads STORAGE_DIR once, at module load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-galley-headers-"));

const hasDb = await testDbAvailable();

/**
 * An HTML galley is read in the browser, on Harbour's own origin, so the
 * response itself must forbid script: the sanitiser is not the only thing in
 * front of it. A PDF galley keeps the plain headers, because a sandboxed
 * document cannot show Chrome's PDF viewer (the Archive Checker frames one).
 */
describe.skipIf(!hasDb)("the galley route's response headers", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let storage: typeof import("../../src/services/storage.js");
  let route: typeof import("../../src/pages/api/journal/galley/[id].js");

  // Staff, so the download is not counted and nothing writes after the test.
  const actor = { id: "00000000-0000-0000-0000-0000000000e2", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    storage = await import("../../src/services/storage.js");
    route = await import("../../src/pages/api/journal/galley/[id].js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  async function galley(format: "html" | "pdf", text: string | Uint8Array, mime: string, access: "open" | "paywall" = "open") {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 37, number: 2, title: "Existential Analysis", slug: `ea-37-2-${format}`, publishedAt: new Date("2026-07-01") }).returning();
    const [article] = await db
      .insert(schema.journalArticles)
      .values({ title: "Psychophobia in practice", slug: `psychophobia-${format}`, access, issueId: issue!.id, publishedAt: new Date("2026-07-01") })
      .returning();
    const key = `journal/${article!.id}/${format}.${format}`;
    await storage.putObject(key, bytes, mime);
    const [row] = await db.insert(schema.articleGalleys).values({ articleId: article!.id, format, fileKey: key, mime, sizeBytes: bytes.length }).returning();
    return row!.id;
  }

  const get = (id: string, who: unknown = actor, headers: Record<string, string> = {}) =>
    route.GET({
      params: { id },
      request: new Request(`http://localhost/api/journal/galley/${id}`, { headers }),
      locals: { actor: who },
      cookies: { get: () => undefined },
      redirect: (to: string, status: number) => new Response(null, { status, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  it("serves an HTML galley inline under a policy that allows no script", async () => {
    const res = await get(await galley("html", "<p>The full text.</p>", "text/html"));

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<p>The full text.</p>");
    expect(res.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/script-src/);
    expect(csp).toMatch(/(^|;\s*)sandbox( |;|$)/);
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    // Pictures only from inside the galley: a reader's browser fetches nothing
    // from a third party, even for a galley stored before the sanitiser refused one.
    expect(csp).toMatch(/(^|;\s*)img-src data:(;|$)/);
    expect(csp).not.toMatch(/https?:/);

    const pdf = await get(await galley("pdf", "%PDF-1.4\n%%EOF\n", "application/pdf"));
    expect(pdf.headers.get("content-security-policy")).toBeNull();
  });

  it("sends a member every byte of a members' PDF, with its length, and nobody else any", async () => {
    const file = Uint8Array.from({ length: 2_000_003 }, (_, i) => (i * 7 + (i >> 8)) & 255);
    const id = await galley("pdf", file, "application/pdf", "paywall");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    const [member, other] = await db.insert(schema.members).values(["m", "o"].map((n) => ({ email: `${n}@example.org`, firstName: n, lastName: "Person" }))).returning();
    await db.insert(schema.memberships).values({ memberId: member!.id, tierId: tier!.id, status: "active", currentPeriodEnd: new Date("2099-01-01") });

    // A Range gets the whole file, as it always has.
    for (const headers of [{}, { range: "bytes=10-20" }] as Record<string, string>[]) {
      const res = await get(id, { id: member!.id, role: "member" }, headers);
      expect([res.status, res.headers.get("content-type"), res.headers.get("content-length"), res.headers.get("cache-control"), res.headers.get("content-disposition")]).toEqual([200, "application/pdf", String(file.byteLength), "private, max-age=300", 'inline; filename="psychophobia-pdf.pdf"']);
      expect(Buffer.compare(await res.bytes(), file)).toBe(0);
    }
    for (const who of [null, { id: other!.id, role: "member" }]) {
      const res = await get(id, who);
      expect([res.status, res.headers.get("location"), res.body]).toEqual([303, "/journal/psychophobia-pdf", null]);
    }
  });
});
