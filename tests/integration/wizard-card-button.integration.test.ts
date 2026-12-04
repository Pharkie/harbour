import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE CARD BUTTON MUST GO SOMEWHERE, OR SAY SOMETHING.
 *
 * 🛑 THE ANNUAL ROUND DRAWS A PAYMENT STEP FOR EVERY BILLABLE TIER, deliberately
 * — "a confirmation, not a purchase" — so the route cannot guard on
 * `ownCardPrompt().needed`, which is FALSE for anybody with a subscription and
 * for anybody inside a granted free year. That guard would send three of the
 * four shapes, pressing a real button, to the next step with nothing changed
 * and no message: the auto-renewer's "Use a different card", the free-year
 * member's "Add a payment card", and an `auto` member with no card.
 *
 * 🛑 AND IT IS NOT ABOUT THE KEYS. Such a short-circuit sits BEFORE Stripe is
 * ever asked, so switching the keys on would not fix it.
 *
 * The observable here is Stripe being REACHED. With the keys dormant
 * `ownCardCaptureUrl` answers `dormant` and the route comes back to the step
 * with `?cards=error`. Landing on the NEXT step instead is the defect.
 *
 * The rate limit on these routes rides along at the foot.
 */
const hasDb = await testDbAvailable();

const DAY = 86_400_000;

