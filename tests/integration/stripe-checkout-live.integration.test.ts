import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, paidFor, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

// 🛑 EVERY ONE-OFF CHECKOUT WAS TESTED ONLY AS A REFUSAL.
//
// `createContributionCheckout`, `createCombinedCheckout` and
// `claimCheckoutSession` all begin with `if (!isStripeConfigured())`, and no test
// in the repo had a key — so every existing assertion about them is an assertion
// about the guard. The bodies below it — what is actually SENT to Stripe — had
// never run: not the mode, not the metadata that lets the webhook find its way
// back, not the line items that decide what the buyer is charged.
//
// That matters more here than for the subscription path, because a one-off
// Checkout Session is the ONLY place the contribution id travels. A membership
// can be recovered from the subscription; a £45 ticket whose session forgot its
// `contributionId` is a payment in the bank with nothing to attach it to, and
// nobody finds out until somebody asks why they aren't on the attendee list.
//
// Nothing here reaches Stripe. The SDK is faked and `checkout.sessions.create`
// records its argument instead of sending it — the params ARE the subject, the
// same way `rejoin.integration.test.ts` treats the join metadata.
type SessionParams = {
  mode?: string;
  client_reference_id?: string;
  metadata?: Record<string, string>;
  payment_intent_data?: { metadata?: Record<string, string> };
  customer_email?: string;
  success_url?: string;
  cancel_url?: string;
  line_items?: { quantity?: number; price?: string; price_data?: { currency?: string; unit_amount?: number; product_data?: { name?: string } } }[];
};

