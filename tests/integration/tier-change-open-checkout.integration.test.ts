import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// A staff tier change, now or scheduled, closes the member's open membership
// Checkout first (the one Renew now opened), so paying it cannot write the old
// tier back. Stripe is faked: `session` is what it says the Session is.
class FakeStripeError extends Error {
  code?: string;
}
let session: { status: string; mode: string } | "unreachable" = { status: "open", mode: "subscription" };
const expired: string[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = {
      sessions: {
        retrieve: async (id: string) => {
          if (session === "unreachable") throw new Error("network down");
          return { id, ...session };
        },
        expire: async (id: string) => {
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string) => ({ id, status: "active", items: { data: [{ id: `si_${id}`, price: { id: "price_old" } }] } }),
      update: async (id: string) => ({ id }),
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a staff tier change and the member's open Checkout (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");

  const NOW = new Date("2026-12-19T12:00:00Z");
  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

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
    session = { status: "open", mode: "subscription" };
    expired.length = 0;
  });

  /** A member on `slug`, 30 days from renewal, holding an open Checkout. */
  const aMember = async (slug: "student" | "uk-member") => {
    await db.insert(schema.membershipTiers).values([
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", asksStillTraining: true },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" },
    ]);
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, slug));
    const [m] = await db
      .insert(schema.members)
      .values({ email: `open-${slug}@example.com`, firstName: "Open", lastName: "Checkout", membershipCheckoutSessionId: "cs_open" })
      .returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: new Date(NOW.getTime() + 30 * 86_400_000) });
    return m!;
  };

  const row = async (memberId: string) => {
    const [r] = await db
      .select({ slug: schema.membershipTiers.slug, pending: schema.memberships.pendingTierId })
      .from(schema.memberships)
      .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
      .where(eq(schema.memberships.memberId, memberId));
    return r!;
  };

  it("closes the open Checkout before moving the tier now", async () => {
    const m = await aMember("uk-member");
    await membership.changeMembershipTier(admin, m.id, { toSlug: "student", now: NOW });
    expect(expired).toEqual(["cs_open"]);
    expect((await row(m.id)).slug).toBe("student");
  });

  it("closes the open Checkout before scheduling a move off a student tier", async () => {
    const m = await aMember("student");
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect(expired).toEqual(["cs_open"]);
    const r = await row(m.id);
    expect(r.slug).toBe("student");
    expect(r.pending).not.toBeNull();
  });

  it("refuses when the Checkout turns out to be paid, and changes nothing", async () => {
    session = { status: "complete", mode: "payment" };
    const m = await aMember("uk-member");
    await expect(membership.changeMembershipTier(admin, m.id, { toSlug: "student", now: NOW })).rejects.toThrow(/just paid/);
    expect((await row(m.id)).slug).toBe("uk-member");
  });

  it("refuses when Stripe cannot say, for a move now and a scheduled one", async () => {
    session = "unreachable";
    const now = await aMember("uk-member");
    await expect(membership.changeMembershipTier(admin, now.id, { toSlug: "student", now: NOW })).rejects.toThrow(/Stripe could not be reached/);
    expect((await row(now.id)).slug).toBe("uk-member");
    await resetDb();
    const later = await aMember("student");
    await expect(membership.changeMembershipTier(admin, later.id, { toSlug: "uk-member", now: NOW })).rejects.toThrow(/Stripe could not be reached/);
    expect((await row(later.id)).pending).toBeNull();
  });
});
