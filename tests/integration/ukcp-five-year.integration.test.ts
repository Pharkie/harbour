import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch first.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-five-year-"));

const hasDb = await testDbAvailable();

// The five-year re-accreditation, data and rules (docs/ukcp-reaccreditation.md,
// PR 4). The clock is put at 15 Jul 2027: the June round's 2027 year (1 Jun
// 2026 – 31 May 2027) has ended and can be submitted, and its 2028 year is
// running. A registrant first registered on 1 Jun 2008 re-accredits in 2017,
// 2022 and 2027, so their 2027 is a five-year and their 2028 an annual.
describe.skipIf(!hasDb)("the five-year re-accreditation, data and rules (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let storage: typeof import("../../src/services/storage.js");
  let membersSvc: typeof import("../../src/services/members.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
    storage = await import("../../src/services/storage.js");
    membersSvc = await import("../../src/services/members.js");
  });
  beforeEach(async () => {
    await resetDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-07-15T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => resetDb());

  let n = 0;
  const URLS = { successUrl: "https://example.org/paid", cancelUrl: "https://example.org/back" };
  async function registrant(firstRegistered: string | null) {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `fiveyear${n}@example.org`, firstName: "Iris", lastName: `Murdoch${n}`, ukcpRegistered: true, ukcpFirstRegistered: firstRegistered })
      .returning({ id: schema.members.id });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `five-year-tier-${n}`, name: "Full member", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }

  async function officer() {
    n += 1;
    const [o] = await db.insert(schema.members).values({ email: `registration${n}@example.org`, firstName: "Rita", lastName: "Officer" }).returning({ id: schema.members.id });
    return { id: o!.id, role: "registration_officer" } as never;
  }

  const row = async (id: string) => (await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, id)))[0]!;

  /** A renewal filed for an earlier year, with its CPD lines. */
  async function filed(memberId: string, year: number, status: "submitted" | "approved" | "draft", cpd: [type: number, hours: number][] = []) {
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ memberId, year, status, feeAmountPennies: 5500 }).returning({ id: schema.accreditationSubmissions.id });
    for (const [activityType, hours] of cpd) await db.insert(schema.cpdEntries).values({ submissionId: sub!.id, activityType, hours });
    return sub!.id;
  }

  const pdf = new TextEncoder().encode("%PDF-1.4\n% a reflection\n");

  it("a draft in a five-year year is the five-year, at the five-year fee; any other year is annual", async () => {
    const member = await registrant("2008-06-01");
    const fiveYear = await svc.startOwnAccreditation(member, 2027);
    expect([fiveYear?.kind, fiveYear?.fee.amountPennies]).toEqual(["five_year", 7000]);
    expect(fiveYear?.fiveYear?.summary.map((y) => y.year)).toEqual([2023, 2024, 2025, 2026]);

    const annual = await svc.startOwnAccreditation(member, 2028);
    expect([annual?.kind, annual?.fee.amountPennies, annual?.fiveYear]).toEqual(["annual", 5500, null]);

    // No first registration date: annual until the officer sets one.
    const undated = await registrant(null);
    expect((await svc.startOwnAccreditation(undated, 2027))?.kind).toBe("annual");
  });

  it("summarises the four years before: a renewal Harbour holds, else a row the member enters", async () => {
    const member = await registrant("2008-06-01");
    await filed(member.id, 2023, "approved", [[1, 20], [7, 10]]);
    await filed(member.id, 2024, "draft", [[2, 40]]);
    await filed(member.id, 2025, "submitted", [[2, 30]]);
    const view = await svc.startOwnAccreditation(member, 2027);
    const sources = (v: typeof view) => v?.fiveYear?.summary.map((y) => [y.year, y.source, y.categoryA, y.categoryB, y.activityTypes]);
    expect(sources(view)).toEqual([
      [2023, "renewal", 20, 10, [1, 7]],
      [2024, "missing", 0, 0, []],
      [2025, "renewal", 30, 0, [2]],
      [2026, "missing", 0, 0, []],
    ]);

    const entered = await svc.setOwnSummaryYear(member, view!.id, 2024, { categoryAHours: 12.25, categoryBHours: -3, activityTypes: [5, "3", 9, 3] });
    expect(sources(entered)?.[1]).toEqual([2024, "entered", 12.3, 0, [3, 5]]);
    // Re-entering replaces the row.
    expect(sources(await svc.setOwnSummaryYear(member, view!.id, 2024, { categoryAHours: 20, categoryBHours: 8, activityTypes: [1] }))?.[1]).toEqual([2024, "entered", 20, 8, [1]]);

    // A year Harbour holds is computed, never entered; a year outside the four is no summary year.
    expect(await svc.setOwnSummaryYear(member, view!.id, 2023, { categoryAHours: 1, categoryBHours: 1, activityTypes: [] })).toBeNull();
    expect(await svc.setOwnSummaryYear(member, view!.id, 2022, { categoryAHours: 1, categoryBHours: 1, activityTypes: [] })).toBeNull();
    // An annual renewal has no summary years.
    const annual = await svc.startOwnAccreditation(member, 2028);
    expect(await svc.setOwnSummaryYear(member, annual!.id, 2026, { categoryAHours: 1, categoryBHours: 1, activityTypes: [] })).toBeNull();
    // Not another member's.
    const other = await registrant("2008-06-01");
    expect(await svc.setOwnSummaryYear(other, view!.id, 2026, { categoryAHours: 1, categoryBHours: 1, activityTypes: [] })).toBeNull();

    expect(sources(await svc.removeOwnSummaryYear(member, view!.id, 2024))?.[1]).toEqual([2024, "missing", 0, 0, []]);
  });

  it("holds the online-cover answer and the reflection, the text and the file, only on a five-year", async () => {
    const member = await registrant("2008-06-01");
    const view = await svc.startOwnAccreditation(member, 2027);
    const typed = await svc.updateOwnAccreditation(member, view!.id, { insuranceCoversOnline: true, reflection: "  Being with clients online changed how I listen.  " });
    expect(typed?.fiveYear?.insuranceCoversOnline).toBe(true);
    expect(typed?.fiveYear?.reflection).toEqual({ text: "Being with clients online changed how I listen.", words: 8, file: null, url: `/api/accreditation/reflection/${view!.id}` });

    // Uploading the file keeps the typed text behind it.
    expect(await svc.uploadOwnReflection(member, view!.id, pdf, "application/pdf", "reflection.pdf")).toEqual({ ok: true });
    let r = await row(view!.id);
    expect([r.reflection, r.reflectionKey, r.reflectionName]).toEqual(["Being with clients online changed how I listen.", `reflections/${view!.id}.pdf`, "reflection.pdf"]);
    expect(await storage.getObject(r.reflectionKey!)).not.toBeNull();
    const withFile = await svc.getOwnAccreditation(member, 2027);
    expect(withFile?.fiveYear?.reflection.file?.name).toBe("reflection.pdf");

    // Bytes that are not what the type says, and a type that is not Word or PDF, are refused.
    expect(await svc.uploadOwnReflection(member, view!.id, pdf, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "r.docx")).toEqual({ ok: false, reason: "bad_type" });
    expect(await svc.uploadOwnReflection(member, view!.id, pdf, "image/png", "r.png")).toEqual({ ok: false, reason: "bad_type" });

    // Saving text leaves the file alone.
    const key = r.reflectionKey!;
    await svc.updateOwnAccreditation(member, view!.id, { reflection: "Typed after all." });
    r = await row(view!.id);
    expect([r.reflection, r.reflectionKey]).toEqual(["Typed after all.", key]);
    expect(await storage.getObject(key)).not.toBeNull();

    // Removing the file brings the text back, and the stored file goes.
    expect(await svc.removeOwnReflection(member, view!.id)).toBe(true);
    expect((await svc.getOwnAccreditation(member, 2027))?.fiveYear?.reflection).toMatchObject({ text: "Typed after all.", words: 3, file: null });
    expect(await storage.getObject(key)).toBeNull();

    // An annual renewal holds none of it.
    const annual = await svc.startOwnAccreditation(member, 2028);
    await svc.updateOwnAccreditation(member, annual!.id, { insuranceCoversOnline: true, reflection: "Not asked for.", insuranceProvider: "Balens" });
    const a = await row(annual!.id);
    expect([a.insuranceCoversOnline, a.reflection, a.insuranceProvider]).toEqual([null, null, "Balens"]);
    expect(await svc.uploadOwnReflection(member, annual!.id, pdf, "application/pdf", "r.pdf")).toEqual({ ok: false, reason: "not_found" });
  });

  it("deleting a five-year draft takes its reflection file with it", async () => {
    const member = await registrant("2008-06-01");
    const view = await svc.startOwnAccreditation(member, 2027);
    await svc.uploadOwnReflection(member, view!.id, pdf, "application/pdf", "reflection.pdf");
    const key = (await row(view!.id)).reflectionKey!;
    expect((await svc.deleteOwnAccreditation(member, view!.id)).ok).toBe(true);
    expect(await storage.getObject(key)).toBeNull();
  });

  it("follows a correction of the register while the member can still edit it, never once filed", async () => {
    const member = await registrant(null);
    const draft = await svc.startOwnAccreditation(member, 2027);
    const filed2022 = await filed(member.id, 2022, "approved");
    const rita = await officer();

    await membersSvc.updateMember(rita, member.id, { ukcpFirstRegistered: "2008-06-01" });
    expect([(await row(draft!.id)).kind, (await row(draft!.id)).feeAmountPennies]).toEqual(["five_year", 7000]);
    expect((await row(filed2022)).kind, "a filed year keeps its kind").toBe("annual");

    // Back to annual: the five-year's parts go with it.
    await svc.updateOwnAccreditation(member, draft!.id, { insuranceCoversOnline: false, reflection: "Five years on." });
    await svc.setOwnSummaryYear(member, draft!.id, 2026, { categoryAHours: 30, categoryBHours: 0, activityTypes: [1] });
    await membersSvc.updateMember(rita, member.id, { ukcpFirstRegistered: null });
    const r = await row(draft!.id);
    expect([r.kind, r.feeAmountPennies, r.insuranceCoversOnline, r.reflection]).toEqual(["annual", 5500, null, null]);
    expect(await db.select().from(schema.reaccreditationSummaryYears).where(eq(schema.reaccreditationSummaryYears.submissionId, draft!.id))).toEqual([]);

    // A corrected round moves the five-year years too. First registered on
    // 1 Dec 2016, year 1 is 2018 in the June round (five-year 2022, 2027) and
    // 2017 in the October round (2021, 2026), so the draft's 2027 is a
    // five-year in June and an annual once the round is October.
    await membersSvc.updateMember(rita, member.id, { ukcpFirstRegistered: "2016-12-01" });
    expect((await row(draft!.id)).kind).toBe("five_year");
    await membersSvc.updateMember(rita, member.id, { ukcpRound: "october" });
    expect([(await row(draft!.id)).round, (await row(draft!.id)).kind]).toEqual(["october", "annual"]);
  });

  it("a paid fee stays as paid when the kind changes; the office settles the difference", async () => {
    const member = await registrant(null);
    const draft = await svc.startOwnAccreditation(member, 2027);
    await db.update(schema.accreditationSubmissions).set({ feePaid: true }).where(eq(schema.accreditationSubmissions.id, draft!.id));
    await membersSvc.updateMember(await officer(), member.id, { ukcpFirstRegistered: "2008-06-01" });
    const r = await row(draft!.id);
    expect([r.kind, r.feeAmountPennies, r.feePaid]).toEqual(["five_year", 5500, true]);
  });

  it("an annual filed before the register made its year a five-year reopens as the five-year when queried back", async () => {
    const member = await registrant(null);
    const sub = await filed(member.id, 2027, "submitted");
    const rita = await officer();
    await membersSvc.updateMember(rita, member.id, { ukcpFirstRegistered: "2008-06-01" });
    expect((await row(sub)).kind, "filed: unchanged by the correction").toBe("annual");

    await svc.reviewSubmission(rita, sub, "queried", "This year is your five-year re-accreditation.");
    expect([(await row(sub)).status, (await row(sub)).kind]).toEqual(["queried", "five_year"]);
  });

  it("an unfinished payment charges the fee owed now", async () => {
    const member = await registrant(null);
    const draft = await svc.startOwnAccreditation(member, 2027);
    const [pending] = await db
      .insert(schema.contributions)
      .values({ memberId: member.id, type: "registration_fee", amountPennies: 5500, status: "pending", metadata: { submissionId: draft!.id } })
      .returning({ id: schema.contributions.id });
    await membersSvc.updateMember(await officer(), member.id, { ukcpFirstRegistered: "2008-06-01" });
    await svc.startRegistrationFeePayment(member, draft!.id, { successUrl: "https://example.org/ok", cancelUrl: "https://example.org/back" });
    expect((await db.select().from(schema.contributions).where(eq(schema.contributions.id, pending!.id)))[0]?.amountPennies).toBe(7000);
  });

  it("submits a five-year only once its own checks are met, and the queue tags it with its five-year total", async () => {
    const member = await registrant("2008-06-01");
    await filed(member.id, 2023, "approved", [[1, 30], [7, 20]]);
    await filed(member.id, 2024, "approved", [[1, 30], [7, 20]]);
    await filed(member.id, 2025, "approved", [[2, 30], [7, 20]]);
    const view = await svc.startOwnAccreditation(member, 2027);
    const id = view!.id;
    // The annual renewal's parts, complete.
    await db
      .update(schema.accreditationSubmissions)
      .set({
        insuranceProvider: "Balens",
        insurancePolicyNo: "P-2027",
        insuranceExpiry: "2028-03-31",
        insuranceEvidenceKey: "insurance-evidence/x.pdf",
        privateClientHours: 540,
        declComplaints: false,
        declDisciplined: false,
        declCriminal: false,
        declSuspended: false,
      })
      .where(eq(schema.accreditationSubmissions.id, id));
    await db.insert(schema.cpdEntries).values([
      { submissionId: id, activityType: 1, hours: 20, evidenceKey: "cpd-evidence/a.pdf" },
      { submissionId: id, activityType: 7, hours: 10 },
    ]);
    await db.insert(schema.supervisionArrangements).values({ submissionId: id, supervisorName: "Dr Elske van Dijken", totalHours: 17.5, frequency: "monthly", setting: "private", confirmedAt: new Date() });

    const refused = await svc.submitOwnAccreditation(member, id, URLS);
    expect(refused).toEqual({
      ok: false,
      missing: [
        "Insurance cover for online work",
        "CPD evidence",
        "Five years of CPD",
        "Personal reflection",
      ],
    });

    await db.update(schema.cpdEntries).set({ evidenceKey: "cpd-evidence/b.pdf" }).where(and(eq(schema.cpdEntries.submissionId, id), eq(schema.cpdEntries.activityType, 7)));
    await svc.updateOwnAccreditation(member, id, { insuranceCoversOnline: true, reflection: "What five years of practice taught me." });
    // An entered year under 25 hours is flagged, not refused.
    const ready = await svc.setOwnSummaryYear(member, id, 2026, { categoryAHours: 15, categoryBHours: 5, activityTypes: [1, 7] });
    expect(ready?.fiveYear?.totals).toEqual({ hours: 200, categoryA: 125, activityTypes: [1, 2, 7] });
    expect(ready?.fiveYear?.flags.filter((f) => f.status === "unmet").map((f) => f.key)).toEqual(["five-year-cpd", "entered-years", "supervision-ratio"]);
    // The form's five-year total is the one the five-year judges.
    expect([ready?.cpdTotals.fiveYear, ready?.cpdTotals.fiveYearCycles]).toEqual([200, 5]);

    // The fee recorded as paid, as the office records one, so the press submits
    // rather than opening a payment (ukcp-pay-first.integration.test.ts).
    await db.update(schema.accreditationSubmissions).set({ feePaid: true }).where(eq(schema.accreditationSubmissions.id, id));
    expect(await svc.submitOwnAccreditation(member, id, URLS)).toEqual({ ok: true, status: "submitted" });

    const [item] = (await svc.listSubmissionsForReview(await officer())).filter((q) => q.id === id);
    expect(item?.kind).toBe("five_year");
    // The queue's five-year total counts the year entered by hand, as the form does.
    expect(item?.outstanding).toEqual([`200h of 250h`]);
  });
});
