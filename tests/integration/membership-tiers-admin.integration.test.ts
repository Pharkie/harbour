import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { membershipPageAbsence } from "../../src/lib/membership-tiers.js";

const hasDb = await testDbAvailable();

// People → Membership tiers (docs/membership-tiers.md). Adding a tier,
// changing a price and reordering the list each move what the Society charges
// or offers, so the gate, the slug, the order the public pages read and the
// billing guards are asserted here rather than in the island.
describe.skipIf(!hasDb)("managing membership tiers (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let tiers: typeof import("../../src/services/membership-tiers.js");
  let membership: typeof import("../../src/services/membership.js");

  const superadmin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  // The staff role that can move ONE person between tiers (`people:write`).
  // Repricing everybody is a different act, asserted as superadmin in the
  // service rather than left to a capability row that could be widened.
  const registrar = { id: "00000000-0000-0000-0000-0000000000c2", role: "registration_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    tiers = await import("../../src/services/membership-tiers.js");
    membership = await import("../../src/services/membership.js");
  });
  afterAll(async () => resetDb());

  const seedTiers = async () => {
    const [uk] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk", sortOrder: 1 })
      .returning();
    const [student] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", sortOrder: 2 })
      .returning();
    return { uk: uk!, student: student! };
  };

  /** One member, one membership, in whatever state the caller is asking about. */
  const addMember = async (o: {
    email: string;
    tierId: string;
    status: "active" | "cancelled" | "lapsed" | "pending";
    cancelAt?: Date | null;
    currentPeriodEnd?: Date | null;
    subscriptionId?: string | null;
  }) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: o.email, firstName: "Test", lastName: "Person", accreditation: "UKCP" })
      .returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: o.tierId,
      status: o.status,
      cancelAt: o.cancelAt ?? null,
      currentPeriodEnd: o.currentPeriodEnd ?? null,
      stripeSubscriptionId: o.subscriptionId ?? null,
      startedAt: new Date("2026-01-05T00:00:00Z"),
    });
    return m!;
  };

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: superadmin.id, email: "super@example.com", firstName: "Su", lastName: "Per" },
      { id: registrar.id, email: "reg@example.com", firstName: "Reg", lastName: "Istrar" },
    ]);
  });

  it("refuses a registrar, who can move one person, every write to the tiers themselves", async () => {
    const { uk, student } = await seedTiers();
    await expect(tiers.createTier(registrar, { name: "Concession", pricePennies: 2000, billingInterval: "year" })).rejects.toThrow(/superadmin/i);
    await expect(tiers.updateTier(registrar, uk.id, { pricePennies: 1 })).rejects.toThrow(/superadmin/i);
    await expect(tiers.reorderTiers(registrar, [student.id, uk.id])).rejects.toThrow(/superadmin/i);
    const after = await tiers.listAdminTiers(superadmin);
    expect(after.map((t) => [t.slug, t.pricePennies])).toEqual([
      ["uk-member", 5000],
      ["student", 3500],
    ]);
  });

  describe("adding one", () => {
    it("derives the slug from the name and refuses a second tier with it", async () => {
      await seedTiers();
      const made = await tiers.createTier(superadmin, { name: "Concessionary member", pricePennies: 2000, billingInterval: "year" });
      expect(made.slug).toBe("concessionary-member");

      // A different NAME that derives the same slug: the uniqueness is on the
      // slug, and the screen generates it.
      await expect(tiers.createTier(superadmin, { name: "Concessionary  Member!", pricePennies: 2500, billingInterval: "year" })).rejects.toThrow(
        /already uses the slug/i,
      );
      expect(await db.$count(schema.membershipTiers)).toBe(3);
    });

    it("creates a £0 tier as a real row, and it is not joinable without an interval", async () => {
      const life = await tiers.createTier(superadmin, { name: "Life member", pricePennies: 0, billingInterval: null });
      expect(life.pricePennies).toBe(0);
      // Granted, not sold: no interval, so nobody can buy it.
      expect(life.joinable).toBe(false);
    });

    it("refuses a nameless tier and a price that is certainly a typo", async () => {
      await expect(tiers.createTier(superadmin, { name: "   ", pricePennies: 5000, billingInterval: "year" })).rejects.toThrow(/name/i);
      await expect(tiers.createTier(superadmin, { name: "Silly", pricePennies: 5_000_000, billingInterval: "year" })).rejects.toThrow(/£10,000/);
      expect(await db.$count(schema.membershipTiers)).toBe(0);
    });
  });

  describe("editing one", () => {
    it("changes the price and the name, and stops naming a Price at the old amount", async () => {
      const { uk } = await seedTiers();
      const after = await tiers.updateTier(superadmin, uk.id, { name: "UK membership", pricePennies: 5500 });
      expect(after.name).toBe("UK membership");
      expect(after.pricePennies).toBe(5500);
      // Harbour creates and replaces the Stripe Price itself, and a changed
      // AMOUNT clears the column in the same UPDATE. Otherwise, with Stripe
      // dormant, the row would keep an id that charges £50 while the tier says
      // £55, and a join would charge the old amount. `startJoin` refuses
      // `payments_not_live` until the new Price exists.
      expect(after.stripePriceId).toBeNull();

      const [row] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, uk.id));
      expect(row!.pricePennies).toBe(5500);
      expect(row!.stripePriceId).toBeNull();
    });

    it("leaves the Stripe Price id alone when the price did not move", async () => {
      // A rename changes nothing anybody is charged, so the Price stays. The
      // clearing above is keyed on the AMOUNT changing.
      const { uk } = await seedTiers();
      const after = await tiers.updateTier(superadmin, uk.id, { name: "UK membership" });
      expect(after.stripePriceId).toBe("price_uk");
    });

    it("freezes the slug once anybody has been on the tier", async () => {
      const { uk, student } = await seedTiers();
      // Nothing points at Student yet, so its slug is still a draft.
      expect((await tiers.listAdminTiers(superadmin)).find((t) => t.id === student.id)!.slugEditable).toBe(true);
      expect((await tiers.updateTier(superadmin, student.id, { slug: "student-member" })).slug).toBe("student-member");

      // UK has a member, so its slug is an id other things are built on:
      // `/join?tier=…`, saved views and the CSV exports.
      await addMember({ email: "uma@example.com", tierId: uk.id, status: "active" });
      await expect(tiers.updateTier(superadmin, uk.id, { slug: "uk-membership" })).rejects.toThrow(/fixed/i);
      expect((await tiers.listAdminTiers(superadmin)).find((t) => t.id === uk.id)!.slugEditable).toBe(false);

      // Everything else about it still edits.
      expect((await tiers.updateTier(superadmin, uk.id, { name: "UK member (2027)" })).name).toBe("UK member (2027)");
    });

    it("counts who is still on the old Stripe Price, for the fact the edit form states", async () => {
      // Stripe Prices are immutable, so changing the number moves what Harbour
      // QUOTES and not what a subscription is billed (decision 8). A member with
      // no subscription is on no Price and is simply quoted the new one.
      const { uk } = await seedTiers();
      await addMember({ email: "sub@example.com", tierId: uk.id, status: "active", subscriptionId: "sub_1" });
      await addMember({ email: "manual@example.com", tierId: uk.id, status: "active", subscriptionId: null });

      const before = (await tiers.listAdminTiers(superadmin)).find((t) => t.id === uk.id)!;
      expect(before.memberCount).toBe(2);
      expect(before.stripeSubscriberCount).toBe(1);
    });
  });

  /**
   * 🛑 A TIER MAY NOT STOP BILLING WHILE SOMEBODY IS ON A SUBSCRIPTION.
   *
   * Making a tier free retires its Stripe Price, and Stripe goes on billing
   * every subscription already created against a deactivated Price: the
   * members would be charged the old amount every year for a tier Harbour shows
   * as Free, and `tierNeverExpires` would exempt it from lapsing. Asserted on
   * the service, because `PATCH /api/membership-tiers/:id` reaches it with two
   * fields.
   */
  describe("taking a tier's price away", () => {
    it("refuses £0 while somebody holds a subscription, naming the count and the way out", async () => {
      const { uk } = await seedTiers();
      await addMember({ email: "sub@example.com", tierId: uk.id, status: "active", subscriptionId: "sub_1" });
      await addMember({ email: "sub2@example.com", tierId: uk.id, status: "active", subscriptionId: "sub_2" });

      await expect(tiers.updateTier(superadmin, uk.id, { pricePennies: 0 })).rejects.toThrow(
        "UK member has 2 members with a subscription, and Stripe would go on charging them the old price. Move them to another tier first.",
      );
      // Nothing was written on the way to the refusal: the row still bills.
      const after = (await tiers.listAdminTiers(superadmin)).find((t) => t.id === uk.id)!;
      expect(after.pricePennies).toBe(5000);
      expect(after.stripePriceId).toBe("price_uk");
    });

    it("refuses the OTHER way of stopping the billing — switching the tier to granted", async () => {
      // The patch sends `billingInterval: null`. Only `"billingInterval" in
      // values` tells "not in this patch" from "somebody chose null"; a `??`
      // would read back the interval the tier still has and let it through.
      const { uk } = await seedTiers();
      await addMember({ email: "sub@example.com", tierId: uk.id, status: "active", subscriptionId: "sub_1" });
      await expect(tiers.updateTier(superadmin, uk.id, { billingInterval: null })).rejects.toThrow(/Move them to another tier first/);
      expect((await tiers.listAdminTiers(superadmin)).find((t) => t.id === uk.id)!.billingInterval).toBe("year");
    });

    it("allows £0 when nobody is billed — which is the beta, and every tier on it", async () => {
      // Members without subscriptions are on no Price: they are quoted the new
      // one and nothing charges them.
      const { uk } = await seedTiers();
      await addMember({ email: "manual@example.com", tierId: uk.id, status: "active", subscriptionId: null });

      const free = await tiers.updateTier(superadmin, uk.id, { pricePennies: 0 });
      expect(free.pricePennies).toBe(0);
      // The Price id goes with the price it named.
      expect(free.stripePriceId).toBeNull();
    });

    it("says nothing about the people on a tier whose price merely CHANGES", async () => {
      // A price move is allowed with subscribers (decision 8); only stopping the
      // billing altogether is refused.
      const { uk } = await seedTiers();
      await addMember({ email: "sub@example.com", tierId: uk.id, status: "active", subscriptionId: "sub_1" });
      expect((await tiers.updateTier(superadmin, uk.id, { pricePennies: 6000 })).pricePennies).toBe(6000);
    });
  });

  describe("the member count", () => {
    it("uses the shared predicate: a paid-through cancelled member counts, a lapsed one does not", async () => {
      // Through `liveMembership(now)`: somebody who switches auto-renewal off
      // reads `cancelled` and is a member until their paid period ends, and
      // this is the number archiving a tier has to move.
      const { uk } = await seedTiers();
      const now = new Date("2026-06-01T00:00:00Z");
      await addMember({ email: "active@example.com", tierId: uk.id, status: "active" });
      await addMember({ email: "paidthrough@example.com", tierId: uk.id, status: "cancelled", cancelAt: new Date("2026-11-01T00:00:00Z") });
      // Cancelled and the paid-for period is over: not a member.
      await addMember({ email: "gone@example.com", tierId: uk.id, status: "cancelled", cancelAt: new Date("2026-02-01T00:00:00Z") });
      await addMember({ email: "lapsed@example.com", tierId: uk.id, status: "lapsed" });
      // A join whose first payment never landed is not a membership.
      await addMember({ email: "pending@example.com", tierId: uk.id, status: "pending" });

      const row = (await tiers.listAdminTiers(superadmin, { now })).find((t) => t.id === uk.id)!;
      expect(row.memberCount).toBe(2);
    });
  });

  describe("the order", () => {
    it("persists, and listTierOptions and /join both follow it", async () => {
      const { uk, student } = await seedTiers();
      // Cheapest, so a price-ascending list would put it first.
      const cheap = await tiers.createTier(superadmin, { name: "Concession", pricePennies: 500, billingInterval: "year" });

      await tiers.reorderTiers(superadmin, [student.id, cheap.id, uk.id]);

      expect((await tiers.listAdminTiers(superadmin)).map((t) => t.slug)).toEqual(["student", "concession", "uk-member"]);
      // The vocabulary every other screen reads: the People facet and the
      // pickers order themselves by `sort_order`, not by price.
      const options = await membership.listTierOptions();
      expect(options.map((t) => t.slug)).toEqual(["student", "concession", "uk-member"]);
      expect(options.map((t) => t.sort)).toEqual([0, 1, 2]);
      // And the public pages, which filter this same list.
      expect((await membership.listJoinableTiers()).map((t) => t.slug)).toEqual(["student", "concession", "uk-member"]);
    });

    it("refuses a partial order rather than guessing where the rest go", async () => {
      const { uk } = await seedTiers();
      await expect(tiers.reorderTiers(superadmin, [uk.id])).rejects.toThrow(/missing a tier/i);
      await expect(tiers.reorderTiers(superadmin, [uk.id, uk.id])).rejects.toThrow(/twice/i);
      expect((await tiers.listAdminTiers(superadmin)).map((t) => t.slug)).toEqual(["uk-member", "student"]);
    });
  });

  describe("what can be joined", () => {
    it("a tier taken off sale, and an archived one, disappear from /join and refuse a hand-made POST", async () => {
      const { uk, student } = await seedTiers();
      await db.update(schema.membershipTiers).set({ stripePriceId: "price_student" }).where(eq(schema.membershipTiers.id, student.id));
      expect((await membership.listJoinableTiers()).map((t) => t.slug)).toEqual(["uk-member", "student"]);

      // `public_joinable` off is the concessionary case: the office grants it
      // and nobody can buy it, while `active` stays on.
      await tiers.updateTier(superadmin, student.id, { publicJoinable: false });
      expect((await membership.listJoinableTiers()).map((t) => t.slug)).toEqual(["uk-member"]);
      expect(await membership.startJoin(null, { tierSlug: "student" }, { baseUrl: "https://x" })).toEqual({ ok: false, reason: "bad_tier" });

      // Archived takes no new joins. The column is set directly because this is
      // about what `archived_at` means to `listJoinableTiers` and `startJoin`;
      // the archive action (services/tier-archive.ts) refuses a tier with
      // members on it.
      await db.update(schema.membershipTiers).set({ archivedAt: new Date() }).where(eq(schema.membershipTiers.id, uk.id));
      expect(await membership.listJoinableTiers()).toEqual([]);
      expect(await membership.startJoin(null, { tierSlug: "uk-member" }, { baseUrl: "https://x" })).toEqual({ ok: false, reason: "bad_tier" });

      // Both stay in the vocabulary, because members sit on them.
      expect((await tiers.listAdminTiers(superadmin)).map((t) => t.slug)).toEqual(["uk-member", "student"]);
      expect((await membership.listTierOptions()).map((t) => t.slug)).toEqual(["uk-member", "student"]);
    });

    it("a tier with no Stripe Price is offered but cannot be paid for", async () => {
      // `listJoinableTiers` does not filter on the Price id, so /membership and
      // /join are not emptied while Stripe is dormant. What must not happen is
      // the join going through for a payment nothing attempted, so `startJoin`
      // refuses it with the reason it gives when the keys are missing.
      const { student } = await seedTiers();
      expect(student.stripePriceId).toBeNull();
      expect((await membership.listJoinableTiers()).map((t) => t.slug)).toContain("student");
      expect(await membership.startJoin(null, { tierSlug: "student" }, { baseUrl: "https://x" })).toEqual({ ok: false, reason: "payments_not_live" });

      // What the screen reads to draw its line: joinable, and no Price.
      const row = (await tiers.listAdminTiers(superadmin)).find((t) => t.id === student.id)!;
      expect(row.joinable).toBe(true);
      expect(row.stripePriceId).toBeNull();
    });
  });

  // What the public /membership page draws: a card per featured, joinable tier,
  // in the office's order, so archiving a tier takes its card away.
  describe("what the Membership page draws", () => {
    /** Feature a tier, the way the tick-box on the tiers screen does. */
    const feature = async (id: string, on = true) => tiers.updateTier(superadmin, id, { featuredOnMembershipPage: on });

    it("draws the featured, joinable tiers and nothing else, in the office's order", async () => {
      const { uk, student } = await seedTiers();
      // Joinable and not featured: buyable at a link the office hands out, not
      // one of the rates the page leads on.
      const quiet = await tiers.createTier(superadmin, { name: "Affiliate", pricePennies: 1500, billingInterval: "year" });
      // Granted, never sold, and featured anyway: the tick alone is not enough.
      const granted = await tiers.createTier(superadmin, { name: "Life member", pricePennies: 0, billingInterval: null, featuredOnMembershipPage: true });

      // Nothing is featured until somebody says so.
      expect(await membership.listMembershipPageTiers()).toEqual([]);
      expect(quiet.featuredOnMembershipPage).toBe(false);

      await feature(uk.id);
      await feature(student.id);
      expect((await membership.listMembershipPageTiers()).map((t) => t.slug)).toEqual(["uk-member", "student"]);
      expect(granted.featuredOnMembershipPage).toBe(true);

      // The order is `sort_order`, the one the ↑/↓ arrows write, not price.
      await tiers.reorderTiers(superadmin, [student.id, quiet.id, uk.id, granted.id]);
      expect((await membership.listMembershipPageTiers()).map((t) => t.slug)).toEqual(["student", "uk-member"]);
    });

    it("takes an archived tier's card away, and leaves the people on it alone", async () => {
      const { uk, student } = await seedTiers();
      await feature(uk.id);
      await feature(student.id);
      const onUk = await addMember({ email: "still-uk@example.com", tierId: uk.id, status: "active" });
      expect((await membership.listMembershipPageTiers()).map((t) => t.slug)).toEqual(["uk-member", "student"]);

      // The column, set directly, as in the joinability test above.
      await db.update(schema.membershipTiers).set({ archivedAt: new Date() }).where(eq(schema.membershipTiers.id, uk.id));

      // The card goes, and nobody has to untick anything.
      expect((await membership.listMembershipPageTiers()).map((t) => t.slug)).toEqual(["student"]);

      // The tier keeps the tick, so bringing it back brings the card back.
      const row = (await tiers.listAdminTiers(superadmin)).find((t) => t.id === uk.id)!;
      expect(row.featuredOnMembershipPage).toBe(true);
      // And the screen says why it is not on the page.
      expect(membershipPageAbsence(row)).toBe("Not on the Membership page — archived.");

      // The member stays where they were: moving them is a separate act.
      const [held] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, onUk.id));
      expect(held!.tierId).toBe(uk.id);
      expect(held!.status).toBe("active");
    });

    it("keeps a card without a Stripe Price while Stripe is dormant, and drops it when keys are live", async () => {
      // Both halves: while Stripe is dormant no tier needs a Price id, so
      // filtering on one would empty /membership; once keys are live, a tier
      // with no Price is one `startJoin` refuses, so its card would dead-end.
      const { uk, student } = await seedTiers();
      await feature(uk.id);
      await feature(student.id);
      expect(student.stripePriceId).toBeNull();
      expect(uk.stripePriceId).toBe("price_uk");

      expect((await membership.listMembershipPageTiers({ stripeLive: false })).map((t) => t.slug)).toEqual(["uk-member", "student"]);
      expect((await membership.listMembershipPageTiers({ stripeLive: true })).map((t) => t.slug)).toEqual(["uk-member"]);

      // The card is still there today, so the screen gives no absence reason.
      const row = (await tiers.listAdminTiers(superadmin)).find((t) => t.id === student.id)!;
      expect(membershipPageAbsence(row)).toBeNull();
    });
  });

  /**
   * "Included in Find a therapist" and "Asks each year whether the member is
   * still training" are a tier's own flags. services/directory-eligibility.ts
   * applies the first (tests/integration/directory-tier-listing.integration.test.ts);
   * what belongs here is the flags round-tripping and the log.
   */
  describe("a tier's listing and still-training flags", () => {
    it("round-trips the listing flag, and a new tier carries a listing unless told otherwise", async () => {
      const { uk } = await seedTiers();
      expect((await tiers.listAdminTiers(superadmin)).every((t) => t.directoryListingIncluded)).toBe(true);

      const off = await tiers.updateTier(superadmin, uk.id, { directoryListingIncluded: false });
      expect(off.directoryListingIncluded).toBe(false);

      // The default points the opposite way from "featured" and "asks still
      // training": a listing is what ordinary membership carries, and the tier
      // that withholds one is the exception.
      const made = await tiers.createTier(superadmin, { name: "Affiliate", pricePennies: 1500, billingInterval: "year" });
      expect(made.directoryListingIncluded).toBe(true);
      expect(made.featuredOnMembershipPage).toBe(false);

      const explicit = await tiers.createTier(superadmin, { name: "Trainee", pricePennies: 1000, billingInterval: "year", directoryListingIncluded: false });
      expect(explicit.directoryListingIncluded).toBe(false);
    });

    it("round-trips the still-training flag, which a new tier does not carry", async () => {
      // The flag decides who is asked at renewal (services/renewal-reminders.ts),
      // so the office must be able to switch it on for a new tier and off again.
      const made = await tiers.createTier(superadmin, { name: "Trainee", pricePennies: 1000, billingInterval: "year" });
      expect(made.asksStillTraining).toBe(false);
      expect((await tiers.updateTier(superadmin, made.id, { asksStillTraining: true })).asksStillTraining).toBe(true);
      expect((await tiers.listAdminTiers(superadmin)).find((t) => t.id === made.id)!.asksStillTraining).toBe(true);
      expect((await tiers.updateTier(superadmin, made.id, { asksStillTraining: false })).asksStillTraining).toBe(false);
    });

    it("records the flip and how many listings it moved, because nothing else will", async () => {
      const { uk } = await seedTiers();
      const listed = await addMember({ email: "listed@example.com", tierId: uk.id, status: "active" });
      await db.update(schema.members).set({ directoryOptIn: true }).where(eq(schema.members.id, listed.id));

      await tiers.updateTier(superadmin, uk.id, { directoryListingIncluded: false });
      const [entry] = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, "membership.tier_updated"));
      expect(entry!.detail).toMatchObject({ directoryListingIncluded: false, listedMembersAffected: 1 });

      // Nothing changes on the member: the predicate reads the tier live, and
      // their own answer puts them straight back when the box is re-ticked.
      const [after] = await db.select({ optIn: schema.members.directoryOptIn }).from(schema.members).where(eq(schema.members.id, listed.id));
      expect(after!.optIn).toBe(true);
    });
  });
});
