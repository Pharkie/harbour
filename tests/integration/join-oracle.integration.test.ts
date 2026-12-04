import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHAT /api/membership/join TELLS A STRANGER ABOUT AN ADDRESS.
 *
 * The rejoin (services/membership.ts) writes nothing before the payment, on the
 * stated ground that "this must not become a way to ask the site whether an
 * address was once a member". Pressing the button twice is the probe: if an
 * archived address reached Stripe on both attempts while an unknown one reached
 * Stripe once and was then refused `email_taken` by the account its own first
 * attempt had created, "still goes to checkout when you try again" would name
 * the former members.
 *
 * 🛑 SO THESE TESTS ASSERT AN EQUALITY, NOT A FEATURE, and the pair is the
 * point: an unknown address and an archived one must be indistinguishable at
 * the route, AND a current member must still be refused. A change that
 * equalised everything by sending every address to Stripe would pass half of
 * them, and would be a worse defect than the one they exist for.
 *
 * Driven through the REAL route rather than `startJoin`, because the observable
 * is the route's: the redirect a caller can see, and the counter it spends.
 *
 * Stripe is faked, never called. The key is read into a module-level const at
 * import, so it is stubbed BEFORE the dynamic imports and the SDK is replaced.
 */
const checkoutUrl = "https://checkout.stripe.test/session";

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    checkout = {
      sessions: {
        create: async () => ({ id: "cs_fake", url: checkoutUrl }),
        // A second press closes the page the first opened, for an unknown
        // address and an archived one alike (`closeEarlierMembershipCheckout`).
        retrieve: async (id: string) => ({ id, mode: "subscription", status: "open" }),
        expire: async (id: string) => ({ id, mode: "subscription", status: "expired" }),
      },
    };
    subscriptions = {
      retrieve: async () => {
        throw new Error("no subscription");
      },
      cancel: async () => ({ id: "sub_fake", status: "canceled" }),
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the join form as an oracle (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/membership/join.js");
  let auth: typeof import("../../src/services/auth.js");

  const PASSWORD = "correct horse battery staple";
  const TIER = "uk-member";

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/membership/join.js");
    auth = await import("../../src/services/auth.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    await db
      .insert(schema.membershipTiers)
      .values({ slug: TIER, name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" });
  });

  /**
   * What a prober actually gets back. A minimal Astro APIContext: the route uses
   * request, clientAddress, cookies, url, locals and redirect.
   *
   * `cookies` is recorded rather than ignored, because a Set-Cookie IS part of
   * the observable — see the note on the equality test below.
   */
  const post = async (email: string, opts: { ip?: string; password?: string } = {}) => {
    const body = new FormData();
    body.set("tierSlug", TIER);
    body.set("firstName", "Pro");
    body.set("lastName", "Ber");
    body.set("email", email);
    body.set("password", opts.password ?? PASSWORD);
    const cookiesSet: string[] = [];
    const res = await route.POST({
      request: new Request("http://localhost/api/membership/join", { method: "POST", body }),
      clientAddress: opts.ip ?? "203.0.113.7",
      cookies: { set: (name: string) => cookiesSet.push(name) },
      url: new URL("http://localhost/api/membership/join"),
      locals: { actor: null },
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    return { location: res.headers.get("location"), status: res.status, cookiesSet };
  };

  const memberBy = async (email: string) => (await db.select().from(schema.members).where(eq(schema.members.email, email)))[0];

  /** A person as the auto-archive job leaves them: filed away, cannot sign in. */
  async function anArchivedPerson(email: string) {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "Arch", lastName: "Ived", filingState: "archived", archivedAt: new Date("2026-01-01") })
      .returning();
    await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword(PASSWORD) });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: (await tierId())!, status: "lapsed", renewalType: "manual" });
    return m!.id;
  }

  const tierId = async () => (await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, TIER)))[0]?.id;

  // ── The equality ───────────────────────────────────────────────────────────

  it("🛑 answers an unknown address and an archived one identically, on the first press and every press after", async () => {
    await anArchivedPerson("was.a.member@example.org");

    // First press. Both reach Stripe — the rejoin was built for that half — and
    // 🛑 NEITHER COMES BACK WITH A COOKIE. A route that signed a new joiner in
    // here would answer an unknown address with a `harbour_session` Set-Cookie
    // and an archived one never: one press, one response header, and the form
    // names the Society's former members. Nobody is signed in until they have paid,
    // and this assertion is what holds it shut. It fails on a route that issues
    // a session, whatever else it does.
    const archivedFirst = await post("was.a.member@example.org");
    const unknownFirst = await post("never.heard.of.them@example.org");

    expect(archivedFirst.location).toBe(checkoutUrl);
    expect(unknownFirst.location).toBe(archivedFirst.location);
    expect(archivedFirst.cookiesSet).toEqual([]);
    expect(unknownFirst.cookiesSet).toEqual([]);

    // Second press, where the redirect would tell them apart: the unknown
    // address answering `email_taken` because its own first press made an
    // account, and the archived one answering Stripe again.
    const archivedAgain = await post("was.a.member@example.org");
    const unknownAgain = await post("never.heard.of.them@example.org");

    expect(unknownAgain.location).toBe(archivedAgain.location);
    expect(unknownAgain.location).toBe(checkoutUrl);
    expect(archivedAgain.cookiesSet).toEqual([]);
    expect(unknownAgain.cookiesSet).toEqual([]);
  });

  it("🛑 leaves the archived record untouched however many times it is probed", async () => {
    const id = await anArchivedPerson("untouched@example.org");
    const before = await memberBy("untouched@example.org");

    await post("untouched@example.org");
    await post("untouched@example.org");
    await post("untouched@example.org");

    const after = await memberBy("untouched@example.org");
    expect(after!.filingState).toBe("archived");
    expect(after!.archivedAt).toEqual(before!.archivedAt);
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.status).toBe("lapsed");
  });

  it("🛑 does not grow a row per attempt for the unknown address either", async () => {
    // The first press writes the account, credential and pending membership;
    // every press after it re-enters checkout on what is already there. A
    // resumable state that inserted would be a slower version of the same
    // denial-of-service the rate limit above is for.
    await post("retries@example.org");
    await post("retries@example.org");
    await post("retries@example.org");

    const m = await memberBy("retries@example.org");
    expect(m).toBeTruthy();
    const all = await db.select().from(schema.members).where(eq(schema.members.email, "retries@example.org"));
    expect(all).toHaveLength(1);
    const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, m!.id));
    expect(creds).toHaveLength(1);
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m!.id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.status).toBe("pending");
  });

  it("🛑 never writes the retried password onto the account it did not create", async () => {
    // Somebody who is NOT this person, pressing again with a password of their
    // own choosing. The account exists because the first press made it; the
    // second must not hand it over, here or at the payment.
    await post("mine.now@example.org");
    const m = await memberBy("mine.now@example.org");
    const [before] = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, m!.id));

    const again = await post("mine.now@example.org", { password: "attacker chosen passphrase" });

    const [after] = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, m!.id));
    expect(after!.hashedPassword).toBe(before!.hashedPassword);
    expect(await auth.findLoginMember("mine.now@example.org", "attacker chosen passphrase")).toBeNull();
    // And no session either — a resumed join signs nobody in.
    expect(again.cookiesSet).toEqual([]);
  });

  // ── The half that must NOT be equalised ────────────────────────────────────

  it("still refuses a current member's address", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "current@example.org", firstName: "Cur", lastName: "Rent" })
      .returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: (await tierId())!, status: "active", renewalType: "auto" });

    expect((await post("current@example.org")).location).toBe(`/join?tier=${TIER}&error=email_taken`);
  });

  it("still refuses a lapsed member's address, whose 'sign in to renew' advice is correct", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "lapsed@example.org", firstName: "Lena", lastName: "Prior" })
      .returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: (await tierId())!, status: "lapsed", renewalType: "manual" });

    expect((await post("lapsed@example.org")).location).toBe(`/join?tier=${TIER}&error=email_taken`);
  });

  it("🛑 still refuses somebody who abandoned a renewal, not a join", async () => {
    // A lapsed member who signed in, pressed renew and closed the tab holds the
    // old row AND an unpaid pending one. Asking only "is there an unpaid
    // pending row?" would make every one of them resumable by a stranger typing
    // their address — a wider oracle than the one this file closes.
    const [m] = await db
      .insert(schema.members)
      .values({ email: "half.renewed@example.org", firstName: "Half", lastName: "Renewed" })
      .returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: (await tierId())!, status: "lapsed", renewalType: "manual" });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: (await tierId())!, status: "pending", renewalType: "auto" });

    expect((await post("half.renewed@example.org")).location).toBe(`/join?tier=${TIER}&error=email_taken`);
  });

  it("still refuses the losing side of a merge", async () => {
    await db.insert(schema.members).values({
      email: "merged@example.org",
      firstName: "Mer",
      lastName: "Ged",
      filingState: "archived",
      deletedAt: new Date(),
    });

    expect((await post("merged@example.org")).location).toBe(`/join?tier=${TIER}&error=email_taken`);
  });

  // ── The counter ────────────────────────────────────────────────────────────

  it("🛑 stops after ten presses from one address, and writes nothing on the eleventh", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post(`probe${i}@example.org`, { ip: "198.51.100.4" })).location).toBe(checkoutUrl);
    }

    const over = await post("probe10@example.org", { ip: "198.51.100.4" });
    expect(over.location).toBe(`/join?tier=${TIER}&error=rate`);
    // The refusal happens before startJoin, so the eleventh address is still
    // unknown to Harbour — the counter has to cost the prober the writes too,
    // or it only slows the enumeration down.
    expect(await memberBy("probe10@example.org")).toBeUndefined();
  });

  it("counts the connection, not the address — so one prober cannot lock everybody out", async () => {
    for (let i = 0; i < 11; i++) await post(`flood${i}@example.org`, { ip: "198.51.100.4" });

    // 🛑 A per-EMAIL counter would answer "has anybody tried this one before?",
    // which is the question the rest of this file is about. Per IP, a second
    // person on a different connection is unaffected.
    expect((await post("elsewhere@example.org", { ip: "192.0.2.55" })).location).toBe(checkoutUrl);
  });
});
