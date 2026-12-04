import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The whole-membership export (docs/data-export.md): each person's record, as
// the per-person export builds it, plus what belongs to no one person.
// Whether every table reaching a member is in that record is
// tests/unit/member-links.test.ts and member-export.integration.test.ts.

describe.skipIf(!hasDb)("portable membership export (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/portable-export.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  const run = async (opts: { includeConfidential?: boolean } = {}) => {
    const file = await svc.exportPortableDatabase(actor, opts, new Date("2026-08-17T10:00:00Z"));
    const { unzipToText } = await import("./zip-read.js");
    const files = unzipToText(file.bytes);
    const people = JSON.parse(files["people.json"]!) as { person: { id: string }; [section: string]: unknown }[];
    return { file, files, people, society: JSON.parse(files["society.json"]!) as Record<string, unknown[]> };
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/portable-export.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    const [staff] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "O", lastName: "Ffice" })
      .returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };

    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({ email: "ada@example.org", firstName: "Ada", lastName: "Lovelace", town: "Athens", country: "Greece" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "active", startedAt: new Date("2020-01-01T00:00:00Z"), currentPeriodEnd: new Date("2027-01-01T00:00:00Z"), renewalType: "auto" });
    // Two runs: a lapse and a rejoin.
    await db.insert(schema.membershipPeriods).values([
      { memberId, tierId: tier!.id, startedAt: new Date("2015-03-01T00:00:00Z"), endedAt: new Date("2018-03-01T00:00:00Z"), endedReason: "expired", source: "wp-import" },
      { memberId, tierId: tier!.id, startedAt: new Date("2020-01-01T00:00:00Z"), source: "harbour" },
    ]);
    await db.insert(schema.contributions).values({ memberId, type: "subscription", amountPennies: 5000, status: "succeeded" });
    // A payment whose person was erased: kept for HMRC, and nobody's record.
    await db.insert(schema.contributions).values({ type: "donation", amountPennies: 2500, status: "succeeded" });
    await db.insert(schema.emailSuppressions).values({ email: "bounced@example.org", reason: "bounce" });
    await db.insert(schema.memberNotes).values({ memberId, body: "Rang about her renewal", author: "Ruth" });
    await db.insert(schema.accreditationSubmissions).values({ memberId, year: 2026, status: "approved", feeAmountPennies: 12000, declComplaints: true, declComplaintsDetail: "One complaint, not upheld" });
    // Ada confirmed the office's supervision: a third confidential section, on her record.
    const [officeRenewal] = await db.insert(schema.accreditationSubmissions).values({ memberId: staff!.id, year: 2026, status: "submitted", feeAmountPennies: 12000 }).returning({ id: schema.accreditationSubmissions.id });
    await db.insert(schema.supervisionArrangements).values({ submissionId: officeRenewal!.id, supervisorName: "Ada Lovelace", totalHours: 12, confirmedAt: new Date("2026-05-01T00:00:00Z"), confirmedByMemberId: memberId });
  });

  it("carries each person as the per-person export's record, and what belongs to nobody", async () => {
    const { people, society } = await run({ includeConfidential: true });
    const { memberRecord } = await import("../../src/services/member-export.js");
    const ada = people.find((p) => p.person.id === memberId);
    expect(ada).toEqual(JSON.parse(JSON.stringify(await memberRecord(memberId))));
    expect(people).toHaveLength(2);

    expect(society.paymentsWithNoPerson!.map((p) => (p as { amountPennies: number }).amountPennies)).toEqual([2500]);
    expect(society.emailSuppressions!.map((s) => (s as { email: string }).email)).toEqual(["bounced@example.org"]);
    expect(society.membershipTiers).toHaveLength(1);
  });

  it("leaves the confidential sections out by default, and says so in counts", async () => {
    const { people, files } = await run();
    const ada = people.find((p) => p.person.id === memberId)!;
    for (const section of svc.CONFIDENTIAL_SECTIONS) expect(ada, section).not.toHaveProperty(section);
    expect(ada.payments).toHaveLength(1);
    expect(files["README.md"]).toContain("WITHOUT the confidential sections");
    expect(files["README.md"]).toContain("**1 office note**, **2 UKCP renewals**");
    expect(files["README.md"]).toContain("**1 supervision confirmation** given for other members'\nrenewals, covering **2 people**");
  });

  it("flattens the same records into members.csv and data/memberships.csv", async () => {
    const { parseCsv } = await import("./zip-read.js");
    const { files } = await run();
    const [header, ...rows] = parseCsv(files["members.csv"]!);
    expect(rows).toHaveLength(2);
    const ada = Object.fromEntries(header!.map((h, i) => [h, rows.find((r) => r[0] === memberId)![i]]));
    expect(ada).toMatchObject({
      Email: "ada@example.org",
      Town: "Athens",
      Country: "Greece",
      "Country code": "GR",
      "Membership level": "UK member",
      "Membership level key": "uk",
      "Membership status": "Active",
      "Member since": "2015-03-01",
      "Renewal due": "2027-01-01",
      "Renews automatically": "Yes",
      "Gift Aid declared": "No",
    });
    // Appended columns keep every earlier column in its old position.
    expect(header!.slice(0, 3)).toEqual(["Member ID", "First name", "Last name"]);
    expect(header!.slice(-3)).toEqual(["Address line 2", "Registered with", "Member of"]);

    const [, ...runs] = parseCsv(files["data/memberships.csv"]!);
    expect(runs.map((r) => [r[3], r[4], r[5], r[9]])).toEqual([
      ["Ended", "2015-03-01", "2018-03-01", "expired"],
      ["Open", "2020-01-01", "2027-01-01", ""],
    ]);
  });

  it("leaves out a duplicate merged into a person: it is not a person of its own", async () => {
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    const [dup] = await db.insert(schema.members).values({ email: "ada2@example.org", firstName: "Ada", lastName: "Lovelace" }).returning({ id: schema.members.id });
    await mergeMembers(actor, memberId, dup!.id);

    const { parseCsv } = await import("./zip-read.js");
    const { files, people } = await run();
    const [, ...rows] = parseCsv(files["members.csv"]!);
    expect(rows.map((r) => r[0]).sort()).toEqual([actor.id, memberId].sort());
    expect(files["members.csv"]).not.toContain("@deleted.invalid");
    expect(people.map((p) => p.person.id)).not.toContain(dup!.id);
  });

  it("counts every file and section, and explains every CSV column", async () => {
    const { parseCsv } = await import("./zip-read.js");
    for (const includeConfidential of [false, true]) {
      const { files, people } = await run({ includeConfidential });
      const counts = new Map(parseCsv(files["reference/counts.csv"]!).slice(1).map(([file, section, rows]) => [`${file} ${section}`.trim(), Number(rows)]));
      expect(counts.get("members.csv")).toBe(parseCsv(files["members.csv"]!).length - 1);
      expect(counts.get("data/memberships.csv")).toBe(parseCsv(files["data/memberships.csv"]!).length - 1);
      expect(counts.get("people.json")).toBe(people.length);
      expect(counts.get("people.json payments")).toBe(1);
      expect(counts.get("people.json officeNotes")).toBe(includeConfidential ? 1 : undefined);
      expect(counts.get("society.json paymentsWithNoPerson")).toBe(1);
    }

    const { files } = await run();
    const explained = parseCsv(files["reference/data-dictionary.csv"]!).slice(1).map(([file, , column]) => `${file} ${column}`);
    for (const file of ["members.csv", "data/memberships.csv"]) {
      for (const column of parseCsv(files[file]!)[0]!) expect(explained).toContain(`${file} ${column}`);
    }
  });

  it("names every attached file and whose it is, the confidential tick or not", async () => {
    const [renewal] = await db
      .insert(schema.accreditationSubmissions)
      .values({ memberId, year: 2027, status: "submitted", feeAmountPennies: 12000, insuranceEvidenceKey: "evidence/ins.pdf", insuranceEvidenceName: "insurance.pdf", reflectionKey: "evidence/ref.pdf", reflectionName: "reflection.pdf" })
      .returning({ id: schema.accreditationSubmissions.id });
    await db.insert(schema.cpdEntries).values({ submissionId: renewal!.id, activityType: 1, hours: 3, description: "Workshop", evidenceKey: "evidence/cpd.pdf", evidenceName: "certificate.pdf" });
    await db.insert(schema.supervisionArrangements).values({ submissionId: renewal!.id, supervisorName: "Grace Hopper", totalHours: 10, confirmationKey: "evidence/sup.pdf", confirmationName: "letter.pdf" });
    await db.insert(schema.accreditationAdminItems).values({ submissionId: renewal!.id, visibleToMember: true, body: "Certificate sent by email", fileKey: "admin-item/x.pdf", fileName: "sent-by-email.pdf" });
    await db.update(schema.members).set({ avatarPath: "avatars/ada.jpg", speakerPhotoPath: `members/${memberId}/speaker.jpg` }).where(eq(schema.members.id, memberId));

    for (const includeConfidential of [false, true]) {
      const { society } = await run({ includeConfidential });
      const files = (society.attachments as { kind: string; memberId: string; name: string | null; key: string }[]).map(({ kind, memberId: who, name, key }) => [kind, who, name, key]);
      expect(files).toEqual(
        expect.arrayContaining([
          ["Insurance evidence", memberId, "insurance.pdf", "evidence/ins.pdf"],
          ["Five-year reflection", memberId, "reflection.pdf", "evidence/ref.pdf"],
          ["CPD evidence", memberId, "certificate.pdf", "evidence/cpd.pdf"],
          ["Supervision confirmation", memberId, "letter.pdf", "evidence/sup.pdf"],
          ["Registration Officer's file", memberId, "sent-by-email.pdf", "admin-item/x.pdf"],
          ["Profile photo", memberId, null, "avatars/ada.jpg"],
          ["Speaker photo", memberId, null, `members/${memberId}/speaker.jpg`],
        ]),
      );
      expect(files).toHaveLength(7);
    }
  });

  it("records the export in Activity", async () => {
    await run({ includeConfidential: true });
    const [entry] = await db.select().from(schema.auditLog);
    expect(entry?.action).toBe("export.database");
    expect(entry?.subjectLabel).toContain("with confidential sections");
  });
});
