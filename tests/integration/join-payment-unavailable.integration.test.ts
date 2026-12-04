import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHAT A JOIN LEAVES BEHIND WHEN STRIPE WILL NOT TAKE THE MONEY.
 *
 * 🛑 NOT "A 500, AND HALF AN ACCOUNT". Without a `try` around
 * `checkout.sessions.create`, an outage, a rate limit or a `price_…` id these
 * keys have never heard of throws straight out of `startJoin` and out of
 * `POST /api/membership/join`. On the new-joiner branch the throw lands AFTER
 * `createJoiner`, so the person gets an error page and the database gets a
 * member, a credential and a `pending` membership — and their email is taken,
 * which makes pressing the button again the one thing that cannot work.
 *
 * 🛑 A REGRESSION FAILS THESE BY THROWING rather than by mismatching, which is
 * the shape of the defect: the function does not return an answer at all.
 *
 * The fake refuses the way Stripe refuses — a `StripeError` subclass, because
 * `openCheckoutSession` narrows on `Stripe.errors.StripeError` and rethrows
 * anything else. The last test in this file is the other half of that rule.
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
const created: { metadata?: Record<string, string>; client_reference_id?: string; line_items?: { price?: string }[] }[] = [];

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

describe.skipIf(!hasDb)("a join Stripe will not take (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");

  const PASSWORD = "correct horse battery staple";
  const OPTS = { baseUrl: "https://harbour.test" };
  const DAY = 86_400_000;
  let ukTierId: string;
  let n = 0;

  beforeAll(async () => {
    // Captured at module scope in src/services/stripe.ts, so it is stubbed before
    // the first dynamic import — an assignment would leak a configured Stripe
    // into whichever file this worker takes next.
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
    sessionRefusal = null;
    // 🛑 A REAL PRICE AND A REAL Stripe Price ID. Without `stripePriceId` the
    // join is refused `payments_not_live` by the guard, long before Stripe is
    // called — so every test here would pass while proving nothing.
    const [uk] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning();
    ukTierId = uk!.id;
  });

  const email = () => `joiner-${n++}-${Date.now()}@example.org`;
  const join = (address: string) =>
    membership.startJoin(null, { tierSlug: "uk-member", email: address, firstName: "Ruth", lastName: "Calder", password: PASSWORD }, OPTS);

  const auditRows = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.join_payment_unavailable"));

  // ── a brand-new joiner ─────────────────────────────────────────────────────

  it("refuses honestly instead of throwing", async () => {
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    const address = email();

    const res = await join(address);

    expect(res).toEqual({ ok: false, reason: "payment_unavailable" });
  });

  it("writes NO member, NO credential and NO membership row", async () => {
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    const address = email();

    await join(address);

    const members = await db.select().from(schema.members).where(eq(schema.members.email, address));
    expect(members, "the account is the thing the refusal must not leave behind").toHaveLength(0);
    // Asked of the whole tables rather than of an id we do not have: a
    // credential or a membership row for a member that does not exist would
    // violate the foreign keys, so the honest question is whether the reset
    // database gained anything at all.
    expect(await db.select().from(schema.authCredentials)).toHaveLength(0);
    expect(await db.select().from(schema.memberships)).toHaveLength(0);
  });

  it("leaves the email free, so pressing the button again works", async () => {
    // 🛑 THE POINT OF THE WHOLE FIX. The old failure took the address as it fell
    // over, and "try again" then answered `email_taken` — advice to sign in to
    // an account made a second ago with a password the person never confirmed.
    const address = email();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    expect(await join(address)).toEqual({ ok: false, reason: "payment_unavailable" });

    sessionRefusal = null;
    const second = await join(address);

    expect(second.ok, "the same address, on a Stripe that is answering again").toBe(true);
    if (!second.ok) return;
    expect(second.isNew).toBe(true);
    expect(second.checkoutUrl).toBe("https://checkout.stripe.test/1");
  });

  it("tells the office, naming the tier and nobody", async () => {
    sessionRefusal = new FakeStripeError("No such price: price_uk", "resource_missing");

    await join(email());

    const [entry] = await auditRows();
    expect(entry, "an outage nobody records is an outage nobody can count").toBeTruthy();
    // No member exists, so there is nothing to point at — and the tier is what a
    // run of these entries needs to name.
    expect(entry!.subjectId).toBeNull();
    expect(entry!.subjectLabel).toBe("UK member");
    expect(entry!.detail).toMatchObject({ tier: "uk-member", reason: "stripe_error" });
    // 🛑 NOT THE EMAIL, NOT THE PASSWORD, NOT STRIPE'S MESSAGE. The entry makes
    // an outage countable; it does not file the person who was refused.
    expect(JSON.stringify(entry!.detail)).not.toContain("@");
  });

  // ── the id that has to survive the reordering ──────────────────────────────

  it("hands Checkout the id the member row is actually given", async () => {
    // 🛑 THE ONE THING THE REORDERING COULD BREAK SILENTLY. Checkout is now
    // opened BEFORE the account is written, so `startJoin` mints the member id
    // itself and `createJoiner` inserts with it. If the two ever came apart, the
    // join would look perfect — a redirect, a paid card — and the webhook would
    // then activate a membership for an id that does not exist. Nothing else in
    // the suite would notice, because nothing else compares them.
    const address = email();
    const res = await join(address);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const [row] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, address));
    expect(created[0]!.metadata?.memberId).toBe(row!.id);
    expect(created[0]!.client_reference_id).toBe(row!.id);
    expect(res.memberId).toBe(row!.id);
  });

  // ── somebody who is already a member ───────────────────────────────────────

  describe("an existing member", () => {
    /** An overdue migrated member: a live membership, no subscription, nothing
     *  collecting on it. Pressing "Renew now" is exactly what they are here for. */
    async function overdue() {
      const address = email();
      const [m] = await db.insert(schema.members).values({ email: address, firstName: "Long", lastName: "Standing" }).returning({ id: schema.members.id });
      const [ms] = await db
        .insert(schema.memberships)
        .values({
          memberId: m!.id,
          tierId: ukTierId,
          status: "active",
          renewalType: "manual",
          startedAt: new Date(Date.now() - 400 * DAY),
          currentPeriodEnd: new Date(Date.now() - 30 * DAY),
        })
        .returning();
      return { actor: { id: m!.id, role: "member" as const }, membership: ms! };
    }

    it("has their membership row left exactly as it was", async () => {
      const { actor, membership: before } = await overdue();
      sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

      const res = await membership.startJoin(actor, { tierSlug: "uk-member" }, OPTS);

      expect(res).toEqual({ ok: false, reason: "payment_unavailable" });
      const rows = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, actor.id));
      expect(rows, "a refused renewal adds no second membership").toHaveLength(1);
      expect(rows[0]).toEqual(before);
    });

    it("gets no `pending` row invented for them when they had none", async () => {
      // The other half: `ensureMembershipRow` INSERTS for a member with nothing
      // live, and that insert must not happen before Stripe is asked.
      const address = email();
      const [m] = await db.insert(schema.members).values({ email: address, firstName: "No", lastName: "Membership" }).returning({ id: schema.members.id });
      sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

      const res = await membership.startJoin({ id: m!.id, role: "member" }, { tierSlug: "uk-member" }, OPTS);

      expect(res).toEqual({ ok: false, reason: "payment_unavailable" });
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m!.id))).toHaveLength(0);
    });

    it("is named in the trail, because there is a record to name", async () => {
      const { actor } = await overdue();
      sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

      await membership.startJoin(actor, { tierSlug: "uk-member" }, OPTS);

      const [entry] = await auditRows();
      expect(entry!.subjectId).toBe(actor.id);
    });
  });

  // ── the catch is narrow ────────────────────────────────────────────────────

  it("does NOT swallow an error that is not Stripe's", async () => {
    // 🛑 A `catch` THAT CAUGHT EVERYTHING WOULD HIDE OUR OWN BUGS behind a
    // sentence about Stripe having a bad night — a malformed params object, a
    // programming error in this file — and every one of them would read to the
    // office as an outage. `openCheckoutSession` narrows on
    // `Stripe.errors.StripeError` and rethrows the rest; this is that rule,
    // measured.
    sessionRefusal = new TypeError("params.line_items is not iterable");

    await expect(join(email())).rejects.toThrow("params.line_items is not iterable");
    // And nothing is claimed about it: a bug is not an outage.
    expect(await auditRows()).toHaveLength(0);
  });
});
