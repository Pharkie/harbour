import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { APIRoute } from "astro";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set BEFORE services are imported: storage.ts reads STORAGE_DIR once, at module load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-accreditation-file-names-"));

const hasDb = await testDbAvailable();

/**
 * The four routes that serve a renewal's files under the name the member sent
 * them with. A name beyond Latin-1 used to make the route 500, since a raw
 * header value cannot carry it; each now serves it, with the real name in
 * `filename*`.
 */
describe.skipIf(!hasDb)("UKCP renewal files keep their names (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let storage: typeof import("../../src/services/storage.js");
  let routes: Record<"insurance" | "evidence" | "supervision" | "adminItem", { GET: APIRoute }>;

  const NAME = "Łódź certificate.pdf";
  const HEADER = `inline; filename="_odz certificate.pdf"; filename*=UTF-8''%C5%81%C3%B3d%C5%BA%20certificate.pdf`;
  const PDF = new TextEncoder().encode("%PDF-1.7\nCertificate of attendance");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    storage = await import("../../src/services/storage.js");
    routes = {
      insurance: await import("../../src/pages/api/accreditation/insurance-evidence/[id].js"),
      evidence: await import("../../src/pages/api/accreditation/evidence/[entryId].js"),
      supervision: await import("../../src/pages/api/accreditation/supervision-confirmation/[id].js"),
      adminItem: await import("../../src/pages/api/accreditation/admin-item/[itemId]/file.js"),
    };
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  /** A member's renewal with one file of each kind, all called {@link NAME}. */
  async function renewal() {
    const [m] = await db.insert(schema.members).values({ email: "agnieszka.nowak@example.org", firstName: "Agnieszka", lastName: "Nowak" }).returning();
    const put = async (key: string) => {
      await storage.putObject(key, PDF, "application/pdf");
      return key;
    };
    const [sub] = await db
      .insert(schema.accreditationSubmissions)
      .values({
        feeAmountPennies: 5500, memberId: m!.id, year: 2026, status: "draft",
        insuranceEvidenceKey: await put("insurance-evidence/lodz.pdf"), insuranceEvidenceName: NAME, insuranceEvidenceMime: "application/pdf",
      })
      .returning();
    const [entry] = await db
      .insert(schema.cpdEntries)
      .values({ submissionId: sub!.id, activityType: 1, hours: 5, evidenceKey: await put("cpd-evidence/lodz.pdf"), evidenceName: NAME, evidenceMime: "application/pdf" })
      .returning();
    const [arrangement] = await db
      .insert(schema.supervisionArrangements)
      .values({
        submissionId: sub!.id, setting: "private", supervisorName: "Dr Ewa Kowalska", totalHours: 4, frequency: "weekly",
        confirmationKey: await put("supervision-confirmation/lodz.pdf"), confirmationName: NAME, confirmationMime: "application/pdf",
      })
      .returning();
    const [item] = await db
      .insert(schema.accreditationAdminItems)
      .values({ submissionId: sub!.id, visibleToMember: true, body: "Certificate received by post", fileKey: await put("accreditation-admin/lodz.pdf"), fileName: NAME, fileMime: "application/pdf" })
      .returning();
    return { actor: { id: m!.id, role: "member" as const }, submissionId: sub!.id, entryId: entry!.id, arrangementId: arrangement!.id, itemId: item!.id };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
  const get = (route: { GET: APIRoute }, params: Record<string, string>, actor: unknown) => route.GET({ params, locals: { actor } } as any);

  it("serves a name beyond Latin-1 from each route, with the real name in filename*", async () => {
    const r = await renewal();
    const responses = {
      insurance: await get(routes.insurance, { id: r.submissionId }, r.actor),
      evidence: await get(routes.evidence, { entryId: r.entryId }, r.actor),
      supervision: await get(routes.supervision, { id: r.arrangementId }, r.actor),
      adminItem: await get(routes.adminItem, { itemId: r.itemId }, r.actor),
    };
    for (const [route, res] of Object.entries(responses)) {
      expect(res.status, route).toBe(200);
      expect(res.headers.get("content-type"), route).toBe("application/pdf");
      expect(res.headers.get("content-disposition"), route).toBe(HEADER);
      expect(new TextDecoder().decode(await res.arrayBuffer()), route).toContain("Certificate of attendance");
    }
  });
});
