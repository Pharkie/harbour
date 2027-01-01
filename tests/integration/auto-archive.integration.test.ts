import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The auto-archive job (design Rev B §29, eligibility pinned by §34).
//
// THE TESTS THAT MATTER ARE THE REFUSALS. Archiving the right people is the easy
// half; the job's real requirement is that it declines to act on a missing field
// and SAYS SO. On the live data a job that read a null end date as "lapsed long
// ago" would remove ~215 people from the directory and every mailing and disable
// their sign-in — on the strength of an absent column.

describe.skipIf(!hasDb)("auto-archive (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/auto-archive.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let tierId: string;

  const NOW = new Date("2026-08-07T00:00:00Z");
  /** Lapsed 30 months ago — comfortably past a 24-month period. */
  const LONG_AGO = new Date("2024-02-01T00:00:00Z");
  /** Lapsed 3 months ago — not due under a 24-month period. */
  const RECENTLY = new Date("2026-05-01T00:00:00Z");
  /** Lapsed 25 months ago — just past a 24-month period. */
  const TWENTY_FIVE_MONTHS_AGO = new Date("2024-07-07T00:00:00Z");

  const person = async (
    email: string,
    opts: { endsAt: Date | null; status?: "lapsed" | "cancelled" | "active"; honorary?: boolean; role?: "member" | "superadmin" },
  ) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "A", lastName: email.split("@")[0]!, directoryOptIn: true, marketingOptIn: true })
      .returning({ id: schema.members.id });
    if (opts.role) await grantRoles(m!.id, [opts.role]);
    // Honorary = a tier that bills nothing, which is the live fact the
    // exemption reads (lib/membership-tiers.ts) — it replaced a stored
    // never_auto_archive flag that only the WP importer ever wrote, and which
    // had already drifted on prod.
    let tier = tierId;
    if (opts.honorary) {
      const [t] = await db
        .insert(schema.membershipTiers)
        .values({ slug: `honorary-${email.split("@")[0]!}`, name: "Honorary", pricePennies: 0, billingInterval: "" })
        .returning({ id: schema.membershipTiers.id });
      tier = t!.id;
    }
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier, status: opts.status ?? "lapsed", currentPeriodEnd: opts.endsAt });
    return m!.id;
  };

  const filingOf = async (id: string) => {
    const [m] = await db.select({ fs: schema.members.filingState, reason: schema.members.archivedReason, by: schema.members.archivedBy }).from(schema.members).where(eq(schema.members.id, id));
    return m!;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/auto-archive.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  it("archives a membership that lapsed longer ago than the configured period", async () => {
    const id = await person("due@example.org", { endsAt: LONG_AGO });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(1);
    const m = await filingOf(id);
    expect(m.fs).toBe("archived");
    expect(m.reason).toBe("Lapsed more than 24 months");
    // The JOB did it, not a person — the record must not name a staff member for
    // something nobody decided.
    expect(m.by).toBeNull();
  });

  it("keeps a record the purchase link brought back within the period, counted on its own", async () => {
    const id = await person("reader@example.org", { endsAt: LONG_AGO });
    await db.insert(schema.auditLog).values({ action: "member.reinstated", actorLabel: "Reader", subjectId: id, subjectLabel: "Reader", detail: { via: "purchase-link" }, createdAt: RECENTLY });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped).toMatchObject({ boughtBack: 1, notDueYet: 0 });
    expect((await filingOf(id)).fs).toBe("member");
  });

  it("does not keep somebody for a purchase alone, or a link used before the period", async () => {
    const buyer = await person("buyer@example.org", { endsAt: LONG_AGO });
    await db.insert(schema.contributions).values({ memberId: buyer, type: "article_purchase", amountPennies: 800, status: "succeeded", createdAt: RECENTLY });
    const longBack = await person("long-back@example.org", { endsAt: LONG_AGO });
    await db.insert(schema.auditLog).values({ action: "member.reinstated", actorLabel: "Reader", subjectId: longBack, subjectLabel: "Reader", detail: { via: "purchase-link" }, createdAt: LONG_AGO });
    expect((await svc.runAutoArchive(NOW)).archived).toBe(2);
  });

  it("REFUSES a null end date, and counts it", async () => {
    const id = await person("nodate@example.org", { endsAt: null });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped.noEndDate).toBe(1);
    expect((await filingOf(id)).fs).toBe("member");
  });

  it("REFUSES an end date in the future, and counts it", async () => {
    const id = await person("future@example.org", { endsAt: new Date("2099-01-01T00:00:00Z") });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped.notDueYet).toBe(1);
    expect((await filingOf(id)).fs).toBe("member");
  });

  it("REFUSES one that lapsed recently, and counts it", async () => {
    await person("recent@example.org", { endsAt: RECENTLY });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped.notDueYet).toBe(1);
  });

  it("REFUSES an honorary membership, however long ago it lapsed", async () => {
    const id = await person("honorary@example.org", { endsAt: LONG_AGO, honorary: true });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped.exempt).toBe(1);
    expect((await filingOf(id)).fs).toBe("member");
  });

  it("NEVER archives a staff login, however long ago their membership lapsed", async () => {
    // Archiving ends sign-in. A superadmin whose own membership lapsed would
    // lose the admin, and if they were the only one Harbour would have none.
    const admin = await person("admin@example.org", { endsAt: TWENTY_FIVE_MONTHS_AGO, role: "superadmin" });
    const member = await person("member@example.org", { endsAt: TWENTY_FIVE_MONTHS_AGO });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(1);
    expect(report.skipped.staff).toBe(1);
    expect((await filingOf(admin)).fs).toBe("member");
    expect((await filingOf(member)).fs).toBe("archived");
  });

  it("leaves ACTIVE memberships alone entirely", async () => {
    const id = await person("active@example.org", { endsAt: LONG_AGO, status: "active" });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    // Not even counted as a skip: an active membership is not a candidate.
    expect(report.skipped).toEqual({ noEndDate: 0, notDueYet: 0, exempt: 0, staff: 0, stillMember: 0, boughtBack: 0 });
    expect((await filingOf(id)).fs).toBe("member");
  });

  it("respects the configured period rather than a hardcoded 24", async () => {
    const id = await person("twelve@example.org", { endsAt: new Date("2025-06-01T00:00:00Z") }); // 14 months ago
    expect((await svc.runAutoArchive(NOW)).archived).toBe(0); // not due at 24
    expect((await filingOf(id)).fs).toBe("member");
    await db.update(schema.appSettings).set({ autoArchiveAfterMonths: 12 });
    const after = await svc.runAutoArchive(NOW);
    expect(after.afterMonths).toBe(12);
    expect(after.archived).toBe(1);
    expect((await filingOf(id)).fs).toBe("archived");
  });

  it("counts each refusal by its reason", async () => {
    await person("due@example.org", { endsAt: LONG_AGO });
    await person("nodate@example.org", { endsAt: null });
    await person("exempt@example.org", { endsAt: LONG_AGO, honorary: true });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(1);
    expect(report.skipped).toEqual({ noEndDate: 1, notDueYet: 0, exempt: 1, staff: 0, stillMember: 0, boughtBack: 0 });
  });

  it("does not count an archive the record refused: an old lapse beside a live membership", async () => {
    // The old row is a candidate; the live one is not, so the rule says archive
    // and `applyArchive` refuses (`still_a_member`). Counted as archived, it
    // went into the sample and the Activity line overstated the run.
    const id = await person("rejoined@example.org", { endsAt: LONG_AGO });
    await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", currentPeriodEnd: new Date("2027-03-01T00:00:00Z") });
    const report = await svc.runAutoArchive(NOW);
    expect(report.archived).toBe(0);
    expect(report.skipped.stillMember).toBe(1);
    expect(report.sample).toEqual([]);
    expect((await filingOf(id)).fs).toBe("member");
    const [line] = (await db.select().from(schema.auditLog)).filter((r) => (r.subjectLabel ?? "").startsWith("Auto-archive:"));
    expect(line!.subjectLabel).toBe("Auto-archive: 0 archived, 1 skipped");
  });

  it("writes ONE activity line for the batch, not one per person", async () => {
    for (let i = 0; i < 3; i++) await person(`b${i}@example.org`, { endsAt: LONG_AGO });
    await svc.runAutoArchive(NOW);
    const rows = await db.select().from(schema.auditLog);
    const batch = rows.filter((r) => (r.subjectLabel ?? "").startsWith("Auto-archive:"));
    expect(batch).toHaveLength(1);
    expect(batch[0]!.subjectLabel).toContain("3 archived");
  });

  it("is idempotent — a second run finds nothing left to do", async () => {
    await person("due@example.org", { endsAt: LONG_AGO });
    expect((await svc.runAutoArchive(NOW)).archived).toBe(1);
    expect((await svc.runAutoArchive(NOW)).archived).toBe(0);
  });

  describe("an open erasure request", () => {
    // Logging a request archives the record at once, unless the membership is
    // still live; then the job files it away at its first run after that ends.
    const request = async (memberId: string, discharged = false) =>
      db.insert(schema.erasureRequests).values({
        memberId,
        personLabel: "A",
        receivedAt: RECENTLY,
        dueAt: new Date("2026-06-01T00:00:00Z"),
        arrivedVia: "email",
        loggedByLabel: "the office",
        dischargedAt: discharged ? RECENTLY : null,
      });
    const requestOf = async (memberId: string) => (await db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.memberId, memberId)))[0]!;

    it("archives the record on the next run once the membership has ended, without waiting the period", async () => {
      const id = await person("erase@example.org", { endsAt: RECENTLY });
      await request(id);
      const report = await svc.runAutoArchive(NOW);
      expect(report.archived).toBe(1);
      expect(report.forErasure).toBe(1);
      const m = await filingOf(id);
      expect(m.fs).toBe("archived");
      expect(m.reason).toBe("Erasure request logged");
      expect(m.by).toBeNull();
      // The same per-person entry the staff path writes, with no actor.
      const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
      expect(entry!.action).toBe("member.archived");
      expect(entry!.actorId).toBeNull();
      // Archiving is not erasure: the request stays open for staff to carry out.
      expect((await requestOf(id)).dischargedAt).toBeNull();
    });

    it("leaves a live membership alone: cancelled, but paid to a date still ahead", async () => {
      const id = await person("live@example.org", { endsAt: new Date("2099-01-01T00:00:00Z"), status: "cancelled" });
      await request(id);
      const report = await svc.runAutoArchive(NOW);
      expect(report.archived).toBe(0);
      expect(report.skipped.stillMember).toBe(1);
      expect((await filingOf(id)).fs).toBe("member");
    });

    it("leaves somebody who renewed alone, and their request open", async () => {
      const id = await person("renewed@example.org", { endsAt: RECENTLY });
      await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", currentPeriodEnd: new Date("2027-05-01T00:00:00Z") });
      await request(id);
      expect((await svc.runAutoArchive(NOW)).archived).toBe(0);
      expect((await filingOf(id)).fs).toBe("member");
      expect((await requestOf(id)).dischargedAt).toBeNull();
    });

    it("a request already completed brings nothing forward: the default period still applies", async () => {
      const id = await person("done@example.org", { endsAt: RECENTLY });
      await request(id, true);
      const report = await svc.runAutoArchive(NOW);
      expect(report.archived).toBe(0);
      expect(report.skipped.notDueYet).toBe(1);
      expect((await filingOf(id)).fs).toBe("member");
    });

    it("with no request, a recent lapse still waits for the default period", async () => {
      await person("norequest@example.org", { endsAt: RECENTLY });
      expect((await svc.runAutoArchive(NOW)).archived).toBe(0);
    });

    it("archives once: a second run finds nothing left to do", async () => {
      const id = await person("twice@example.org", { endsAt: RECENTLY });
      await request(id);
      expect((await svc.runAutoArchive(NOW)).forErasure).toBe(1);
      expect((await svc.runAutoArchive(NOW)).archived).toBe(0);
      const entries = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
      expect(entries.filter((e) => e.action === "member.archived")).toHaveLength(1);
    });

    it("still never archives a staff login", async () => {
      const id = await person("staff@example.org", { endsAt: RECENTLY, role: "superadmin" });
      await request(id);
      const report = await svc.runAutoArchive(NOW);
      expect(report.archived).toBe(0);
      expect(report.skipped.staff).toBe(1);
    });
  });
});
