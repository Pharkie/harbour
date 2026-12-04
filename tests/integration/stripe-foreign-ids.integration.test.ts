import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE SWITCH TO LIVE KEYS LEAVES NO SANDBOX ID ON A MEMBER RECORD.
 *
 * `bun run stripe:setup --live` asks the live key for every customer,
 * subscription and membership Checkout Session a member row names, and forgets
 * the ones it does not hold (`forgetForeignStripeIds`, docs/cut-over.md §5).
 * Seeded here as the beta would hold them after a member added a card in the
 * sandbox: a customer, a subscription with its card and a stalled renewal, an
 * open Checkout Session, and a card saved before any subscription started.
 *
 * 🛑 THE STRIPE CLIENT IS A FAKE, standing for the live account: it holds the
 * live ids and answers `resource_missing` for everything else, as Stripe does.
 * And for the sandbox asked by mistake, which answers the same for every live
 * id, so a test key must forget nothing.
 */
const LIVE = new Set(["cus_live_grace", "sub_live_grace"]);
/** Ids Stripe cannot be asked about at all (a dropped connection). */
const UNREACHABLE = new Set(["cus_live_ian"]);
const asked: string[] = [];

const answer = async (id: string) => {
  asked.push(id);
  if (UNREACHABLE.has(id)) throw Object.assign(new Error("An error occurred with our connection to Stripe."), { type: "StripeConnectionError" });
  if (!LIVE.has(id)) throw Object.assign(new Error(`No such object: '${id}'`), { type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404 });
  return { id };
};
const liveAccount = {
  customers: { retrieve: answer },
  subscriptions: { retrieve: answer },
  checkout: { sessions: { retrieve: answer } },
};
/** The sandbox, asked by mistake: it holds the sandbox's ids and none of the
 *  live account's, so every live id answers `resource_missing` here too. */
