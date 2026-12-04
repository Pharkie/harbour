import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Atomicity of startJoin: account + credential + pending membership are one
// unit, and a duplicate email is a clean rollback, not two half-accounts.
// Needs a real Postgres — unique indexes and transaction rollback can't be
// exercised with mocks. Skipped when no test DB is reachable.
//
// startJoin refuses outright while Stripe is dormant (joining is a paid
// subscription, and a dormant path would leave a signed-in member with an
// unpayable pending membership). services/stripe.ts reads STRIPE_SECRET_KEY at
// module load, so this has to be set BEFORE the dynamic import below — nothing
// here calls Stripe, it only gets past the guard so the atomicity these tests
// exist for is still exercised. The refusal has its own test at the bottom.
process.env["STRIPE_SECRET_KEY"] ??= "sk_test_not-a-real-key-for-the-guard-only";

// 🛑 AND THE TIER NEEDS A PRICE ID, which is the second half of the same guard:
// a keys-live join onto a tier whose Stripe Price was never pasted in would
// SKIP Checkout and leave exactly the half-account this refusal exists to
// prevent, so `startJoin` refuses that too. The seeded tier below therefore
// carries one — and with both halves satisfied these tests REACH Checkout,
// which the fake key above cannot do, so the single call that would go to the
// network is stubbed in `beforeAll`.
//
// A spy there rather than `vi.mock` here: a mock factory's result is cached
// across `vi.resetModules()`, so a spread-and-override module would hand the
// dormant test at the bottom an `isStripeConfigured` still closed over the key
// that test had just deleted — and the refusal it exists to prove would not
// fire.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("startJoin (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let startJoin: typeof import("../../src/services/membership.js")["startJoin"];
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    const stripe = await import("../../src/services/stripe.js");
    vi.spyOn(stripe, "createMembershipCheckout").mockResolvedValue({ ok: true, url: "https://checkout.test/session" });
    ({ startJoin } = await import("../../src/services/membership.js"));
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(async () => {
    await resetDb();
    // A billable tier for the join to attach to.
    await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_test_uk" });
  });

  afterAll(async () => {
    await resetDb();
  });

  const input = (email: string) => ({
    tierSlug: "uk-member",
    firstName: "Test",
    lastName: "Member",
    email,
    password: "correct horse battery staple",
  });

  it("creates member + credential + pending membership together", async () => {
    const res = await startJoin(null, input("join@example.org"), { baseUrl: "https://x" });
    expect(res.ok).toBe(true);

    const [m] = await db.select().from(schema.members).where(eq(schema.members.email, "join@example.org"));
    expect(m).toBeTruthy();
    const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, m!.id));
    expect(creds).toHaveLength(1);
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m!.id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.status).toBe("pending");
  });

  it("files a signed-in contact who joins as a member, with the pending row", async () => {
    // A booking contact who set a password from their purchase email. Left a
    // contact, they would never be auto-archived once the membership lapsed.
    const [c] = await db
      .insert(schema.members)
      .values({ email: "booker@example.org", firstName: "Bea", lastName: "Booker", marketingOptIn: false, filingState: "contact" })
      .returning({ id: schema.members.id });

    const res = await startJoin({ id: c!.id, role: "member" }, { tierSlug: "uk-member" }, { baseUrl: "https://x" });
    expect(res.ok).toBe(true);

    const [m] = await db.select({ filingState: schema.members.filingState }).from(schema.members).where(eq(schema.members.id, c!.id));
    expect(m!.filingState).toBe("member");
    const ms = await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, c!.id));
    expect(ms.map((r) => r.status)).toEqual(["pending"]);
  });

  it("records marketing consent only when explicitly opted in (no pre-ticked consent)", async () => {
    await startJoin(null, input("noconsent@example.org"), { baseUrl: "https://x" });
    await startJoin(null, { ...input("consent@example.org"), marketingOptIn: true }, { baseUrl: "https://x" });

    const [no] = await db.select().from(schema.members).where(eq(schema.members.email, "noconsent@example.org"));
    const [yes] = await db.select().from(schema.members).where(eq(schema.members.email, "consent@example.org"));
    expect(no!.marketingOptIn).toBe(false); // unticked → not opted in, despite the column default
    expect(yes!.marketingOptIn).toBe(true);
  });

  it("repeats a join that never paid without creating a second account or orphan rows", async () => {
    await startJoin(null, input("dupe@example.org"), { baseUrl: "https://x" });
    const res = await startJoin(null, input("dupe@example.org"), { baseUrl: "https://x" });
    // 🛑 NOT `email_taken`, and that is the point rather than a relaxation: an
    // archived address reaches Checkout on every attempt, so an unknown one
    // refused on its second attempt would name the Society's former members
    // (tests/integration/join-oracle). The invariant this test is for is what
    // the rows below check: pressing twice must leave ONE of everything.
    expect(res).toMatchObject({ ok: true, isNew: false, rejoin: false, resume: true });

    const members = await db.select().from(schema.members).where(eq(schema.members.email, "dupe@example.org"));
    expect(members).toHaveLength(1);
    const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, members[0]!.id));
    expect(creds).toHaveLength(1);
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, members[0]!.id));
    expect(ms).toHaveLength(1);
  });

  it("survives concurrent signups for the same email (one account, no half-accounts)", async () => {
    const results = await Promise.allSettled([
      startJoin(null, input("race@example.org"), { baseUrl: "https://x" }),
      startJoin(null, input("race@example.org"), { baseUrl: "https://x" }),
      startJoin(null, input("race@example.org"), { baseUrl: "https://x" }),
    ]);
    // 🛑 COUNT THE ACCOUNTS, NOT THE SUCCESSES. A caller whose SELECT lands after
    // the winner's commit resumes the unpaid join, so two of the three can
    // legitimately reach Checkout. Which one you get is a race and must not be
    // asserted. Exactly one CREATE is not a race — the unique email index
    // decides it — and it is the fact this test is for.
    const created = results.filter((r) => r.status === "fulfilled" && r.value.ok && r.value.isNew).length;
    expect(created).toBe(1);

    const members = await db.select().from(schema.members).where(eq(schema.members.email, "race@example.org"));
    expect(members).toHaveLength(1);
    // Exactly one credential + one membership — no orphans from the losers.
    const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, members[0]!.id));
    expect(creds).toHaveLength(1);
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, members[0]!.id));
    expect(ms).toHaveLength(1);
  });

  // The guard itself, against a REAL absent key rather than the stub above:
  // vitest.resetModules + a deleted env var re-evaluates services/stripe.ts with
  // no key, which is production's state today. Nothing may be written.
  it("refuses to start a join while Stripe is dormant, and writes nothing", async () => {
    const key = process.env["STRIPE_SECRET_KEY"];
    delete process.env["STRIPE_SECRET_KEY"];
    vi.resetModules();
    try {
      const { startJoin: dormantJoin } = await import("../../src/services/membership.js");
      const res = await dormantJoin(null, input("dormant@example.org"), { baseUrl: "https://x" });
      expect(res).toEqual({ ok: false, reason: "payments_not_live" });

      const rows = await db.select().from(schema.members).where(eq(schema.members.email, "dormant@example.org"));
      expect(rows, "a refused join must leave no member behind").toHaveLength(0);
    } finally {
      if (key !== undefined) process.env["STRIPE_SECRET_KEY"] = key;
      vi.resetModules();
    }
  });
});
