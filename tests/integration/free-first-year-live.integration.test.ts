import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A FREE FIRST YEAR, WITH THE KEYS LIVE — the sibling of
 * `free-first-year.integration.test.ts`, and deliberately not part of it.
 *
 * 🛑 THAT FILE'S DORMANCY IS ITS ASSERTION (see its header): the whole argument
 * for the card-less model is that a join owing nothing needs no payment
 * processor, so a key stubbed in the same file would leak into the tests that
 * prove it. Hence a second file rather than a second describe block.
 *
 * 🛑 AND `services/free-year.ts` IS NOT WHAT CHANGES. It has no Stripe
 * dependence at all; nothing in the application, the confirmation link or the
 * secretary's approval moves when keys land. What moves is UPSTREAM, in
 * `startJoin`, and it is the NEIGHBOURS of the free year rather than the free
 * year itself:
 *
 *   * a FIRST-TIME joiner on a free-period tier is unchanged — still an
 *     application, still no Checkout, and this file says so rather than
 *     assuming it;
 *   * a NON-first-time joiner on that same tier stops being refused
 *     `payments_not_live` and falls through to Checkout for the full price;
 *   * `expireAbandonedJoins` stops being a no-op and starts deleting rows.
 *
 * The middle one is the sharp case: every lapsed and every cancelled member
 * is a not-first-time joiner.
 */
