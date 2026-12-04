import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DONATION_FUND } from "../../src/lib/donations.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHAT A GIFT LEAVES BEHIND WHEN STRIPE WILL NOT TAKE THE MONEY.
 *
 * 🛑 NO PHANTOM DONATION, AND NOT SILENCE. `createContributionCheckout` builds
 * the Session FROM the contribution row, so `createDonationCheckout` writes a
 * `pending` contribution — and its Gift Aid declaration — before Stripe is
 * asked. If the row stayed when Stripe refused, the donor's own dashboard
 * would read "Donation · £25 (pending)", the office's money list would carry
 * it, and the donor would be told nothing: a gift nobody made, on the books.
 *
 * The sister of `join-payment-unavailable.integration.test.ts` and of
 * `releaseUnpaidBooking`'s tests: three flows write money before they can ask
 * for a Session, and all three put it back.
 *
 * The fake refuses the way Stripe refuses — a `StripeError` subclass, because
 * `openCheckoutSession` narrows on `Stripe.errors.StripeError` and rethrows
 * anything else.
 */
class FakeStripeError extends Error {
  type = "api_error";
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Set by a test to make the next Checkout Session request fail. */
let sessionRefusal: Error | null = null;
const created: { metadata?: Record<string, string>; client_reference_id?: string }[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = {
      sessions: {
        create: async (params: (typeof created)[number]) => {
          if (sessionRefusal) throw sessionRefusal;
          created.push(params);
          return { id: `cs_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a donation Stripe will not take (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let donations: typeof import("../../src/services/donations.js");

  const URLS = { successUrl: "https://harbour.test/donate?donated=1", cancelUrl: "https://harbour.test/donate" };
  let n = 0;

  beforeAll(async () => {
    // Captured at module scope in src/services/stripe.ts, so it is stubbed
    // before the first dynamic import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    donations = await import("../../src/services/donations.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    sessionRefusal = null;
  });

  /** A signed-in donor with an address, because `declareForMember` refuses a
   *  declaration it could not file — which is the half this file has to reach. */
  async function donor() {
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `donor-${n++}-${Date.now()}@example.org`,
        firstName: "Nell",
        lastName: "Gwyn",
        address: "14 Hollin Row",
        town: "London",
        postcode: "KX4 7HR",
        country: "United Kingdom",
      })
      .returning({ id: schema.members.id });
    return { id: m!.id, actor: { id: m!.id, role: "member" as const } };
  }

  /** Gift Aid is open for business only once the charity's HMRC reference is on
   *  file — the one switch `giftAidEnabled` reads. */
  async function enableGiftAid() {
    const [row] = await db.select({ id: schema.appSettings.id }).from(schema.appSettings).limit(1);
    if (row) {
      await db.update(schema.appSettings).set({ giftAidHmrcReference: "AB12345" }).where(eq(schema.appSettings.id, row.id));
      return;
    }
    await db.insert(schema.appSettings).values({
      societyName: "Example Society",
      charityNo: "1234567",
      address: "London",
      contactEmail: "a@example.com",
      journalDefaultAccess: "members",
      emailFromName: "Example Society",
      emailFromEmail: "a@example.com",
      giftAidHmrcReference: "AB12345",
    });
  }

  const contributionsOf = async (memberId: string) => db.select().from(schema.contributions).where(eq(schema.contributions.memberId, memberId));

  it("takes the gift when Stripe opens a Session, and leaves the pending row for the webhook", async () => {
    // 🛑 THE HAPPY HALF FIRST, or every assertion below could be satisfied by a
    // build that had stopped writing contributions at all. A gift on its way to
    // Checkout MUST leave the `pending` row: it is what the webhook settles, and
    // it is what carries the Gift Aid declaration.
    const d = await donor();
    const res = await donations.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "general" }, URLS);

    expect(res).toEqual({ ok: true, checkoutUrl: "https://checkout.stripe.test/1" });
    const rows = await contributionsOf(d.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.amountPennies).toBe(2500);
    // The Session really carries the contribution, which is how the webhook
    // finds it again.
    expect(created[0]!.client_reference_id).toBe(rows[0]!.id);
  });

  it("🛑 deletes the pending contribution when Stripe refuses, so no gift is invented", async () => {
    const d = await donor();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    const res = await donations.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "general" }, URLS);

    // 🛑 ITS OWN REASON, NOT `not_configured`. The two say opposite things to
    // the donor: one is the Society having no keys, this one is trying again in a
    // few minutes.
    expect(res).toEqual({ ok: false, reason: "payment_unavailable" });
    expect(await contributionsOf(d.id), "the money list must not carry a gift nobody made").toHaveLength(0);
  });

  it("🛑 takes the Gift Aid declaration with it — a claim for a gift nobody made must never reach HMRC", async () => {
    // The declaration is written BEFORE Checkout on purpose (it has to exist
    // whether or not the donor completes payment), and
    // `gift_aid_declarations.contribution_id` is ON DELETE CASCADE — so the
    // release takes it. Asserted rather than assumed: the cascade is the whole
    // mechanism, and a migration that softened it would be silent.
    await enableGiftAid();
    const d = await donor();

    // The precondition IS the finding: a gift that REACHES Checkout keeps its
    // declaration, so the emptiness below is the release and not a declaration
    // that was never written.
    await donations.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "general", giftAid: true }, URLS);
    expect(await db.select().from(schema.giftAidDeclarations), "the declaration is written before Checkout, on purpose").toHaveLength(1);

    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    const refused = await donations.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "general", giftAid: true }, URLS);
    expect(refused).toEqual({ ok: false, reason: "payment_unavailable" });

    // One left: the gift that is on its way to Stripe. The refused one's
    // declaration went with its contribution.
    expect(await db.select().from(schema.giftAidDeclarations)).toHaveLength(1);
    expect(await contributionsOf(d.id)).toHaveLength(1);
  });

  it("names the fund and the amount in the trail, and nobody's email", async () => {
    // 🛑 THE ONLY RECORD THE GIFT EVER LEAVES. The row is deleted and the
    // Session was never created, so without this line an outage on the donate
    // page is invisible in Harbour and in Stripe's Dashboard alike. Same shape
    // as the join's and the booking's verbs — countable, not a file on the
    // person who was refused.
    const d = await donor();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    await donations.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "bursary" }, URLS);

    const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "donation.payment_unavailable"));
    expect(entry, "a released gift is not a silent one").toBeTruthy();
    expect(entry!.subjectLabel).toBe(DONATION_FUND.bursary.label);
    expect(entry!.detail).toMatchObject({ fund: "bursary", amountPennies: 2500 });
    expect(JSON.stringify(entry!.detail), "the entry counts an outage; it does not file the donor").not.toContain("@");
  });

  it("still answers `not_configured` with no keys, having asked Stripe nothing", async () => {
    // 🛑 THE PAIR IS THE POINT. `payment_unavailable` must not become the answer
    // to a dormant Harbour: the donate page's disabled button and the office's
    // address are the honest answer there, and "please try again in a few
    // minutes" would be a promise about keys nobody has set.
    const d = await donor();
    vi.resetModules();
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    const dormant = await import("../../src/services/donations.js");

    expect(await dormant.createDonationCheckout(d.actor, { amountPennies: 2500, fund: "general" }, URLS)).toEqual({ ok: false, reason: "not_configured" });
    expect(created, "nothing was sent to Stripe").toHaveLength(0);
    expect(await contributionsOf(d.id), "and nothing was written before finding out").toHaveLength(0);

    vi.resetModules();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    donations = await import("../../src/services/donations.js");
  });
});