const inSandbox = async (id: string) => {
  asked.push(id);
  if (!id.includes("sandbox")) throw Object.assign(new Error(`No such object: '${id}'`), { type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404 });
  return { id };
};
const sandboxAccount = {
  customers: { retrieve: inSandbox },
  subscriptions: { retrieve: inSandbox },
  checkout: { sessions: { retrieve: inSandbox } },
};

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("switching to live keys forgets the sandbox's ids on member records (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let forget: typeof import("../../src/services/stripe-foreign-ids.js").forgetForeignStripeIds;

  const renewsOn = new Date("2027-03-01T00:00:00Z");
  const ids: Record<"rhea" | "tom" | "grace" | "ian", { member: string; membership: string }> = {} as never;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    ({ forgetForeignStripeIds: forget } = await import("../../src/services/stripe-foreign-ids.js"));
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    asked.length = 0;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    const person = async (
      key: keyof typeof ids,
      who: { firstName: string; lastName: string; email: string; stripeCustomerId: string; membershipCheckoutSessionId?: string },
      ms: Partial<typeof schema.memberships.$inferInsert>,
    ) => {
      const [m] = await db.insert(schema.members).values(who).returning({ id: schema.members.id });
      const [row] = await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId: tier!.id, status: "active", startedAt: new Date("2026-03-01T00:00:00Z"), currentPeriodEnd: renewsOn, ...ms })
        .returning({ id: schema.memberships.id });
      ids[key] = { member: m!.id, membership: row!.id };
    };

    // A card added in the sandbox, a renewal waiting on 3D Secure, and a second
    // Checkout page left open.
    await person(
      "rhea",
      { firstName: "Rhea", lastName: "Adebanjo", email: "rhea.adebanjo@example.org", stripeCustomerId: "cus_sandbox_rhea", membershipCheckoutSessionId: "cs_test_sandbox_rhea" },
      {
        renewalType: "auto",
        stripeSubscriptionId: "sub_sandbox_rhea",
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 12,
        cardExpYear: 2030,
        paymentActionRequiredAt: new Date("2026-10-01T00:00:00Z"),
        paymentActionInvoiceId: "in_sandbox_rhea",
        paymentActionUrl: "https://invoice.stripe.com/i/sandbox_rhea",
      },
    );
    // A card saved in the sandbox before any subscription started.
    await person("tom", { firstName: "Tom", lastName: "Okafor", email: "tom.okafor@example.org", stripeCustomerId: "cus_sandbox_tom" }, { renewalType: "manual", cardBrand: "mastercard", cardLast4: "4444" });
    // Paid under the live key: nothing of hers is touched.
    await person(
      "grace",
      { firstName: "Grace", lastName: "Lim", email: "grace.lim@example.org", stripeCustomerId: "cus_live_grace" },
      { renewalType: "auto", stripeSubscriptionId: "sub_live_grace", cardBrand: "visa", cardLast4: "1881", cardExpMonth: 4, cardExpYear: 2029 },
    );
    // Stripe could not be asked about his customer.
    await person("ian", { firstName: "Ian", lastName: "Hart", email: "ian.hart@example.org", stripeCustomerId: "cus_live_ian" }, { renewalType: "manual" });
  });

  const memberRow = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!;
  const membershipRow = async (id: string) => (await db.select().from(schema.memberships).where(eq(schema.memberships.id, id)))[0]!;

  it("leaves no sandbox id anywhere on a member or a membership", async () => {
    const outcome = await forget({ client: liveAccount, livemode: true });

    const everyId = [
      ...(await db.select({ a: schema.members.stripeCustomerId, b: schema.members.membershipCheckoutSessionId }).from(schema.members)).flatMap((r) => [r.a, r.b]),
      ...(await db.select({ a: schema.memberships.stripeSubscriptionId, b: schema.memberships.paymentActionInvoiceId }).from(schema.memberships)).flatMap((r) => [r.a, r.b]),
    ].filter((v): v is string => v !== null);
    expect(everyId.filter((v) => v.includes("sandbox"))).toEqual([]);

    expect(outcome.forgotten.map((f) => `${f.who} ${f.kind} ${f.id}`).sort()).toEqual([
      "Rhea Adebanjo checkout cs_test_sandbox_rhea",
      "Rhea Adebanjo customer cus_sandbox_rhea",
      "Rhea Adebanjo subscription sub_sandbox_rhea",
      "Tom Okafor customer cus_sandbox_tom",
    ]);
    expect(outcome.held).toBe(2);
    expect(outcome.unchecked).toEqual([expect.objectContaining({ who: "Ian Hart", kind: "customer", id: "cus_live_ian" })]);
  });

  it("takes the card and payment state with the subscription, and leaves the membership itself as it was", async () => {
    await forget({ client: liveAccount, livemode: true });

    const rhea = await membershipRow(ids.rhea.membership);
    expect(rhea).toMatchObject({
      stripeSubscriptionId: null,
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
      paymentActionRequiredAt: null,
      paymentActionInvoiceId: null,
      paymentActionUrl: null,
      // The year is the member's, whoever paid for it: only Stripe's facts go.
      status: "active",
      renewalType: "auto",
      currentPeriodEnd: renewsOn,
    });
    // No customer, so the account offers card capture rather than the Billing Portal.
    expect(await memberRow(ids.rhea.member)).toMatchObject({ stripeCustomerId: null, membershipCheckoutSessionId: null });

    // A card saved on a forgotten customer goes with it.
    expect(await membershipRow(ids.tom.membership)).toMatchObject({ cardBrand: null, cardLast4: null });
    expect(await memberRow(ids.tom.member)).toMatchObject({ stripeCustomerId: null });
  });

  it("keeps what the live account holds, and what Stripe could not be asked about", async () => {
    await forget({ client: liveAccount, livemode: true });

    expect(await memberRow(ids.grace.member)).toMatchObject({ stripeCustomerId: "cus_live_grace" });
    expect(await membershipRow(ids.grace.membership)).toMatchObject({ stripeSubscriptionId: "sub_live_grace", cardBrand: "visa", cardLast4: "1881", cardExpMonth: 4, cardExpYear: 2029 });
    expect(await memberRow(ids.ian.member)).toMatchObject({ stripeCustomerId: "cus_live_ian" });
  });

  it("forgets nothing under a test key, which cannot tell a live id from a missing one", async () => {
    // A sandbox key against records that hold live ids (the database after
    // go-live, a key put back by mistake): Grace's live customer and
    // subscription answer `resource_missing` there exactly as a sandbox id
    // does under the live key.
    const outcome = await forget({ client: sandboxAccount, livemode: false });

    expect(await memberRow(ids.grace.member)).toMatchObject({ stripeCustomerId: "cus_live_grace" });
    expect(await membershipRow(ids.grace.membership)).toMatchObject({ stripeSubscriptionId: "sub_live_grace", cardBrand: "visa", cardLast4: "1881", cardExpMonth: 4, cardExpYear: 2029 });
    expect(await memberRow(ids.rhea.member)).toMatchObject({ stripeCustomerId: "cus_sandbox_rhea", membershipCheckoutSessionId: "cs_test_sandbox_rhea" });
    expect(await membershipRow(ids.rhea.membership)).toMatchObject({ stripeSubscriptionId: "sub_sandbox_rhea", cardLast4: "4242" });
    expect(outcome).toMatchObject({ testKey: true, held: 0, forgotten: [], unchecked: [] });
    expect(asked).toEqual([]);
  });

  it("changes nothing on a second run", async () => {
    await forget({ client: liveAccount, livemode: true });
    asked.length = 0;

    const again = await forget({ client: liveAccount, livemode: true });
    expect(again.forgotten).toEqual([]);
    expect(again.held).toBe(2);
    expect(asked.sort()).toEqual(["cus_live_grace", "cus_live_ian", "sub_live_grace"]);
  });
});