const created: { mode?: string; metadata?: Record<string, string>; line_items?: { price?: string }[]; success_url?: string; customer_email?: string }[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    checkout = {
      sessions: {
        create: async (params: (typeof created)[number]) => {
          created.push(params);
          return { id: "cs_fake", url: "https://checkout.stripe.test/session" };
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string) => ({ id, status: "active", items: { data: [{ id: "si_1", price: { id: "price_student" } }] } }),
      update: async (id: string) => ({ id }),
      cancel: async (id: string) => ({ id, status: "canceled" }),
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a free first year, with Stripe live (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");

  const PASSWORD = "correct horse battery staple";
  const OPTS = { baseUrl: "https://harbour.test" };
  const COURSE = "MA Existential Psychotherapy, Regent's University London";
  const DAY = 86_400_000;
  let studentTierId: string;
  let ukTierId: string;
  let n = 0;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    // 🛑 A REAL PRICE AND A REAL Stripe Price ID beside the free months. Pricing
    // the tier at 0 would exempt everyone on it from lapsing for ever
    // (`tierNeverExpires`), and leaving `stripePriceId` null would refuse the
    // paid fall-through for the WRONG reason — the guard's second half is the
    // tier's own Price, so a missing one would answer `payments_not_live` with
    // the keys live and this file would pass while proving nothing.
    //
    // No fixture like this exists in any of the other Stripe-faked files, which
    // is why it is written out here rather than borrowed.
    const [student] = await db
      .insert(schema.membershipTiers)
      .values({
        slug: "student",
        name: "Student member",
        pricePennies: 3500,
        billingInterval: "year",
        introductoryFreeMonths: 12,
        asksStillTraining: true,
        stripePriceId: "price_student",
      })
      .returning();
    const [uk] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning();
    studentTierId = student!.id;
    ukTierId = uk!.id;
  });

  const email = () => `joiner-${n++}-${Date.now()}@example.org`;

  /** Somebody the Society HAS had as a member, SIGNED IN — the case the offer is
   *  not for, in the shape it actually arrives in. A lapsed member joining
   *  signed-OUT is answered `email_taken` long before the free/paid decision (the
   *  address is already on an account), so "please sign in to renew" is the real
   *  journey and an actor is what exercises it.
   *
   *  A `lapsed` row is enough to disqualify: `isFirstTimeMember` counts any
   *  membership that is not `pending`, precisely because a lapse or a
   *  cancellation before the first renewal leaves no period row at all. */
  async function returningMember(status: "lapsed" | "cancelled" | "active" = "lapsed") {
    const address = email();
    const [m] = await db
      .insert(schema.members)
      .values({ email: address, firstName: "Once", lastName: "Amember" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: ukTierId,
      status,
      renewalType: "manual",
      startedAt: new Date(Date.now() - 400 * DAY),
      currentPeriodEnd: new Date(Date.now() - 30 * DAY),
    });
    return { id: m!.id, email: address };
  }

  // ── the free year itself is untouched ──────────────────────────────────────

  it("a first-time applicant is STILL an application — a key changes nothing here", async () => {
    // 🛑 THE ASSERTION THAT THE CARD-LESS MODEL SURVIVES CUT-OVER. If a key
    // turned this into a Checkout redirect, the Society would be charging for a
    // year it decided to give away, and the dormant file next door would go on
    // passing.
    const address = email();
    const res = await membership.startJoin(
      null,
      { tierSlug: "student", email: address, firstName: "First", lastName: "Timer", password: PASSWORD, course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" },
      OPTS,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.applied).toBe(true);
    expect(res.checkoutUrl).toBeNull();
    expect(res.landing).toBe("/join/check-your-email");
    expect(res.verifyPath).toMatch(/^\/verify-email\//);
    expect(created, "no Stripe object is created for a join that owes nothing").toHaveLength(0);

    // And it grants nothing: `pending` until the address is confirmed and the
    // membership secretary approves.
    const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, res.memberId));
    expect(ms!.status).toBe("pending");
    expect(ms!.introductoryUntil).toBeNull();
  });

  it("a free-year application still owes nothing even when the tier HAS a Stripe Price", async () => {
    // The tier carries `price_student` (a Student who does not qualify pays for
    // it), so "no Checkout" here has to come from the offer rather than from a
    // missing Price — which would be the same outcome for the wrong reason.
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, studentTierId));
    expect(tier!.stripePriceId, "the fixture must be able to charge, so that not charging means something").toBe("price_student");

    const res = await membership.startJoin(
      null,
      { tierSlug: "student", email: email(), firstName: "First", lastName: "Timer", password: PASSWORD, course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" },
      OPTS,
    );
    expect(res.ok && res.applied).toBe(true);
    expect(created).toHaveLength(0);
  });

  // ── the neighbours, which do move ──────────────────────────────────────────

  describe("a joiner who is NOT first-time", () => {
    it("reaches Checkout for the full price instead of being refused", async () => {
      // 🛑 THE FLIP. Dormant, this person is answered `payments_not_live` — a
      // refusal that is about Harbour and not about them. With keys live they are
      // simply a Student member paying the Student price, which is what the offer
      // always meant.
      const returning = await returningMember("lapsed");
      const res = await membership.startJoin({ id: returning.id, role: "member" }, { tierSlug: "student", course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" }, OPTS);

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.applied, "no free year for somebody who has been a member").toBe(false);
      expect(res.checkoutUrl).toBe("https://checkout.stripe.test/session");
      expect(res.freeUntil).toBeNull();

      // Charged the tier's real price, not zero and not the UK rate.
      expect(created).toHaveLength(1);
      expect(created[0]!.mode).toBe("subscription");
      expect(created[0]!.line_items).toEqual([{ price: "price_student", quantity: 1 }]);
      // The webhook finds its way back by these two and nothing else.
      expect(created[0]!.metadata).toMatchObject({ memberId: returning.id, tierId: studentTierId });
    });

    it("is REFUSED, in the same circumstances, while Stripe is dormant", async () => {
      // 🛑 THE PAIR IS THE POINT. On its own the test above could pass against a
      // build that had stopped refusing anybody, which would mean a paid join
      // creating an account and a pending membership for a payment that cannot
      // happen — the exact half-account `startJoin`'s guard was written for. So
      // the same fixture is put to the DORMANT module, and the two answers are
      // asserted to differ.
      const returning = await returningMember("lapsed");

      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      const dormant = await import("../../src/services/membership.js");
      const refused = await dormant.startJoin({ id: returning.id, role: "member" }, { tierSlug: "student", course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" }, OPTS);
      expect(refused).toEqual({ ok: false, reason: "payments_not_live" });
      expect(created, "and nothing was sent to Stripe").toHaveLength(0);

      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
      membership = await import("../../src/services/membership.js");
    });

    it("a CANCELLED member is not first-time either, whatever the periods table holds", async () => {
      // A membership cancelled before its first renewal leaves no
      // `membership_periods` row at all, so the periods register alone would
      // answer "first-time" and take a former member through the free-year join.
      // Every status but `pending` counts.
      const returning = await returningMember("cancelled");
      const res = await membership.startJoin({ id: returning.id, role: "member" }, { tierSlug: "student", course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" }, OPTS);
      expect(res.ok && res.applied).toBe(false);
      expect(created).toHaveLength(1);
    });

    it("a member sitting on the tier already is refused rather than sold a second one", async () => {
      // `already_member` is decided before the paid fall-through, so a key must not
      // turn "you are already on this" into a second subscription.
      const address = email();
      const [m] = await db.insert(schema.members).values({ email: address, firstName: "On", lastName: "Offer" }).returning({ id: schema.members.id });
      await db.insert(schema.memberships).values({
        memberId: m!.id,
        tierId: studentTierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(Date.now() - 30 * DAY),
        currentPeriodEnd: new Date(Date.now() + 335 * DAY),
        introductoryUntil: new Date(Date.now() + 335 * DAY),
      });

      const res = await membership.startJoin({ id: m!.id, role: "member" }, { tierSlug: "student", email: address, course: COURSE, institution: "NSPC", registryEmail: "registry@nspc.example" }, OPTS);
      expect(res).toEqual({ ok: false, reason: "already_member" });
      expect(created).toHaveLength(0);
    });
  });

  // ── the abandoned-join sweep ───────────────────────────────────────────────

  describe("expireAbandonedJoins starts running the day the key lands", () => {
    /** A member with one membership row, returning its id. */
    async function pendingJoin(overrides: Partial<typeof schema.memberships.$inferInsert> = {}) {
      const [m] = await db.insert(schema.members).values({ email: email(), firstName: "Aban", lastName: "Doned" }).returning({ id: schema.members.id });
      const [row] = await db
        .insert(schema.memberships)
        .values({
          memberId: m!.id,
          tierId: ukTierId,
          status: "pending",
          renewalType: "auto",
          createdAt: new Date(Date.now() - 10 * DAY),
          ...overrides,
        })
        .returning({ id: schema.memberships.id });
      return row!.id;
    }
    const exists = async (id: string) => (await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.id, id))).length > 0;

    it("reports stripeLive and removes the stale carts", async () => {
      // The dormant answer is pinned in pending-expiry.integration.test.ts; this is
      // the other half, and it is the one that DELETES rows. A job that starts
      // deleting the day a key is set is worth having run once before that day.
      const abandoned = await pendingJoin();
      expect(await membership.expireAbandonedJoins()).toEqual({ stripeLive: true, expired: 1 });
      expect(await exists(abandoned)).toBe(false);
    });

    it("still spares everything the dormant guard was hiding", async () => {
      // 🛑 WITH STRIPE DORMANT THE GUARD DOES ALL THE WORK: every one of these is
      // spared by the early return, so only live keys put the predicate
      // underneath to the test in this job's own entry point.
      const abandoned = await pendingJoin();
      const recent = await pendingJoin({ createdAt: new Date(Date.now() - 1 * DAY) });
      const manual = await pendingJoin({ renewalType: "manual" });
      const inFlight = await pendingJoin({ stripeSubscriptionId: "sub_paying" });
      const activated = await pendingJoin({ startedAt: new Date(Date.now() - 9 * DAY) });

      // 🛑 AND A FREE-YEAR APPLICATION AWAITING THE SECRETARY. It is `pending`,
      // `manual` and carries no subscription — spared by `renewal_type` rather
      // than by anything about the offer, which is worth pinning here because the
      // day a key lands is the day this job could start deleting applications
      // nobody has got round to approving.
      const application = await pendingJoin({ tierId: studentTierId, renewalType: "manual", introductoryAppliedAt: new Date(Date.now() - 10 * DAY) });

      expect(await membership.expireAbandonedJoins()).toEqual({ stripeLive: true, expired: 1 });
      expect(await exists(abandoned)).toBe(false);
      for (const [id, why] of [
        [recent, "inside the grace window"],
        [manual, "admin-created"],
        [inFlight, "a payment is in flight"],
        [activated, "it was activated once"],
        [application, "a free-year application waiting on the membership secretary"],
      ] as const) {
        expect(await exists(id), why).toBe(true);
      }
    });

    it("never touches somebody who holds an active membership", async () => {
      const [m] = await db.insert(schema.members).values({ email: email(), firstName: "Still", lastName: "Amember" }).returning({ id: schema.members.id });
      const [stale] = await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId: ukTierId, status: "pending", renewalType: "auto", createdAt: new Date(Date.now() - 10 * DAY) })
        .returning({ id: schema.memberships.id });
      await db.insert(schema.memberships).values({
        memberId: m!.id,
        tierId: ukTierId,
        status: "active",
        renewalType: "auto",
        startedAt: new Date(Date.now() - 30 * DAY),
      });

      expect(await membership.expireAbandonedJoins()).toEqual({ stripeLive: true, expired: 0 });
      const rows = await db
        .select()
        .from(schema.memberships)
        .where(and(eq(schema.memberships.memberId, m!.id), eq(schema.memberships.id, stale!.id)));
      expect(rows, "a renewal in flight beside a live membership").toHaveLength(1);
    });
  });
});