const created: SessionParams[] = [];
/** What Stripe would hand back from `checkout.sessions.retrieve`, by id. */
const sessions = new Map<string, Record<string, unknown>>();
let refundReadFails = false;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    // The refund lookup can fail even after the Session says the buyer paid.
    paymentIntents = {
      retrieve: async () => {
        if (refundReadFails) {
          refundReadFails = false;
          throw new Error("Stripe refund lookup unavailable");
        }
        return { latest_charge: { amount_refunded: 0 } };
      },
    };
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
        retrieve: async (id: string) => {
          const s = sessions.get(id);
          if (!s) throw new Error(`No such checkout.session: ${id}`);
          return s;
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();
const URLS = { successUrl: "https://harbour.test/ok", cancelUrl: "https://harbour.test/no" };

describe.skipIf(!hasDb)("one-off Checkout with Stripe live (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let donations: typeof import("../../src/services/donations.js");
  let journal: typeof import("../../src/services/journal.js");
  let events: typeof import("../../src/services/events.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let n = 0;

  beforeAll(async () => {
    // Captured at module scope (src/services/stripe.ts:29), so it is stubbed
    // before the first dynamic import and unstubbed after — an assignment would
    // leak a configured Stripe into whichever file this worker takes next.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    donations = await import("../../src/services/donations.js");
    journal = await import("../../src/services/journal.js");
    events = await import("../../src/services/events.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    sessions.clear();
    refundReadFails = false;
  });

  async function pending(type: "event_ticket" | "donation" | "article_purchase" | "registration_fee", amountPennies: number, memberId: string | null = null) {
    const [c] = await db
      .insert(schema.contributions)
      .values({ type, amountPennies, status: "pending", memberId })
      .returning({ id: schema.contributions.id });
    return c!.id;
  }

  // ── createContributionCheckout ─────────────────────────────────────────────

  describe("createContributionCheckout", () => {
    it("sends a payment session that carries the contribution id THREE ways", async () => {
      const id = await pending("event_ticket", 4500);
      const res = await stripe.createContributionCheckout(id, { ...URLS, customerEmail: "buyer@example.org" });
      expect(res).toEqual({ ok: true, url: "https://checkout.stripe.test/1" });

      const p = created[0]!;
      expect(p.mode).toBe("payment");
      // 🛑 THREE COPIES OF THE ID, AND THAT IS DELIBERATE, not redundancy.
      // `planSettlement` reads `metadata.contributionId` alone (never
      // `client_reference_id`); the payment-intent copy is what makes a refund or a
      // Dashboard dispute traceable back to a row when no session is to hand. Each
      // has a different reader, so each is asserted.
      expect(p.metadata).toMatchObject({ contributionId: id, contributionType: "event_ticket" });
      expect(p.client_reference_id).toBe(id);
      expect(p.payment_intent_data?.metadata).toEqual({ contributionId: id });
      expect(p.customer_email).toBe("buyer@example.org");
      expect(p.success_url).toBe(URLS.successUrl);
      expect(p.cancel_url).toBe(URLS.cancelUrl);
    });

    it("prices the line from the ROW, in its own currency, under a name a buyer recognises", async () => {
      const id = await pending("event_ticket", 4500);
      await stripe.createContributionCheckout(id, { ...URLS, customerEmail: null });
      // Pennies, not pounds: the unit is Stripe's and getting it wrong by a factor
      // of a hundred is the classic way to charge £4,500 for a £45 ticket.
      expect(created[0]!.line_items).toEqual([
        { quantity: 1, price_data: { currency: "gbp", unit_amount: 4500, product_data: { name: "Event ticket" } } },
      ]);
    });

    it("names each kind of payment on the Stripe page", async () => {
      // The buyer sees this string and nothing else about what they are paying
      // for. A missing entry falls through to "<organisation> payment", which tells them
      // nothing and reads as a mistake on a card statement.
      for (const [type, name] of [["donation", `Donation to the ${ORG_SHORT_NAME}`], ["article_purchase", "Journal article"], ["registration_fee", "UKCP registration renewal fee"]] as const) {
        created.length = 0;
        await stripe.createContributionCheckout(await pending(type, 5500), { ...URLS, customerEmail: null });
        expect(created[0]!.line_items?.[0]?.price_data?.product_data?.name, type).toBe(name);
      }
    });

    it("refuses an unknown row and an already-paid one WITHOUT creating a session", async () => {
      expect(await stripe.createContributionCheckout("00000000-0000-0000-0000-0000000000ff", { ...URLS })).toEqual({ ok: false, reason: "not_found" });
      const [paid] = await db
        .insert(schema.contributions)
        .values({ type: "event_ticket", amountPennies: 4500, status: "succeeded" })
        .returning({ id: schema.contributions.id });
      expect(await stripe.createContributionCheckout(paid!.id, { ...URLS })).toEqual({ ok: false, reason: "already_paid" });
      // The refusal is only worth anything if nothing was sent — a second session
      // over a settled row is how somebody gets charged twice.
      expect(created).toHaveLength(0);
    });
  });

  // ── createCombinedCheckout ─────────────────────────────────────────────────

  // 🛑 THE LINES MUST ADD UP TO WHAT SETTLEMENT EXPECTS. Settlement refuses a
  // payment that charged anything else, and its fixtures derive `amount_total`
  // from the rows, so only a builder test can catch a builder that drifts.
  describe("what each builder charges is what settlement expects", () => {
    const charged = (p: SessionParams) => (p.line_items ?? []).reduce((n, l) => n + (l.price_data?.unit_amount ?? 0) * (l.quantity ?? 1), 0);

    it("a single contribution: one line, the row's amount and currency", async () => {
      const id = await pending("donation", 1337);
      await stripe.createContributionCheckout(id, { ...URLS });
      const { contributionsOwed } = await import("../../src/services/stripe-settlement-amount.js");
      const { owed } = await contributionsOwed([id]);
      expect(charged(created[0]!)).toBe(owed!.pennies);
      expect(created[0]!.line_items![0]!.price_data!.currency).toBe(owed!.currency);
    });

    it("a combined booking: the lines sum to the rows' sum", async () => {
      const a = await pending("event_ticket", 4500);
      const b = await pending("donation", 700);
      await stripe.createCombinedCheckout([a, b], { ...URLS });
      const { contributionsOwed } = await import("../../src/services/stripe-settlement-amount.js");
      const { owed } = await contributionsOwed([a, b]);
      expect(charged(created[0]!)).toBe(owed!.pennies);
      expect(created[0]!.line_items!.every((l) => l.price_data!.currency === owed!.currency)).toBe(true);
    });

    it("a membership: the Price is the tier's, and the amount owed is stamped from the same tier", async () => {
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" }).returning();
      const [m] = await db.insert(schema.members).values({ email: "joiner@example.org", firstName: "Jo", lastName: "Iner" }).returning();
      await stripe.createMembershipCheckout({ memberId: m!.id, tierId: tier!.id, stripePriceId: "price_uk", successUrl: URLS.successUrl, cancelUrl: URLS.cancelUrl });
      const { tierOwed } = await import("../../src/services/stripe-settlement-amount.js");
      const owed = await tierOwed(tier!.id);
      expect(created[0]!.line_items).toEqual([{ price: "price_uk", quantity: 1 }]);
      expect(created[0]!.metadata).toMatchObject({ owedPennies: String(owed!.pennies), owedCurrency: owed!.currency });
    });
  });

  describe("createCombinedCheckout", () => {
    it("carries the companions in metadata, comma-joined, with the primary out of the list", async () => {
      // 🛑 THE ONLY THING STOPPING A DONATION SITTING `pending` FOR EVER while the
      // money is in the bank. The webhook settles what metadata names; a gift left
      // out of `alsoContributionIds` is paid for and never recorded, and the
      // ledger and the bank disagree by exactly that amount.
      const ticket = await pending("event_ticket", 4500);
      const gift = await pending("donation", 1000);
      const res = await stripe.createCombinedCheckout([ticket, gift], { ...URLS, customerEmail: "buyer@example.org" });
      expect(res.ok).toBe(true);

      const p = created[0]!;
      expect(p.metadata?.contributionId).toBe(ticket);
      expect(p.metadata?.contributionType).toBe("event_ticket");
      expect(p.metadata?.alsoContributionIds).toBe(gift);
      expect(p.client_reference_id).toBe(ticket);
      // The primary rides in the payment intent alone — the whole point of the
      // split is that follow-on effects attach to the ticket, not to the gift.
      expect(p.payment_intent_data?.metadata).toEqual({ contributionId: ticket });
    });

    it("keeps the CALLER'S order, whatever order the database returns the rows in", async () => {
      // 🛑 THE PRIMARY MUST STAY FIRST (src/services/stripe.ts, the `ordered`
      // line). `applySettlement` runs the guest-account linkage and the fee
      // marking against the PRIMARY row only, so a reordering silently attaches a
      // stranger's new account to their donation instead of their ticket.
      //
      // The rows are inserted gift-first so an `inArray` select that returned them
      // in insertion or id order would put the gift first — i.e. this fails if the
      // re-ordering step is ever dropped, rather than passing by luck.
      const gift = await pending("donation", 1000);
      const ticket = await pending("event_ticket", 4500);
      await stripe.createCombinedCheckout([ticket, gift], { ...URLS });

      const p = created[0]!;
      expect(p.metadata?.contributionId).toBe(ticket);
      expect(p.metadata?.alsoContributionIds).toBe(gift);
      // And the line items follow the same order, so the buyer reads the ticket
      // first and the gift under it.
      expect(p.line_items?.map((l) => l.price_data?.unit_amount)).toEqual([4500, 1000]);
      expect(p.line_items?.map((l) => l.price_data?.product_data?.name)).toEqual(["Event ticket", `Donation to the ${ORG_SHORT_NAME}`]);
    });

    it("omits alsoContributionIds entirely when there is only one row", async () => {
      // `planSettlement` splits this string on commas, so an empty one would plan
      // a settlement for `""` — the reason the key is absent rather than blank.
      await stripe.createCombinedCheckout([await pending("event_ticket", 4500)], { ...URLS });
      expect(created[0]!.metadata).not.toHaveProperty("alsoContributionIds");
    });

    it("refuses the whole set if ANY row is missing or already paid", async () => {
      const ticket = await pending("event_ticket", 4500);
      expect(await stripe.createCombinedCheckout([ticket, "00000000-0000-0000-0000-0000000000ff"], { ...URLS })).toEqual({ ok: false, reason: "not_found" });

      const [paidGift] = await db
        .insert(schema.contributions)
        .values({ type: "donation", amountPennies: 1000, status: "succeeded" })
        .returning({ id: schema.contributions.id });
      expect(await stripe.createCombinedCheckout([ticket, paidGift!.id], { ...URLS })).toEqual({ ok: false, reason: "already_paid" });
      // All-or-nothing: charging for the half that was still pending would leave
      // the buyer paying for a ticket whose gift they had already given.
      expect(created).toHaveLength(0);
    });
  });

  // ── claimCheckoutSession ───────────────────────────────────────────────────

  describe("closing the earlier page: a refused payment is not a paid one", () => {
    it("payment mode: a Session that charged the wrong amount answers unknown, and the row stays pending", async () => {
      const id = await pending("registration_fee", 5500);
      await db.update(schema.contributions).set({ metadata: { checkoutSessionId: "cs_old" } }).where(eq(schema.contributions.id, id));
      const held = { id: "cs_old", mode: "payment", status: "complete", payment_status: "paid", metadata: { contributionId: id }, payment_intent: "pi_old" };
      sessions.set("cs_old", { ...held, amount_total: 100, currency: "gbp" });
      expect(await stripe.closeEarlierCheckout(id)).toBe("unknown");
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status).toBe("pending");
      // The same Session at the right amount is paid.
      sessions.set("cs_old", { ...held, ...(await paidFor([id])) });
      expect(await stripe.closeEarlierCheckout(id)).toBe("paid");
    });

    it("subscription mode: a membership Session below the tier's price answers unknown, and nothing activates", async () => {
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" }).returning();
      const [m] = await db.insert(schema.members).values({ email: "closer@example.org", firstName: "Clo", lastName: "Ser", membershipCheckoutSessionId: "cs_sub" }).returning();
      const session = { id: "cs_sub", status: "complete", mode: "subscription", payment_status: "paid", subscription: "sub_x", customer: "cus_x", metadata: { memberId: m!.id, tierId: tier!.id }, amount_total: 100, currency: "gbp", created: Math.floor(Date.now() / 1000) };
      sessions.set("cs_sub", session);
      expect(await stripe.closeEarlierMembershipCheckout(m!.id)).toBe("unknown");
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m!.id))).toHaveLength(0);
      sessions.set("cs_sub", { ...session, amount_total: 5000 });
      expect(await stripe.closeEarlierMembershipCheckout(m!.id)).toBe("paid");
    });
  });

  describe("claimCheckoutSession — the success redirect", () => {
    /** A paid Checkout Session as Stripe would return it on the success redirect. */
    const paidSession = async (id: string, contributionId: string, extra: Record<string, unknown> = {}) =>
      sessions.set(id, {
        id,
        mode: "payment",
        payment_status: "paid",
        metadata: { contributionId },
        payment_intent: "pi_claimed",
        customer_details: { email: "buyer@example.org", name: "A Buyer" },
        ...(await paidFor([contributionId])),
        ...extra,
      });

    it("settles the contribution and hands back the buyer, ONCE", async () => {
      // 🛑 FIRST CLAIM ONLY: the caller gives the browser a grant to read the
      // purchase. A success URL is pasted into chats and lives in browser
      // history, so a second claim that reported `alreadyClaimed: false` would
      // give the article to whoever opened the link.
      const [member] = await db
        .insert(schema.members)
        .values({ email: `buyer-${n++}@example.org`, firstName: "A", lastName: "Buyer" })
        .returning({ id: schema.members.id });
      const id = await pending("article_purchase", 800, member!.id);
      await paidSession("cs_claim_1", id);

      const first = await stripe.claimCheckoutSession("cs_claim_1");
      // Nobody is signed in from here; the first claim may grant the purchase.
      expect(first).toEqual({ ok: true, contributionId: id, memberId: member!.id, alreadyClaimed: false, grantable: id });
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status).toBe("succeeded");
      expect(row!.stripePaymentIntentId).toBe("pi_claimed");

      const second = await stripe.claimCheckoutSession("cs_claim_1");
      expect(second).toEqual({ ok: true, contributionId: id, memberId: member!.id, alreadyClaimed: true, grantable: null });
      const third = await stripe.claimCheckoutSession("cs_claim_1");
      expect(third.ok && third.alreadyClaimed).toBe(true);
    });

    it("gives a paid buyer their first claim even when Stripe cannot read the charge's refunds", async () => {
      const [member] = await db
        .insert(schema.members)
        .values({ email: "buyer@example.org", firstName: "A", lastName: "Buyer" })
        .returning({ id: schema.members.id });
      const id = await pending("article_purchase", 800, member!.id);
      await paidSession("cs_refund_read_failed", id);
      refundReadFails = true;

      expect(await stripe.claimCheckoutSession("cs_refund_read_failed")).toEqual({
        ok: true, contributionId: id, memberId: member!.id, alreadyClaimed: false, grantable: id,
      });
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status).toBe("succeeded");
      expect(row!.stripePaymentIntentId).toBe("pi_claimed");
      expect(refundReadFails).toBe(false);

      expect(await stripe.claimCheckoutSession("cs_refund_read_failed")).toEqual({
        ok: true, contributionId: id, memberId: member!.id, alreadyClaimed: true, grantable: null,
      });
    });

    it("🛑 a payment that did not match what was owed is not claimed: no grant, no 'purchased', the row stays pending", async () => {
      const id = await pending("article_purchase", 800);
      await paidSession("cs_short", id, { amount_total: 100 });
      expect(await stripe.claimCheckoutSession("cs_short")).toEqual({ ok: false, refused: true });
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status).toBe("pending");
      expect(row!.metadata?.claimedAt).toBeUndefined();
    });

    it("refuses anything that is not a paid one-off session", async () => {
      const id = await pending("article_purchase", 800);
      // Not a session id at all — refused before a network call, so a hand-typed
      // ?session_id= cannot make Harbour ask Stripe about arbitrary strings.
      expect(await stripe.claimCheckoutSession("not-a-session")).toEqual({ ok: false });
      // Stripe does not know it.
      expect(await stripe.claimCheckoutSession("cs_never_existed")).toEqual({ ok: false });
      // Known, but not paid: an abandoned checkout must not grant the article.
      sessions.set("cs_unpaid", { id: "cs_unpaid", mode: "payment", payment_status: "unpaid", metadata: { contributionId: id } });
      expect(await stripe.claimCheckoutSession("cs_unpaid")).toEqual({ ok: false });
      // A subscription session belongs to the webhook's membership path, not here.
      sessions.set("cs_sub", { id: "cs_sub", mode: "subscription", payment_status: "paid", metadata: { contributionId: id } });
      expect(await stripe.claimCheckoutSession("cs_sub")).toEqual({ ok: false });

      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status, "nothing was settled by a refused claim").toBe("pending");
    });
  });

  // ── the callers ────────────────────────────────────────────────────────────

  describe("the callers reach Checkout with the right session", () => {
    it("a donation: services/donations.ts hands back the URL it was given", async () => {
      const res = await donations.createDonationCheckout(null, { amountPennies: 2500, fund: "general" }, URLS);
      expect(res).toEqual({ ok: true, checkoutUrl: "https://checkout.stripe.test/1" });
      const p = created[0]!;
      expect(p.mode).toBe("payment");
      expect(p.metadata?.contributionType).toBe("donation");
      expect(p.line_items?.[0]?.price_data?.unit_amount).toBe(2500);
      // The pending row exists and is the one named in the session, so the webhook
      // has something to settle.
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, p.metadata!.contributionId!));
      expect(row!.type).toBe("donation");
      expect((row!.metadata as { fund?: string }).fund).toBe("general");
    });

    it("a journal article: services/journal.ts prices from Settings, not from a literal", async () => {
      // The price is Settings → Journal, not a literal in the service: `getJournalPrices`
      // throws when it is unset, so an article bought at the wrong price would be a
      // configuration fault rather than a code one, and this pins which.
      await db.update(schema.appSettings).set({ journalArticlePricePennies: 800, journalIssuePricePennies: 2000 });
      const [issue] = await db
        .insert(schema.journalIssues)
        .values({ volume: 37, number: 2, title: "Vol 37 No 2", slug: `37-2-${n++}` })
        .returning({ id: schema.journalIssues.id });
      const [article] = await db
        .insert(schema.journalArticles)
        .values({ issueId: issue!.id, title: "An Article", slug: `an-article-${n++}`, access: "paywall", publishedAt: new Date("2025-01-01T00:00:00Z") })
        .returning({ id: schema.journalArticles.id });

      const res = await journal.purchaseArticle(null, article!.id, URLS);
      expect(res.ok && res.checkoutUrl).toBe("https://checkout.stripe.test/1");
      expect(created[0]!.line_items?.[0]?.price_data?.unit_amount).toBe(800);
      expect(created[0]!.metadata?.contributionType).toBe("article_purchase");
    });

    it("an event booking with a gift goes through the COMBINED session, not two", async () => {
      // 🛑 THE BRANCH IN THE ROUTE, exercised for the first time. `ids.length > 1`
      // picks `createCombinedCheckout`; below that it is one session per
      // contribution, which would charge the booker twice and send them to two
      // Stripe pages in a row.
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Conference", slug: `c-${n++}`, startsAt: new Date(Date.now() + 7 * 86_400_000), published: true, bookingOpen: true, donationsEnabled: true })
        .returning();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 0 });

      const res = await bookRoute.POST({
        params: { id: ev!.id },
        request: new Request(`http://localhost/api/events/${ev!.id}/book`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketLabel: "Standard", attendeeName: "Jane Smith", attendeeEmail: "jane@example.com", donationPennies: 1000 }),
        }),
        locals: {},
        redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);

      const body = (await res.json()) as { checkoutUrl?: string };
      expect(body.checkoutUrl, "the island is handed a URL to navigate to").toBe("https://checkout.stripe.test/1");
      expect(created, "one session, not one per contribution").toHaveLength(1);

      const p = created[0]!;
      expect(p.line_items?.map((l) => l.price_data?.unit_amount)).toEqual([4500, 1000]);
      expect(p.metadata?.alsoContributionIds, "the gift is named, so the webhook settles it too").toBeTruthy();
      // The ticket is the primary, per the route's own ordering.
      const [primary] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, p.metadata!.contributionId!));
      expect(primary!.type).toBe("event_ticket");
      // And the buyer's email reaches Stripe, so the receipt goes to the person
      // who paid rather than nobody.
      expect(p.customer_email).toBe("jane@example.com");
    });

    it("an event booking with NO gift uses the single-contribution session", async () => {
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Seminar", slug: `s-${n++}`, startsAt: new Date(Date.now() + 7 * 86_400_000), published: true, bookingOpen: true, donationsEnabled: false })
        .returning();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 0 });

      await bookRoute.POST({
        params: { id: ev!.id },
        request: new Request(`http://localhost/api/events/${ev!.id}/book`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketLabel: "Standard", attendeeName: "Sam Jones", attendeeEmail: "sam@example.com" }),
        }),
        locals: {},
        redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);

      expect(created).toHaveLength(1);
      expect(created[0]!.metadata).not.toHaveProperty("alsoContributionIds");
      expect(created[0]!.line_items).toHaveLength(1);
    });

    it("a FREE booking never reaches Stripe at all", async () => {
      // The place is reserved and settled on the spot. A £0 line item is rejected
      // by Stripe outright, so this is a refusal that has to happen in Harbour.
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Open evening", slug: `f-${n++}`, startsAt: new Date(Date.now() + 7 * 86_400_000), published: true, bookingOpen: true, donationsEnabled: false })
        .returning();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Free", pricePennies: 0, audience: "public", position: 0 });

      const res = await bookRoute.POST({
        params: { id: ev!.id },
        request: new Request(`http://localhost/api/events/${ev!.id}/book`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketLabel: "Free", attendeeName: "Free Person", attendeeEmail: "free@example.com" }),
        }),
        locals: {},
        redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);

      expect((await res.json()).checkoutUrl).toBeUndefined();
      expect(created).toHaveLength(0);
      const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "free@example.com"));
      const rows = await db
        .select()
        .from(schema.contributions)
        .where(and(eq(schema.contributions.memberId, person!.id), eq(schema.contributions.type, "event_ticket")));
      expect(rows[0]!.status).toBe("succeeded");
    });

    it("the events service itself is untouched by the key — only the ROUTE talks to Stripe", async () => {
      // Guarding the layering rather than a behaviour: `bookEvent` records rows and
      // nothing else, which is why a booking survives a Stripe outage as a
      // reserved place. If a session ever appears from a bare service call, the
      // refusal path above stops being reachable.
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Workshop", slug: `w-${n++}`, startsAt: new Date(Date.now() + 7 * 86_400_000), published: true, bookingOpen: true, donationsEnabled: true })
        .returning();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 0 });
      const res = await events.bookEvent(null, ev!.id, { ticketLabel: "Standard", attendeeName: "Direct Caller", attendeeEmail: "direct@example.com" });
      expect(res.ok).toBe(true);
      expect(created).toHaveLength(0);
    });
  });
});
