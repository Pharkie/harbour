import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The Registration Officer's review queue: only submitted/confirmed renewals
// appear, each with its readiness checklist; deciding moves it out of the queue.

const hasDb = await testDbAvailable();

/** Whether the mocked transport takes mail ("live") or answers as email being
 *  off does ("off"). Live unless a test says otherwise. */
let transport: "live" | "off" = "live";
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => transport === "live",
    sendEmail: async () => (transport === "off" ? { ok: false, reason: "not_configured" } : { ok: true, id: "ses_1" }),
  };
});

describe.skipIf(!hasDb)("listSubmissionsForReview (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let accr: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const officer = { id: "00000000-0000-0000-0000-0000000000aa", role: "registration_officer" as const };

  beforeAll(async () => {
    db = await getTestDb();
    accr = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    transport = "live";
  });
  afterAll(async () => resetDb());

  it("lists only submitted/confirmed renewals, and a decision removes it", async () => {
    // The officer is a real member (accreditation_reviews.officer_id FKs members).
    await db.insert(schema.members).values({ id: officer.id, email: "officer@example.com", firstName: "Reg", lastName: "Officer" });
    const [m] = await db.insert(schema.members).values({ email: "q@example.com", firstName: "Quin", lastName: "Que" }).returning();
    await db.insert(schema.accreditationSubmissions).values([
      { feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "submitted" },
      { feeAmountPennies: 5500, memberId: m!.id, year: 2023, status: "draft" }, // not yet submitted → not in the queue
      { feeAmountPennies: 5500, memberId: m!.id, year: 2022, status: "approved" }, // already decided → not in the queue
    ]);

    const queue = await accr.listSubmissionsForReview(officer);
    expect(queue.map((q) => q.year)).toEqual([2024]);
    expect(queue[0]!.memberName).toBe("Quin Que");
    // An empty submitted row is flagged incomplete (legacy/partial); a real one
    // can't reach the queue incomplete (the submit gate guarantees it).
    expect(queue[0]!.complete).toBe(false);
    expect(queue[0]!.outstanding.length).toBeGreaterThan(0);
    expect(queue[0]!.disclosures).toEqual([]);

    // Approving it takes it out of the queue.
    const sub = queue[0]!;
    const res = await accr.reviewSubmission(officer, sub.id, "approved", null);
    expect(res?.status).toBe("approved");
    expect(await accr.listSubmissionsForReview(officer)).toHaveLength(0);
  });

  it("refuses a member (no UKCP file)", async () => {
    await expect(accr.listSubmissionsForReview({ id: officer.id, role: "member" as const })).rejects.toThrow();
  });

  // docs/staff-permissions.md decision 4: the UKCP file is the
  // Registration officer's and the superadmin's. The Membership secretary
  // (`registration_admin`) still writes the rest of the record, and is refused
  // every read and every act on the file; so is the Treasurer.

  it("won't decide a renewal the member hasn't submitted (a draft)", async () => {
    await db.insert(schema.members).values({ id: officer.id, email: "officer@example.com", firstName: "Reg", lastName: "Officer" });
    const [m] = await db.insert(schema.members).values({ email: "d@example.com", firstName: "Dee", lastName: "Raft" }).returning();
    const [draft] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "draft" }).returning();

    // The per-member screen can open a draft, but approving/querying it must be a
    // no-op — you can't decide a renewal that isn't submitted.
    expect(await accr.reviewSubmission(officer, draft!.id, "approved", null)).toBeNull();
    expect(await accr.reviewSubmission(officer, draft!.id, "queried", "more please")).toBeNull();
    const [after] = await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, draft!.id));
    expect(after!.status).toBe("draft");
  });

  it("a query greets the member by first name and links to the renewal it sent back", async () => {
    await db.insert(schema.members).values({ id: officer.id, email: "officer@example.com", firstName: "Reg", lastName: "Officer" });
    const [m] = await db.insert(schema.members).values({ email: "q@example.com", firstName: "Quin", lastName: "Que" }).returning();
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "submitted" }).returning();

    await accr.reviewSubmission(officer, sub!.id, "queried", "Please attach your insurance certificate.");
    // The logged copy is the rendered email's text, button included.
    const [review] = await db.select().from(schema.accreditationReviews).where(eq(schema.accreditationReviews.submissionId, sub!.id));
    expect(review!.emailBody).toContain("Dear Quin,");
    expect(review!.emailBody).not.toContain("Quin Que");
    expect(review!.emailBody).toContain("Please update your renewal in your account and send it again.");
    expect(review!.emailBody).toContain("/account/accreditation?year=2024");
  });

  // A row on the member's timeline is an email they received. The review keeps
  // the copy for the audit trail either way.
  it("🛑 puts the decision and the receipt on the member's timeline only once each email has gone", async () => {
    await db.insert(schema.members).values({ id: officer.id, email: "officer@example.com", firstName: "Reg", lastName: "Officer" });
    const [m] = await db.insert(schema.members).values({ email: "q@example.com", firstName: "Quin", lastName: "Que" }).returning();
    const [off, on] = await db
      .insert(schema.accreditationSubmissions)
      .values([
        { feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "submitted" },
        { feeAmountPennies: 5500, memberId: m!.id, year: 2023, status: "submitted" },
      ])
      .returning();
    const timeline = async () => (await db.select({ subject: schema.memberCommunications.subject }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, m!.id))).length;

    transport = "off";
    expect((await accr.reviewSubmission(officer, off!.id, "approved", null))?.emailed).toBe(false);
    await accr.sendSubmissionReceipt(m!.id, 2024, "june");
    expect(await db.select().from(schema.accreditationReviews).where(eq(schema.accreditationReviews.submissionId, off!.id))).toHaveLength(1);
    expect(await timeline(), "nothing went, so nothing is on the timeline").toBe(0);

    transport = "live";
    expect((await accr.reviewSubmission(officer, on!.id, "approved", null))?.emailed).toBe(true);
    await accr.sendSubmissionReceipt(m!.id, 2023, "june");
    expect(await timeline()).toBe(2);
  });
  // : no reviewer approves their own renewal, signed in or through
  // a key's held batch. It waits for another reviewer.
  it("🛑 refuses a reviewer approving their own renewal, alone or in a batch", async () => {
    await db.insert(schema.members).values({ id: officer.id, email: "officer@example.com", firstName: "Reg", lastName: "Officer" });
    const [m] = await db.insert(schema.members).values({ email: "q@example.com", firstName: "Quin", lastName: "Que" }).returning();
    const [own, other] = await db
      .insert(schema.accreditationSubmissions)
      .values([
        { feeAmountPennies: 5500, memberId: officer.id, year: 2024, status: "submitted" },
        { feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "submitted" },
      ])
      .returning();
    const status = async (id: string) => (await db.select({ s: schema.accreditationSubmissions.status }).from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, id)))[0]?.s;

    await expect(accr.reviewSubmission(officer, own!.id, "approved", null)).rejects.toThrow(accr.OWN_RENEWAL_REFUSED);
    // The batch is refused whole: the other renewal is not approved either.
    await expect(accr.approveSubmissions(officer, [other!.id, own!.id])).rejects.toThrow(accr.OWN_RENEWAL_REFUSED);
    expect(await status(other!.id)).toBe("submitted");
    expect(await status(own!.id)).toBe("submitted");

    // The agent's batch refuses at the hold and names the one.
    const { assertRenewalApprovals } = await import("../../src/services/agent-wide-changes.js");
    await expect(assertRenewalApprovals(officer, { renewal_ids: [own!.id] })).rejects.toThrow(`${own!.id} is your own renewal`);

    // Another reviewer approves it.
    const secondOfficer = { id: "00000000-0000-0000-0000-0000000000bb", role: "registration_officer" as const };
    await db.insert(schema.members).values({ id: secondOfficer.id, email: "officer2@example.com", firstName: "Two", lastName: "Officer" });
    expect((await accr.reviewSubmission(secondOfficer, own!.id, "approved", null))?.status).toBe("approved");
  });
});
