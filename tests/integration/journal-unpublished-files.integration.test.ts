import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set BEFORE services are imported: storage.ts reads STORAGE_DIR once, at module load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-unpublished-files-"));

const hasDb = await testDbAvailable();

// 🛑 AN ARTICLE'S OR ISSUE'S FILES FOLLOW ITS PAGE. The article and issue pages
// show nothing until the published date has passed; the galley, issue PDF and
// cover routes must refuse the same, or an article taken back to draft (or a
// scheduled issue) keeps serving its files at an address that was once public.
// Journal staff still get them, to preview before publishing, and never with a
// header that would let a shared cache keep the preview.
describe.skipIf(!hasDb)("journal files of unpublished articles and issues (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let storage: typeof import("../../src/services/storage.js");
  let journal: typeof import("../../src/services/journal.js");
  let galleyRoute: typeof import("../../src/pages/api/journal/galley/[id].js");
  let coverRoute: typeof import("../../src/pages/api/journal/issues/[id]/cover.js");
  let pdfRoute: typeof import("../../src/pages/api/journal/issues/[id]/pdf.js");

  const staff = { id: "00000000-0000-0000-0000-0000000000e3", role: "superadmin" as const };
  const PAST = new Date("2026-07-01");
  const FUTURE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    storage = await import("../../src/services/storage.js");
    journal = await import("../../src/services/journal.js");
    galleyRoute = await import("../../src/pages/api/journal/galley/[id].js");
    coverRoute = await import("../../src/pages/api/journal/issues/[id]/cover.js");
    pdfRoute = await import("../../src/pages/api/journal/issues/[id]/pdf.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  const ctx = (id: string, actor: unknown) =>
    ({
      params: { id },
      request: new Request(`http://localhost/api/x/${id}`),
      locals: { actor },
      cookies: { get: () => undefined },
      redirect: (to: string, status: number) => new Response(null, { status, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    }) as any;

  async function issue(tag: string, publishedAt: Date | null) {
    const coverImageKey = `journal/issues/${tag}/cover.png`;
    const pdfFileKey = `journal/issues/${tag}/issue.pdf`;
    await storage.putObject(coverImageKey, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png");
    await storage.putObject(pdfFileKey, new TextEncoder().encode("%PDF-1.4\n%%EOF\n"), "application/pdf");
    const [row] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: `ea-${tag}`, publishedAt, coverImageKey, pdfFileKey })
      .returning();
    return row!;
  }

  async function openGalley(tag: string, publishedAt: Date | null) {
    const iss = await issue(tag, PAST);
    const [article] = await db
      .insert(schema.journalArticles)
      .values({ title: "Psychophobia in practice", slug: `psychophobia-${tag}`, access: "open", issueId: iss.id, publishedAt })
      .returning();
    const key = `journal/${article!.id}/pdf.pdf`;
    await storage.putObject(key, new TextEncoder().encode("%PDF-1.4\n%%EOF\n"), "application/pdf");
    const [g] = await db.insert(schema.articleGalleys).values({ articleId: article!.id, format: "pdf", fileKey: key, mime: "application/pdf", sizeBytes: 15 }).returning();
    return g!.id;
  }

  it("serves an open article's galley once it is published", async () => {
    const id = await openGalley("published", PAST);
    const res = await galleyRoute.GET(ctx(id, null));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control"), "a published galley keeps its headers").toBe("private, max-age=300");
  });

  it("🛑 refuses a draft or scheduled article's galley to a signed-out reader, and serves it to staff", async () => {
    for (const [tag, when] of [["draft", null], ["scheduled", FUTURE]] as const) {
      const id = await openGalley(tag, when);
      expect((await galleyRoute.GET(ctx(id, null))).status, `${tag}: signed out`).toBe(404);
      const preview = await galleyRoute.GET(ctx(id, staff));
      expect(preview.status, `${tag}: staff preview`).toBe(200);
      // 🛑 Behind Cloudflare, a cacheable preview could be handed to the public.
      expect(preview.headers.get("cache-control"), `${tag}: staff preview is never cached`).toBe("private, no-store");
    }
  });

  it("🛑 refuses a scheduled issue's cover and PDF to anyone but staff", async () => {
    const future = await issue("future", FUTURE);
    expect((await coverRoute.GET(ctx(future.id, null))).status, "cover, signed out").toBe(404);
    const cover = await coverRoute.GET(ctx(future.id, staff));
    expect(cover.status, "cover, staff").toBe(200);
    expect(cover.headers.get("cache-control"), "an unpublished cover is never cached").toBe("private, no-store");
    const pdf = await pdfRoute.GET(ctx(future.id, staff));
    expect(pdf.status, "PDF route, staff").toBe(200);
    expect(pdf.headers.get("cache-control"), "an unpublished issue PDF is never cached").toBe("private, no-store");
    expect(await journal.getIssuePdf(future.id, { id: "00000000-0000-0000-0000-0000000000e4", role: "member" }), "PDF, a member").toBeNull();
    expect(await journal.getIssuePdf(future.id, staff), "PDF, staff").not.toBeNull();

    const past = await issue("past", PAST);
    const pastCover = await coverRoute.GET(ctx(past.id, null));
    expect(pastCover.status, "a published issue's cover").toBe(200);
    expect(pastCover.headers.get("cache-control"), "a published cover keeps its headers").toBe("public, max-age=86400");
  });
});
