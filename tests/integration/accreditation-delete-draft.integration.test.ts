import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Before any import reaches services/storage.ts, which reads it once.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-delete-draft-"));

// Deleting your own draft renewal: the one way to undo pressing "Start renewal"
// on the wrong year.
//
// Needs a real Postgres: the whole point is what the FK cascade takes with the row
// and what it leaves behind.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("deleteOwnAccreditation (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  /** A member with a draft carrying a CPD line, a supervisor and three files. */
  async function draftWithEverything(status: "draft" | "queried" | "submitted" = "draft", feePaid = false) {
    const [m] = await db.insert(schema.members).values({ email: `d-${status}-${feePaid}@example.com`, firstName: "Del", lastName: "Ete" }).returning();
    const [sub] = await db
      .insert(schema.accreditationSubmissions)
      .values({ feeAmountPennies: 5500, memberId: m!.id, year: 2026, status, feePaid, insuranceEvidenceKey: "insurance-evidence/x.pdf" })
      .returning();
    await db.insert(schema.cpdEntries).values({ submissionId: sub!.id, activityType: 1, hours: 5, evidenceKey: "cpd-evidence/y.pdf" });
    await db.insert(schema.supervisionArrangements).values({
      submissionId: sub!.id, setting: "private", supervisorName: "Sup", totalHours: 4, frequency: "weekly", confirmationKey: "supervision-confirmation/z.pdf",
    });
    return { actor: { id: m!.id, role: "member" as const }, submissionId: sub!.id, memberId: m!.id };
  }

  const countFor = async (memberId: string) =>
    (await db.select().from(schema.accreditationSubmissions)).filter((r) => r.memberId === memberId).length;

  it("removes the draft and everything hanging off it", async () => {
    const { actor, submissionId, memberId } = await draftWithEverything();
    expect(await countFor(memberId)).toBe(1);

    const res = await svc.deleteOwnAccreditation(actor, submissionId);
    expect(res.ok).toBe(true);

    expect(await countFor(memberId)).toBe(0);
    // The children go with it — they cascade in the database, and a renewal that
    // left its CPD lines and supervisors behind would be worse than none at all.
    const cpd = await db.select().from(schema.cpdEntries);
    const sup = await db.select().from(schema.supervisionArrangements);
    expect(cpd.filter((r) => r.submissionId === submissionId)).toHaveLength(0);
    expect(sup.filter((r) => r.submissionId === submissionId)).toHaveLength(0);
  });

  it("takes every stored file with it, the ones the Registration Officer attached too", async () => {
    const storage = await import("../../src/services/storage.js");
    const { actor, submissionId } = await draftWithEverything();
    const officerKey = `admin-item/${submissionId}.pdf`;
    await db.insert(schema.accreditationAdminItems).values({ submissionId, visibleToMember: true, body: "Certificate sent by email", fileKey: officerKey, fileName: "certificate.pdf", fileMime: "application/pdf" });
    const keys = ["insurance-evidence/x.pdf", "cpd-evidence/y.pdf", "supervision-confirmation/z.pdf", officerKey];
    for (const key of keys) expect(await storage.putObject(key, new TextEncoder().encode("%PDF-1.4"), "application/pdf"), key).toBe(true);

    expect((await svc.deleteOwnAccreditation(actor, submissionId)).ok).toBe(true);
    for (const key of keys) expect(await storage.getObject(key), key).toBeNull();
  });

  it("refuses a submission the officer has acted on, so their audit trail survives", async () => {
    // `queried` is editable by the member, which is exactly why it is worth
    // pinning: the officer has made a decision and accreditation_reviews records
    // it. Deleting that destroys their trail, not the member's own work.
    for (const status of ["queried", "submitted"] as const) {
      const { actor, submissionId, memberId } = await draftWithEverything(status);
      const res = await svc.deleteOwnAccreditation(actor, submissionId);
      expect(res, status).toEqual({ ok: false, reason: "not_draft" });
      expect(await countFor(memberId), status).toBe(1);
    }
  });

  it("refuses once the fee is paid", async () => {
    // £55 against a submission that no longer exists is the office's problem to
    // reconcile, so that one goes through them.
    const { actor, submissionId, memberId } = await draftWithEverything("draft", true);
    expect(await svc.deleteOwnAccreditation(actor, submissionId)).toEqual({ ok: false, reason: "fee_paid" });
    expect(await countFor(memberId)).toBe(1);
  });

  it("refuses somebody else's draft, and says nothing about it existing", async () => {
    const mine = await draftWithEverything();
    const [other] = await db.insert(schema.members).values({ email: "nosy@example.com", firstName: "No", lastName: "Sy" }).returning();
    const res = await svc.deleteOwnAccreditation({ id: other!.id, role: "member" }, mine.submissionId);
    // not_found, not "forbidden": ownership is resolved by loadOwnSubmission, so a
    // stranger cannot use the reply to learn that the record is there.
    expect(res).toEqual({ ok: false, reason: "not_found" });
    expect(await countFor(mine.memberId)).toBe(1);
  });

  it("refuses a signed-out caller", async () => {
    const { submissionId, memberId } = await draftWithEverything();
    expect(await svc.deleteOwnAccreditation(null, submissionId)).toEqual({ ok: false, reason: "not_found" });
    expect(await countFor(memberId)).toBe(1);
  });
});
