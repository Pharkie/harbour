import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * WHAT "MEMBER" MEANS: an active, paying, current member. Not "do they have a
 * login", not "did they used to be a member", not "have they ever had a
 * membership". Lapsed does not count; archived and erased do not count.
 *
 * Every case below is a person who HAS AN ACCOUNT and is not a member. Staff
 * pass every gate by role and an active member passes by holding a
 * membership, so a signed-in non-member is the fixture that tests the gates.
 */
describe.skipIf(!hasDb)("what counts as a member (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let check: typeof import("../../src/services/membership-check.js");
  let tierId: string;

  const ACTIVE = "00000000-0000-0000-0000-00000000c001";
  const LAPSED = "00000000-0000-0000-0000-00000000c002";
  const CANCELLED = "00000000-0000-0000-0000-00000000c003";
  const PENDING = "00000000-0000-0000-0000-00000000c004";
  const ARCHIVED = "00000000-0000-0000-0000-00000000c005";
  const ERASED = "00000000-0000-0000-0000-00000000c006";
  const NEVER = "00000000-0000-0000-0000-00000000c007";
  // 🛑 THE THREE SHAPES A `cancelled` ROW COMES IN (paid-through counts).
  // `CANCELLED` above is the fourth — no dates at all.
  const PAID_THROUGH = "00000000-0000-0000-0000-00000000c008"; // cancel_at in the future
  const CANCEL_PASSED = "00000000-0000-0000-0000-00000000c009"; // cancel_at in the past
  const PERIOD_ONLY = "00000000-0000-0000-0000-00000000c00a"; // no cancel_at, period still running

  const YEAR_AHEAD = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  const YEAR_AGO = new Date(Date.now() - 365 * 24 * 3600 * 1000);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    check = await import("../../src/services/membership-check.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: ACTIVE, email: "active@example.com", firstName: "Ada", lastName: "Active" },
      { id: LAPSED, email: "lapsed@example.com", firstName: "Len", lastName: "Lapsed" },
      { id: CANCELLED, email: "cancelled@example.com", firstName: "Cass", lastName: "Cancelled" },
      { id: PENDING, email: "pending@example.com", firstName: "Pat", lastName: "Pending" },
      // Archived: a filing state, NOT an erasure. The record is complete and
      // findable by staff; the person is out of the directory and every mailing.
      { id: ARCHIVED, email: "archived@example.com", firstName: "Arch", lastName: "Ived", filingState: "archived", archivedAt: new Date() },
      // The only way `deleted_at` is ever written: the losing side of a merge
      // (services/member-merge.ts). A real erasure hard-deletes the row.
      { id: ERASED, email: "erased@example.com", firstName: "Eve", lastName: "Rased", deletedAt: new Date() },
      { id: NEVER, email: "never@example.com", firstName: "Nev", lastName: "Er", filingState: "contact" },
      { id: PAID_THROUGH, email: "paidthrough@example.com", firstName: "Pia", lastName: "Through" },
      { id: CANCEL_PASSED, email: "cancelpassed@example.com", firstName: "Cal", lastName: "Passed" },
      { id: PERIOD_ONLY, email: "periodonly@example.com", firstName: "Per", lastName: "Only" },
    ]);
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "membership-check-test", name: "Full", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
    await db.insert(schema.memberships).values([
      { memberId: ACTIVE, tierId, status: "active" },
      { memberId: LAPSED, tierId, status: "lapsed" },
      { memberId: CANCELLED, tierId, status: "cancelled" },
      { memberId: PENDING, tierId, status: "pending" },
      // 🛑 THE TWO CASES A ROW ALONE GETS WRONG. Both hold an `active` membership
      // row, so a gate that admitted on the strength of that row alone would let
      // them in.
      { memberId: ARCHIVED, tierId, status: "active" },
      { memberId: ERASED, tierId, status: "active" },
      // Turning auto-renewal off in month two of twelve: Stripe writes
      // `cancelled` NOW and `cancel_at` = the end of what was already bought.
      { memberId: PAID_THROUGH, tierId, status: "cancelled", cancelAt: YEAR_AHEAD, currentPeriodEnd: YEAR_AHEAD },
      // The same person a year later. What they bought has run out.
      { memberId: CANCEL_PASSED, tierId, status: "cancelled", cancelAt: YEAR_AGO, currentPeriodEnd: YEAR_AGO },
      // A cancellation with no `cancel_at` — a manual/honorary membership ended
      // by staff, or an import. The period is the only date, so it decides.
      { memberId: PERIOD_ONLY, tierId, status: "cancelled", currentPeriodEnd: YEAR_AHEAD },
    ]);
  });

  it("an active membership is the whole test", async () => {
    expect(await check.isCurrentMember({ id: ACTIVE, role: "member" })).toBe(true);
  });

  it("lapsed does not count", async () => {
    expect(await check.isCurrentMember({ id: LAPSED, role: "member" })).toBe(false);
  });

  /**
   * 🛑 WHAT `cancelled` MEANS: paid-through counts. A member who turns off
   * auto-renew remains a member until the date they have already paid for.
   *
   * `cancelled` is the state of the MANDATE, not of the membership, and Stripe
   * writes it the moment the member clicks — with `cancel_at` set months into
   * the future (see the `cancel_membership` settlement in services/stripe.ts).
   * Reading the status alone would throw somebody out of the journal, the
   * archive, the recordings, the members' ticket rate and their directory
   * listing on the day they said "don't bill me again", with up to eleven
   * months left on what they had bought.
   *
   * Four cases, because the row has three dateable shapes and each is a
   * different way of getting this wrong.
   */
  describe("cancelled: the date decides, not the status", () => {
    it("cancel_at in the FUTURE is a member", async () => {
      expect(await check.isCurrentMember({ id: PAID_THROUGH, role: "member" })).toBe(true);
    });

    it("cancel_at in the PAST is not", async () => {
      expect(await check.isCurrentMember({ id: CANCEL_PASSED, role: "member" })).toBe(false);
    });

    it("no cancel_at falls back to current_period_end", async () => {
      expect(await check.isCurrentMember({ id: PERIOD_ONLY, role: "member" })).toBe(true);
    });

    // Both dates null. Nothing says what was paid for, so nothing is given
    // away — the one case where the absence of data is not read in the member's
    // favour, because it would hand out content on a missing column.
    it("cancelled with NO dates at all is not", async () => {
      expect(await check.isCurrentMember({ id: CANCELLED, role: "member" })).toBe(false);
    });

    it("active is a member whatever the dates say", async () => {
      expect(await check.isCurrentMember({ id: ACTIVE, role: "member" })).toBe(true);
    });

    // The batch form is the same predicate with the id moved from `=` to `in`,
    // and this is the assertion that keeps it that way: the door list and the
    // journal paywall must not answer differently about one person.
    it("the batch form agrees with the single one, case for case", async () => {
      const ids = await check.currentMemberIds([ACTIVE, CANCELLED, PAID_THROUGH, CANCEL_PASSED, PERIOD_ONLY, LAPSED, PENDING, ARCHIVED, ERASED]);
      expect([...ids].sort()).toEqual([ACTIVE, PAID_THROUGH, PERIOD_ONLY].sort());
    });

    // Archived and erased are excluded whatever the membership row says.
    // Asserted against a PAID-THROUGH row because that is the combination where
    // the membership clause says yes.
    it("paid-through does not rescue an archived or erased record", async () => {
      await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, PAID_THROUGH));
      expect(await check.isCurrentMember({ id: PAID_THROUGH, role: "member" })).toBe(false);
      await db.update(schema.members).set({ filingState: "member", deletedAt: new Date() }).where(eq(schema.members.id, PAID_THROUGH));
      expect(await check.isCurrentMember({ id: PAID_THROUGH, role: "member" })).toBe(false);
    });

    // `now` is an argument, not `now()` in the SQL, so a caller reconciling "as
    // of" some instant gets that instant's answer. The reconciler depends on it.
    it("answers as of the instant it is given", async () => {
      const twoYearsOn = new Date(Date.now() + 2 * 365 * 24 * 3600 * 1000);
      expect(await check.hasCurrentMembership(PAID_THROUGH)).toBe(true);
      expect(await check.hasCurrentMembership(PAID_THROUGH, twoYearsOn)).toBe(false);
    });

    // 🛑 THE SOCIETY'S OWN HEADLINE FIGURE, on the public About page. It counted
    // `status = 'active'`, so it shed every member who had switched auto-renewal
    // off, on the day they clicked — understating the membership by however many
    // people are running out their year. Asserted through the real function
    // because the fixture above is the whole population: three of these nine
    // people are members, and each of the other six is a different way of not
    // being one.
    it("the public member count is the same population", async () => {
      const members_ = await import("../../src/services/members.js");
      expect(await members_.activeMemberCount()).toBe(3); // ACTIVE + PAID_THROUGH + PERIOD_ONLY
    });

    // 🛑 The Reports card used to count live membership ROWS (archived and
    // erased people included), so it read above People.
    it("the Reports card says the same number", async () => {
      const reports = await import("../../src/services/reports.js");
      const t = await reports.membershipBreakdown(new Date());
      expect(t.stats?.find((s) => s.label === "Active members")?.value).toBe(3);
    });
  });

  it("pending does not count — a join whose first payment has not landed", async () => {
    expect(await check.isCurrentMember({ id: PENDING, role: "member" })).toBe(false);
  });

  it("ARCHIVED does not count, even holding an active membership row", async () => {
    expect(await check.isCurrentMember({ id: ARCHIVED, role: "member" })).toBe(false);
  });

  it("ERASED does not count, even holding an active membership row", async () => {
    expect(await check.isCurrentMember({ id: ERASED, role: "member" })).toBe(false);
  });

  it("having an account is not being a member", async () => {
    expect(await check.isCurrentMember({ id: NEVER, role: "member" })).toBe(false);
  });

  it("signed out is not a member", async () => {
    expect(await check.isCurrentMember(null)).toBe(false);
    expect(await check.isCurrentMember({ role: "member" })).toBe(false);
  });

  // 🛑 "Price follows membership, not role." A staff
  // account is an administrative privilege, not a paid subscription. Staff still
  // READ gated content by role — each gate applies its own roleCan() first — but
  // the predicate itself must give them nothing, or every price in the product
  // silently inherits the role answer.
  it("a staff role buys no membership", async () => {
    const staff = "00000000-0000-0000-0000-00000000c0ff";
    await db.insert(schema.members).values({ id: staff, email: "boss@example.com", firstName: "Su", lastName: "Peradmin" });
    expect(await check.isCurrentMember({ id: staff, role: "superadmin" })).toBe(false);
  });

  // The gates that once each carried their own copy of the query. Asserted through
  // the real services, so this fails if one of them is rewired to something else
  // that happens to look right.
  describe("the gates agree with it", () => {
    it("the members-only archive refuses a lapsed member and an archived one", async () => {
      const media = await import("../../src/services/site-media.js");
      expect(await media.canReadMembersOnly({ id: ACTIVE, role: "member" })).toBe(true);
      expect(await media.canReadMembersOnly({ id: LAPSED, role: "member" })).toBe(false);
      expect(await media.canReadMembersOnly({ id: ARCHIVED, role: "member" })).toBe(false);
    });

    it("the journal paywall refuses a lapsed member and an archived one", async () => {
      const journal = await import("../../src/services/journal.js");
      expect(await journal.hasReadAccess({ id: ACTIVE, role: "member" }, null, null)).toBe(true);
      expect(await journal.hasReadAccess({ id: LAPSED, role: "member" }, null, null)).toBe(false);
      expect(await journal.hasReadAccess({ id: ARCHIVED, role: "member" }, null, null)).toBe(false);
    });

    it("the recordings gate refuses a lapsed member and an archived one", async () => {
      const rec = await import("../../src/services/event-recordings.js");
      expect((await rec.recordingRightsFor({ id: ACTIVE, role: "member" })).member).toBe(true);
      expect((await rec.recordingRightsFor({ id: LAPSED, role: "member" })).member).toBe(false);
      expect((await rec.recordingRightsFor({ id: ARCHIVED, role: "member" })).member).toBe(false);
    });
  });

  // A1. `canSignIn` was written, documented in three places as enforced, and
  // called by nothing. These are the two paths it has to be on.
  describe("an archived record cannot sign in", () => {
    let auth: typeof import("../../src/services/auth.js");
    beforeEach(async () => {
      auth = await import("../../src/services/auth.js");
    });

    it("refuses the password even when it is correct", async () => {
      const { hashPassword } = auth;
      await db.insert(schema.authCredentials).values([
        { memberId: ARCHIVED, type: "password", hashedPassword: hashPassword("harbour-archived") },
        { memberId: ACTIVE, type: "password", hashedPassword: hashPassword("harbour-active") },
      ]);
      // The control: the same code path, the same password shape, a record that
      // is merely filed as a member. Without this the test would pass if
      // findLoginMember were broken outright.
      expect(await auth.findLoginMember("active@example.com", "harbour-active")).not.toBeNull();
      expect(await auth.findLoginMember("archived@example.com", "harbour-archived")).toBeNull();
    });

    it("ends a session that is already live", async () => {
      // Archived AFTER signing in — the case deleting sessions at archive time
      // would cover and a re-archive by another route would miss.
      const { token } = await auth.createSession(ARCHIVED);
      expect(await auth.validateSessionToken(token)).toBeNull();
      const live = await auth.createSession(ACTIVE);
      expect(await auth.validateSessionToken(live.token)).not.toBeNull();
    });
  });

  /**
   * A2, tested BY THE ROUTE THAT CREATES THE STATE.
   *
   * 🛑 Hand-inserting an archived person with an active membership proves the
   * predicate and nothing else — the rows above already do that. What has to be
   * proved here is the INVARIANT: that the pair cannot come into existence. So
   * these drive `applySettlement`, the real webhook writer, against a member
   * archived while their Stripe subscription was never cancelled. That is the
   * only route by which archived+active is reachable, and it is the one a
   * proof-by-insertion would have missed.
   */
  describe("a Stripe payment cannot re-member an archived person", () => {
    let stripe: typeof import("../../src/services/stripe.js");
    const SUB = "sub_archived_mandate";

    beforeEach(async () => {
      stripe = await import("../../src/services/stripe.js");
      // The archived person's membership as it really would be: lapsed two years
      // ago, filed away, and still carrying the subscription nobody cancelled.
      await db
        .update(schema.memberships)
        .set({ status: "lapsed", stripeSubscriptionId: SUB })
        .where(eq(schema.memberships.memberId, ARCHIVED));
    });

    it("refuses a renewal charge and leaves the membership lapsed", async () => {
      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: SUB,
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_late",
        billingReason: "subscription_cycle",
        amountPaidPennies: 12000,
      });
      expect(res.changed).toBe(0);
      const [row] = await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, ARCHIVED));
      expect(row?.status).toBe("lapsed");
      // And the gates agree, which is the point of the whole exercise.
      expect(await check.isCurrentMember({ id: ARCHIVED, role: "member" })).toBe(false);
    });

    it("refuses an activation and a resume by the same route", async () => {
      // `rejoinMemberId: null` is the whole point of this line: this is the
      // stale mandate, not somebody rejoining, and it must still be refused
      // after self-serve rejoin exists. The marked case has its own test in
      // rejoin.integration.test.ts.
      const act = await stripe.applySettlement({ kind: "activate_membership", subscriptionId: SUB, customerId: "cus_x", memberId: ARCHIVED, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false });
      expect(act.changed).toBe(0);
      const res = await stripe.applySettlement({ kind: "resume_membership", subscriptionId: SUB });
      expect(res.changed).toBe(0);
      const [row] = await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, ARCHIVED));
      expect(row?.status).toBe("lapsed");
    });

    it("says so in Activity, because a refused payment needs a human", async () => {
      await stripe.applySettlement({ kind: "renew_membership", subscriptionId: SUB, currentPeriodEnd: null, invoiceId: "in_late", billingReason: "subscription_cycle", amountPaidPennies: 12000 });
      const rows = await db
        .select({ action: schema.auditLog.action, subjectId: schema.auditLog.subjectId, subjectLabel: schema.auditLog.subjectLabel })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, "membership.archived_payment"));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.subjectId).toBe(ARCHIVED);
      // The NAME as well as the id: `audit_log.subject_id` is `on delete set
      // null`, so erasing this person later would otherwise leave an entry
      // saying a payment was refused for nobody.
      expect(rows[0]?.subjectLabel).toBe("Arch Ived");
    });

    // The control that makes the three above mean something: the SAME settlement,
    // on a member who is merely lapsed rather than archived, must still renew.
    // 🛑 A guard that refused everything would pass every test above and break
    // every renewal in production, which is the failure worth more than the bug.
    it("still renews a lapsed member who was never archived", async () => {
      await db.update(schema.memberships).set({ stripeSubscriptionId: "sub_ordinary" }).where(eq(schema.memberships.memberId, LAPSED));
      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_ordinary",
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_ok",
        billingReason: "subscription_cycle",
        amountPaidPennies: 12000,
      });
      expect(res.changed).toBe(1);
      expect(await check.isCurrentMember({ id: LAPSED, role: "member" })).toBe(true);
    });
  });
});
