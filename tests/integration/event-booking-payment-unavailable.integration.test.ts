import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHAT AN EVENT BOOKING LEAVES BEHIND WHEN STRIPE WILL NOT TAKE THE MONEY.
 *
 * 🛑 NOT "A SEAT, A PENDING CHARGE, AND THE WORD 'BOOKED'". `bookEvent` writes
 * the places and the `pending` contribution before Checkout, because the
 * Checkout Session is built FROM those contribution ids. So when Stripe refuses,
 * a route that fell through to `booked=` would tell the person their place was
 * booked, show the event a seat down, and leave a charge nobody will pay.
 *
 * `openCheckoutSession` turns a `StripeError` into `{ ok: false, reason:
 * "stripe_error" }`, beside `not_found`, `already_paid` and `no_session_url`.
 * On any of them the booking is released, seats and money: if no-one can pay,
 * no-one is booked. The panel says the join's sentence.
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
const created: { metadata?: Record<string, string>; line_items?: unknown[] }[] = [];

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
const DAY = 86_400_000;

describe.skipIf(!hasDb)("an event booking Stripe will not take (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let n = 0;

  beforeAll(async () => {
    // Captured at module scope in src/services/stripe.ts, so it is stubbed before
    // the first dynamic import — an assignment would leak a configured Stripe
    // into whichever file this worker takes next. And without it `bookEvent`
    // refuses a paid booking `payments_not_live` long before Stripe is asked, so
    // every test here would pass while proving nothing.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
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

  /** A published, bookable event with one priced tier. `capacity` is the thing
   *  the release has to leave alone, so it is a parameter. */
  async function paidEvent(opts: { capacity?: number; donationsEnabled?: boolean; pricePennies?: number } = {}) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Existential Perspectives on Loss",
        slug: `loss-${n++}-${Date.now()}`,
        startsAt: new Date(Date.now() + 7 * DAY),
        published: true,
        bookingOpen: true,
        donationsEnabled: opts.donationsEnabled ?? false,
        capacity: opts.capacity ?? null,
      })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: opts.pricePennies ?? 4500, audience: "public", position: 0 });
    return ev!;
  }

  /** The island's shape: JSON in, JSON out. */
  const bookAsIsland = (eventId: string, body: Record<string, unknown>) =>
    bookRoute.POST({
      params: { id: eventId },
      request: new Request(`http://localhost/api/events/${eventId}/book`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      locals: {},
      redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  /** The scripting-off shape: a form POST, answered with a 303 back to the page. */
  const bookAsForm = (eventId: string, fields: Record<string, string>) =>
    bookRoute.POST({
      params: { id: eventId },
      request: new Request(`http://localhost/api/events/${eventId}/book`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }),
      locals: {},
      redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  const auditRows = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.booking_payment_unavailable"));
  const tickets = () => db.select().from(schema.eventTickets);
  const money = () => db.select().from(schema.contributions);

  const REFUSED = { ok: false, reason: "payment_unavailable" };

  // ── the island ─────────────────────────────────────────────────────────────

  it("answers a refusal rather than the word booked", async () => {
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    const res = await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    // 🛑 ON `origin/main` THIS BODY IS THE WHOLE SUCCESSFUL BookResult — `ok:
    // true`, a quantity, a contribution id — and the panel renders it as a
    // confirmed place.
    expect(await res.json()).toEqual(REFUSED);
    // Not 400: nothing about the request was wrong. Not 500 either — a refusal is
    // an answer.
    expect(res.status).toBe(503);
  });

  it("leaves NO seat and NO pending charge behind", async () => {
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    // Asked of the whole tables rather than of ids we deliberately do not have
    // back: the database was reset, so the honest question is whether it gained
    // anything at all.
    expect(await tickets(), "a place nobody can pay for is not a place").toHaveLength(0);
    expect(await money(), "and money owed against nothing is not money").toHaveLength(0);
  });

  it("leaves the LAST seat free, so the next person can have it", async () => {
    // 🛑 THE POINT OF RELEASING RATHER THAN FLAGGING. Capacity is the shared
    // thing: a held seat nobody paid for is a seat taken off everybody else. An
    // event with room for one is the sharpest way to ask.
    const ev = await paidEvent({ capacity: 1 });
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    expect(await (await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeEmail: "first@example.org" })).json()).toEqual(REFUSED);

    sessionRefusal = null;
    const second = await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeEmail: "second@example.org" });

    const body = (await second.json()) as { ok?: boolean; checkoutUrl?: string; reason?: string };
    expect(body.reason, "`full` here would mean the refused booking is still holding the room").toBeUndefined();
    expect(body.ok).toBe(true);
    expect(body.checkoutUrl).toBe("https://checkout.stripe.test/1");
  });

  it("lets the SAME person try again, with nothing in their way", async () => {
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
    await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    sessionRefusal = null;
    const second = await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    expect(((await second.json()) as { checkoutUrl?: string }).checkoutUrl).toBe("https://checkout.stripe.test/1");
    expect(await tickets(), "one place, from the attempt that worked").toHaveLength(1);
  });

  it("keeps the person it created, because a contact with no seat blocks nothing", async () => {
    // Pinned so a later change to this is a decision rather than a drift. Unlike
    // the join's half-made account — which took the email and made "try again"
    // impossible — `findOrCreatePerson` matches on the address first, so the
    // retry above reuses this row rather than tripping over it.
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "ruth@example.org"));
    expect(person, "they are somebody we now know of, and reachable").toBeTruthy();
    expect(person!.filingState, "a contact, not a member").toBe("contact");
  });

  // ── the ticket + gift road ─────────────────────────────────────────────────

  it("takes back BOTH lines when the combined session is refused", async () => {
    // 🛑 THE OTHER BRANCH IN THE ROUTE. `ids.length > 1` picks
    // `createCombinedCheckout`, and a release that only knew about the ticket
    // would leave a £10 donation sitting `pending` against a booking that never
    // existed — money the ledger says is owed and the donations report counts.
    const ev = await paidEvent({ donationsEnabled: true });
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    const res = await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org", donationPennies: 1000 });

    expect(await res.json()).toEqual(REFUSED);
    expect(await tickets()).toHaveLength(0);
    expect(await money(), "the ticket AND the gift").toHaveLength(0);
  });

  describe("the Gift Aid declaration on the gift", () => {
    /** A member who really can declare, on an event that really takes gifts.
     *
     *  🛑 BOTH HALVES OR THE TEST BELOW PASSES ON `origin/main` TOO.
     *  `recordDeclaration` answers `not_configured` without an HMRC reference in
     *  Settings, and `declareForMember` answers `no_address` without one — either
     *  way the row is never written, and "there is no declaration" then says
     *  nothing about the release. The control test is the proof that it is
     *  arranged, not merely asserted. */
    async function giftingMember() {
      const ev = await paidEvent({ donationsEnabled: true });
      await db.update(schema.appSettings).set({ giftAidHmrcReference: "AB12345" });
      const [member] = await db
        .insert(schema.members)
        .values({ email: `giver-${n++}-${Date.now()}@example.org`, firstName: "Ruth", lastName: "Calder", address: "12 Bedford Place", town: "London", postcode: "WC1B 5JK" })
        .returning({ id: schema.members.id });
      return { ev, memberId: member!.id };
    }

    const bookWithGift = (eventId: string, memberId: string) =>
      bookRoute.POST({
        params: { id: eventId },
        request: new Request(`http://localhost/api/events/${eventId}/book`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketLabel: "Standard", donationPennies: 1000, giftAid: true }),
        }),
        locals: { actor: { id: memberId, role: "member" } },
        redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);

    it("is written when the payment does start (the control)", async () => {
      const { ev, memberId } = await giftingMember();

      await bookWithGift(ev.id, memberId);

      const [declaration] = await db.select().from(schema.giftAidDeclarations);
      expect(declaration, "the arrangement reaches the declaration — so its absence below means something").toBeTruthy();
      expect(declaration!.declarantName).toBe("Ruth Calder");
    });

    it("is not written for a gift nobody gave", async () => {
      // The declaration is written between the booking and the Checkout call, and
      // `gift_aid_declarations.contribution_id` is ON DELETE CASCADE — so
      // releasing the donation takes it with it. A declaration for a donation
      // that never happened is a claim we must never put to HMRC.
      const { ev, memberId } = await giftingMember();
      sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

      const res = await bookWithGift(ev.id, memberId);

      expect(await res.json()).toEqual(REFUSED);
      expect(await db.select().from(schema.giftAidDeclarations)).toHaveLength(0);
    });
  });

  // ── the scripting-off road ─────────────────────────────────────────────────

  it("sends a no-JS browser back to the panel with the refusal, not with `booked`", async () => {
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    const res = await bookAsForm(ev.id, { ticketLabel: "Standard", slug: ev.slug, attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    expect(res.status).toBe(303);
    // 🛑 `origin/main` SENDS THEM TO `?booked=1`. The flag is what the panel
    // reads, so this line IS the sentence they see.
    expect(res.headers.get("location")).toBe(`/events/${encodeURIComponent(ev.slug)}?book=payment_unavailable#event-booking-panel`);
    expect(await tickets()).toHaveLength(0);
  });

  // ── the trail ──────────────────────────────────────────────────────────────

  it("tells the office, naming the event and the ticket and nobody", async () => {
    const ev = await paidEvent();
    sessionRefusal = new FakeStripeError("No such price: price_1234", "resource_missing");

    await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    const [entry] = await auditRows();
    // The released booking is deliberately no rows at all, so this line is the
    // only evidence the attempt ever happened.
    expect(entry, "an outage nobody records is an outage nobody can count").toBeTruthy();
    expect(entry!.subjectLabel).toBe("Existential Perspectives on Loss");
    expect(entry!.detail).toMatchObject({ eventId: ev.id, slug: ev.slug, ticket: "Standard", reason: "stripe_error" });
    // 🛑 NOT THE EMAIL, NOT THE NAME, NOT STRIPE'S MESSAGE. The entry makes an
    // outage countable; it does not file the person who was refused.
    expect(JSON.stringify(entry!.detail)).not.toContain("@");
    expect(JSON.stringify(entry!.detail)).not.toContain("Ruth");
  });

  // ── what must NOT change ───────────────────────────────────────────────────

  it("leaves a FREE booking exactly where it was", async () => {
    // The place is real and settled on the spot; Stripe is never asked, so there
    // is nothing here for a refusal to reach. This is the carve-out, measured.
    const ev = await paidEvent({ pricePennies: 0 });
    sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

    const res = await bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" });

    const body = (await res.json()) as { ok?: boolean; free?: boolean };
    expect(body.ok).toBe(true);
    expect(body.free).toBe(true);
    expect(await tickets(), "an RSVP is not a payment and does not depend on one").toHaveLength(1);
    const [row] = await money();
    expect(row!.status).toBe("succeeded");
    expect(await auditRows(), "nothing failed, so nothing is claimed to have").toHaveLength(0);
  });

  it("does NOT swallow an error that is not Stripe's", async () => {
    // 🛑 A `catch` THAT CAUGHT EVERYTHING WOULD HIDE OUR OWN BUGS behind a
    // sentence about Stripe having a bad night, and every one of them would read
    // to the office as an outage. `openCheckoutSession` narrows on
    // `Stripe.errors.StripeError` and rethrows the rest; this is that rule
    // measured at the booking seam, where a thrown error now costs a seat that
    // has already been written.
    const ev = await paidEvent();
    sessionRefusal = new TypeError("params.line_items is not iterable");

    await expect(bookAsIsland(ev.id, { ticketLabel: "Standard", attendeeEmail: "ruth@example.org" })).rejects.toThrow("params.line_items is not iterable");
    expect(await auditRows(), "a bug is not an outage").toHaveLength(0);
  });
});
