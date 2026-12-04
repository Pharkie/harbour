import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 A PURCHASE IS NOT A PASSWORD.
//
// A signed-out reader buys an article and Stripe's page asks for an email. If
// the success redirect (`/api/journal/purchase/claim`) signed the browser in as
// whoever owned that email, anybody who knew a member's or a staff member's
// address could pay £8, type it on Stripe's page and come back signed in as
// them: no password, and no second factor, because a session records nothing
// about 2FA.
//
// The rule: the success page signs somebody in only when THIS payment made
// their account. An account that already existed signs in the ordinary way; the
// purchase is still recorded against it, and the purchase email carries a link.
//
// These drive the real route handler against a real database. Nothing reaches
// Stripe: `checkout.sessions.retrieve` answers from the map below.

const sessionsById = new Map<string, Record<string, unknown>>();

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    checkout = {
      sessions: {
        retrieve: async (id: string) => {
          const s = sessionsById.get(id);
          if (!s) throw new Error(`No such checkout.session: ${id}`);
          return s;
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

type CookieSet = { name: string; value: string };

describe.skipIf(!hasDb)("the article-purchase success page signs in only a buyer it just created (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let claimRoute: typeof import("../../src/pages/api/journal/purchase/claim.js");
  let n = 0;

  beforeAll(async () => {
    // Read at module scope by services/stripe.ts, so stubbed before the import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    claimRoute = await import("../../src/pages/api/journal/purchase/claim.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sessionsById.clear();
  });

  /** A guest's pending article purchase, paid on Stripe's page with `email`. */
  async function paidGuestPurchase(email: string): Promise<{ sessionId: string; contributionId: string }> {
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "article_purchase", amountPennies: 800, status: "pending", memberId: null })
      .returning({ id: schema.contributions.id });
    const sessionId = `cs_guest_${++n}`;
    sessionsById.set(sessionId, {
      id: sessionId,
      mode: "payment",
      payment_status: "paid",
      metadata: { contributionId: c!.id },
      payment_intent: `pi_guest_${n}`,
      customer_details: { email, name: "Typed On Stripe" },
    });
    return { sessionId, contributionId: c!.id };
  }

  /** Open the success page as a signed-out browser would. */
  async function openSuccessPage(sessionId: string, back = "/journal/some-article") {
    const set: CookieSet[] = [];
    const url = new URL(`http://localhost/api/journal/purchase/claim?back=${encodeURIComponent(back)}&session_id=${sessionId}`);
    const res = await claimRoute.GET({
      url,
      locals: {},
      cookies: { set: (name: string, value: string) => set.push({ name, value }) },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    return { res, set };
  }

  async function sessionsFor(memberId: string) {
    return db.select().from(schema.sessions).where(eq(schema.sessions.memberId, memberId));
  }

  async function existing(email: string, role: "member" | "superadmin" = "member") {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Already", lastName: "Here" }).returning({ id: schema.members.id });
    if (role !== "member") await grantRoles(m!.id, [role]);
    return m!.id;
  }

  it("an existing member's email: the purchase is theirs, the browser is NOT signed in as them", async () => {
    const victim = await existing("member@example.org");
    const { sessionId, contributionId } = await paidGuestPurchase("member@example.org");

    const { res, set } = await openSuccessPage(sessionId);

    expect(res.status).toBe(303);
    // The ordinary door, and back to the article afterwards.
    expect(res.headers.get("location")).toBe(`/sign-in?next=${encodeURIComponent("/journal/some-article?purchased=1")}`);
    expect(set, "no session cookie for somebody else's account").toEqual([]);
    expect(await sessionsFor(victim), "no session row minted either").toHaveLength(0);
    // Still recorded against them: they sign in normally and it is there.
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, contributionId));
    expect(c!.status).toBe("succeeded");
    expect(c!.memberId).toBe(victim);
  });

  it("a staff member's email: no session, whatever the role", async () => {
    const admin = await existing("chair@example.org", "superadmin");
    const { sessionId } = await paidGuestPurchase("chair@example.org");

    const { set } = await openSuccessPage(sessionId);

    expect(set).toEqual([]);
    expect(await sessionsFor(admin)).toHaveLength(0);
  });

  it("the address typed differently (case, spaces) still finds the existing account and still signs nobody in", async () => {
    const victim = await existing("member@example.org");
    const { sessionId } = await paidGuestPurchase("  Member@Example.ORG ");

    const { set } = await openSuccessPage(sessionId);

    expect(set).toEqual([]);
    expect(await sessionsFor(victim)).toHaveLength(0);
  });

  it("a brand-new email: the account is made from the payment and the browser is signed in, as before", async () => {
    const { sessionId, contributionId } = await paidGuestPurchase("new-reader@example.org");

    const { res, set } = await openSuccessPage(sessionId);

    expect(res.headers.get("location")).toBe("/journal/some-article?purchased=1");
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, contributionId));
    const [buyer] = await db.select().from(schema.members).where(eq(schema.members.email, "new-reader@example.org"));
    expect(c!.memberId).toBe(buyer!.id);
    expect(set.map((s) => s.name)).toEqual(["harbour_session"]);
    expect(await sessionsFor(buyer!.id)).toHaveLength(1);
  });

  it("a brand-new email whose webhook landed first: still signed in (the webhook made the account for this payment)", async () => {
    const { sessionId, contributionId } = await paidGuestPurchase("quick-webhook@example.org");
    // The webhook's own settlement, before the browser gets back.
    await stripe.applySettlement({
      kind: "settle_contribution",
      contributionId,
      paymentIntentId: "pi_webhook",
      invoiceId: null,
      customerEmail: "quick-webhook@example.org",
      customerName: "Quick Webhook",
    });

    const { set } = await openSuccessPage(sessionId);

    const [buyer] = await db.select().from(schema.members).where(eq(schema.members.email, "quick-webhook@example.org"));
    expect(set.map((s) => s.name)).toEqual(["harbour_session"]);
    expect(await sessionsFor(buyer!.id)).toHaveLength(1);
  });

  it("a replayed success URL for a brand-new buyer signs nobody in the second time", async () => {
    const { sessionId } = await paidGuestPurchase("replayed@example.org");
    await openSuccessPage(sessionId);

    const { set } = await openSuccessPage(sessionId);

    expect(set).toEqual([]);
  });

  it("never redirects off the site, whatever `back` says", async () => {
    // `/\evil.example` passed the old "starts with / but not //" test, and every
    // browser reads it as https://evil.example/.
    for (const back of ["/\\evil.example", "//evil.example", "https://evil.example", "/%5Cevil.example"]) {
      const { res } = await openSuccessPage("not-a-session", back);
      expect(res.headers.get("location"), back).toBe("/journal");
    }
  });
});
