import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 EVERY CHECKOUT SESSION HARBOUR OPENS TAKES CARDS AND NOTHING ELSE.
//
// A Session that names no payment methods takes whatever the Dashboard has
// switched on. A Bacs or SEPA debit completes Checkout on the payer's
// authorisation, days before the money, and settlement activates the
// membership, books the place or unlocks the article on that completion. So
// the methods are named in code (docs/stripe-go-live.md §4), on every kind of
// Session: membership, event places, a gift added to a booking, donations,
// journal purchases, UKCP fees and card capture.
//
// Nothing here reaches Stripe. The SDK is faked and `checkout.sessions.create`
// records its argument, as in stripe-checkout-live.integration.test.ts.
type SessionParams = { mode?: string; payment_method_types?: string[]; payment_method_configuration?: string };

const created: SessionParams[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    customers = { create: async () => ({ id: "cus_card_capture" }) };
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();
const URLS = { successUrl: "https://harbour.test/ok", cancelUrl: "https://harbour.test/no" };

describe.skipIf(!hasDb)("every Checkout Session takes cards only (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");

  beforeAll(async () => {
    // Read into a module-level const at import (services/stripe.ts), so stubbed
    // BEFORE the first dynamic import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
  });

  async function pending(type: "event_ticket" | "donation" | "article_purchase" | "issue_purchase" | "registration_fee", amountPennies: number) {
    const [c] = await db.insert(schema.contributions).values({ type, amountPennies, status: "pending" }).returning({ id: schema.contributions.id });
    return c!.id;
  }

  /** The one Session just opened names `card`, and only `card`. */
  function expectCardsOnly(what: string) {
    expect(created, what).toHaveLength(1);
    const p = created[0]!;
    expect(p.payment_method_types, what).toEqual(["card"]);
    expect(p.payment_method_configuration, `${what}: no Dashboard configuration`).toBeUndefined();
    created.length = 0;
  }

  it("each one-off payment: an event place, a donation, a journal article and issue, a UKCP fee", async () => {
    for (const [type, pennies] of [
      ["event_ticket", 4500],
      ["donation", 2500],
      ["article_purchase", 600],
      ["issue_purchase", 1800],
      ["registration_fee", 7000],
    ] as const) {
      const res = await stripe.createContributionCheckout(await pending(type, pennies), { ...URLS, customerEmail: "buyer@example.org" });
      expect(res.ok, type).toBe(true);
      expectCardsOnly(type);
    }
  });

  it("an event place with a gift added, in one Session", async () => {
    const ids = [await pending("event_ticket", 4500), await pending("donation", 1000)];
    expect((await stripe.createCombinedCheckout(ids, { ...URLS, customerEmail: null })).ok).toBe(true);
    expectCardsOnly("ticket and gift");
  });

  it("a membership", async () => {
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    const [member] = await db.insert(schema.members).values({ email: "rollo.may@example.org", firstName: "Rollo", lastName: "May" }).returning({ id: schema.members.id });
    const res = await stripe.createMembershipCheckout({ memberId: member!.id, tierId: tier!.id, stripePriceId: "price_uk", customerEmail: "rollo.may@example.org", ...URLS });
    expect(res.ok).toBe(true);
    expect(created[0]?.mode).toBe("subscription");
    expectCardsOnly("membership");
  });

  it("card capture for a member with no Stripe customer", async () => {
    const [member] = await db.insert(schema.members).values({ email: "anke.vl@example.org", firstName: "Anke", lastName: "van Leeuwen" }).returning({ id: schema.members.id });
    const res = await stripe.createCardSetupCheckout({ memberId: member!.id, email: "anke.vl@example.org", currency: "GBP", ...URLS });
    expect(res.ok).toBe(true);
    expect(created[0]?.mode).toBe("setup");
    expectCardsOnly("card capture");
  });
});

// The methods are named in `openCheckoutSession`, so a Session opened anywhere
// else would leave them to the Dashboard again. This holds the one door shut.
describe("Checkout Sessions are opened in one place", () => {
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|tsx|astro)$/.test(name) ? [path] : [];
    });

  it("only services/stripe.ts asks Stripe for a Checkout Session, and only once", () => {
    const callers = sourceFiles(join(import.meta.dirname, "../../src")).flatMap((path) =>
      (readFileSync(path, "utf8").match(/checkout\.sessions\.create\(/g) ?? []).map(() => path.replace(/^.*\/src\//, "src/")),
    );
    expect(callers).toEqual(["src/services/stripe.ts"]);
  });
});