describe.skipIf(!hasDb)("the wizard's payment button (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/welcome/card.js");
  let detailsRoute: typeof import("../../src/pages/api/welcome/details.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let limits: typeof import("../../src/lib/wizard-rate-limits.js");

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/welcome/card.js");
    detailsRoute = await import("../../src/pages/api/welcome/details.js");
    schema = await import("../../src/db/schema/index.js");
    limits = await import("../../src/lib/wizard-rate-limits.js");
  });
  afterAll(async () => resetDb());

  let billedTier: string;
  beforeEach(async () => {
    await resetDb();
    const [billed] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_fake_uk" })
      .returning({ id: schema.membershipTiers.id });
    billedTier = billed!.id;
  });

  let n = 0;
  const member = async (opts: { renewalType?: "auto" | "manual"; hasCard?: boolean; hasSubscription?: boolean; introUntilDays?: number } = {}): Promise<string> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: `Card${n}`, lastName: "Test", email: `card${n}@example.org`, town: "London", postcode: "N5", address: "1 Test Street", country: "United Kingdom" })
      .returning({ id: schema.members.id });
    const endsIn = opts.introUntilDays ?? 20;
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: billedTier,
      status: "active",
      renewalType: opts.renewalType ?? "manual",
      startedAt: new Date(Date.now() - 300 * DAY),
      currentPeriodEnd: new Date(Date.now() + endsIn * DAY),
      ...(opts.hasCard ? { cardBrand: "visa", cardLast4: "4242" } : {}),
      ...(opts.hasSubscription ? { stripeSubscriptionId: `sub_fake_${n}` } : {}),
      ...(opts.introUntilDays != null ? { introductoryUntil: new Date(Date.now() + opts.introUntilDays * DAY) } : {}),
    });
    return m!.id;
  };

  /** A minimal Astro APIContext. The route only ever uses these three. */
  const press = (memberId: string, mode: "welcome" | "renew"): Promise<Response> => {
    const body = new FormData();
    body.set("mode", mode);
    return route.POST({
      request: new Request("http://localhost/api/welcome/card", { method: "POST", body }),
      locals: { actor: { id: memberId, role: "member" } },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };

  const where = async (res: Response): Promise<string> => res.headers.get("location") ?? "";

  describe("A2 · the annual round sends every shape to card capture", () => {
    it("🛑 the auto-renewer pressing “Use a different card” reaches Stripe", async () => {
      // `awaitsCard` is false for them — something IS collecting — and that is
      // exactly why the old guard sent them onwards without a word.
      const id = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      expect(await where(await press(id, "renew"))).toBe("/renew/step/card?cards=error");
    });

    it("🛑 the free-year member pressing “Add a payment card” reaches Stripe", async () => {
      // Excluded from `awaitsCard` by `inIntroductoryYear`, which is right about
      // what they OWE and was wrong about what the button does.
      const id = await member({ renewalType: "manual", introUntilDays: 40 });
      expect(await where(await press(id, "renew"))).toBe("/renew/step/card?cards=error");
    });

    it("🛑 an `auto` member with no card reaches Stripe", async () => {
      const id = await member({ renewalType: "auto" });
      expect(await where(await press(id, "renew"))).toBe("/renew/step/card?cards=error");
    });

    it("the manual renewer still does, exactly as before", async () => {
      const id = await member({ renewalType: "manual" });
      expect(await where(await press(id, "renew"))).toBe("/renew/step/card?cards=error");
    });
  });

  describe("A2 · the cut-over is unchanged", () => {
    it("a member with nothing to add is still stepped over the payment step", async () => {
      // In `welcome` the two questions are the same one — `showsPayment` IS
      // `ownCardPrompt().needed` — so a POST with nothing needed is a stale form,
      // and moving them on is still the honest answer.
      const id = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      expect(await where(await press(id, "welcome"))).toBe("/welcome/step/email");
    });

    it("a member who does need a card reaches Stripe", async () => {
      const id = await member({ renewalType: "manual" });
      expect(await where(await press(id, "welcome"))).toBe("/welcome/step/card?cards=error");
    });
  });

  describe("A5 · the wizard's expensive routes are rate limited", () => {
    /** Put the member's counter at the limit, with a fresh window. */
    const atLimit = async (key: string, count: number): Promise<void> => {
      await db.insert(schema.rateLimits).values({ key, count });
    };

    it("🛑 the card button stops minting Stripe sessions", async () => {
      // One press is one Checkout Session, and on the no-customer path one Stripe
      // CUSTOMER as well — deliberately, per attempt. Unlimited,
      // that is a button that makes Stripe objects as fast as it is clicked.
      //
      // A member with nothing to add is stepped onwards in `welcome` unless the
      // limit answers first, so landing back on the step proves it did.
      const id = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      await atLimit(limits.wizardRateKey("card", id), limits.WIZARD_CARD_LIMIT);
      // Its own flash: the window is an hour, so `error`'s "a few minutes" is false.
      expect(await where(await press(id, "welcome"))).toBe("/welcome/step/card?cards=limited");
    });

    it("🛑 the details step stops geocoding", async () => {
      const id = await member({ renewalType: "manual" });
      await atLimit(limits.wizardRateKey("details", id), limits.WIZARD_SAVE_LIMIT);
      const body = new FormData();
      body.set("mode", "renew");
      const res = (await detailsRoute.POST({
        request: new Request("http://localhost/api/welcome/details", { method: "POST", body }),
        locals: { actor: { id, role: "member" } },
        redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any)) as Response;
      expect(await where(res)).toBe("/renew/step/details?error=too_many_saves");
    });

    it("🛑 a refused details step keeps what the member typed", async () => {
      const id = await member({ renewalType: "manual" });
      const body = new FormData();
      body.set("mode", "welcome");
      for (const [k, v] of Object.entries({ name: "Card Test", email: "keep@example.org", phone: "0123", address: "9 New Road", town: "Leeds", postcode: "", country: "" })) body.set(k, v);
      const set: { name: string; value: string }[] = [];
      const res = (await detailsRoute.POST({
        request: new Request("http://localhost/api/welcome/details", { method: "POST", body }),
        locals: { actor: { id, role: "member" } },
        url: new URL("http://localhost/api/welcome/details"),
        cookies: { set: (name: string, value: string) => set.push({ name, value }) },
        redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any)) as Response;
      expect(await where(res)).toContain("error=details_required");
      const draft = set.find((c) => c.name === "harbour_details_draft");
      expect(decodeURIComponent(draft?.value ?? "")).toContain("9 New Road");
      expect(decodeURIComponent(draft?.value ?? "")).toContain("Leeds");
    });

    it("🛑 and the limits are loose enough that no member or suite meets them", async () => {
      // `rate_limits` is a DATABASE table, so a counter survives every spec in an
      // e2e run against the same seeded member and reads back as a route failure.
      expect(limits.WIZARD_SAVE_LIMIT).toBeGreaterThanOrEqual(100);
      expect(limits.WIZARD_CARD_LIMIT).toBeGreaterThanOrEqual(30);
    });

    it("keys the counters per member and per step, so two cannot share one", async () => {
      expect(limits.wizardRateKey("card", "abc")).not.toBe(limits.wizardRateKey("details", "abc"));
      expect(limits.wizardRateKey("card", "abc")).not.toBe(limits.wizardRateKey("card", "def"));
    });
  });
});
