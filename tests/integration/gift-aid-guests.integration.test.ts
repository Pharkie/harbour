import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ORG_NAME } from "../../src/lib/org.js";
import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A GUEST'S GIFT AID TICK IS A DECLARATION, NOT A NO-OP.
 *
 * Gift Aid is offered to anybody giving: a visitor on /donate or the bursary
 * page, and a guest adding a gift to a booking. A donor whose address the
 * Society does not hold gives a name and home address beside the tick, and the
 * declaration is recorded against the gift with the wording they read. Without
 * them the tick is refused before anything is written, so it can never become a
 * gift with its declaration quietly dropped.
 *
 * Nothing reaches Stripe: the Checkout Session is answered here.
 */
vi.mock("stripe", () => {
  let count = 0;
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async () => {
          count += 1;
          return { id: `cs_${count}`, url: `https://checkout.stripe.test/${count}` };
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();
const DAY = 86_400_000;

describe.skipIf(!hasDb)("Gift Aid from a donor who is not signed in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let donations: typeof import("../../src/services/donations.js");
  let giftAid: typeof import("../../src/services/gift-aid.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let n = 0;

  const URLS = { successUrl: "https://harbour.test/donate?donated=1", cancelUrl: "https://harbour.test/donate" };
  const GUEST = { name: "Imogen Thwaite", address: "14 Wrenfold Lane, Ashby Cleeve", postcode: "kx72pl" };

  beforeAll(async () => {
    // Read at module scope by services/stripe.ts, so stubbed before the import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    donations = await import("../../src/services/donations.js");
    giftAid = await import("../../src/services/gift-aid.js");
    stripe = await import("../../src/services/stripe.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    await enableGiftAid();
  });

  /** Gift Aid is open only with the charity's HMRC reference on file. Without
   *  it every declaration answers `not_configured`, and "no declaration" below
   *  would prove nothing. */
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

  const declarations = () => db.select().from(schema.giftAidDeclarations);

  describe("on /donate", () => {
    it("records a signed-out donor's declaration with the name, address and wording they gave", async () => {
      const res = await donations.createDonationCheckout(null, { amountPennies: 2500, fund: "general", giftAid: true, declarant: GUEST }, URLS);

      expect(res.ok).toBe(true);
      const [d] = await declarations();
      expect(d).toMatchObject({
        memberId: null,
        declarantName: "Imogen Thwaite",
        declarantAddress: "14 Wrenfold Lane, Ashby Cleeve",
        declarantPostcode: "KX7 2PL",
        wordingVersion: "2026-10-08",
        claimId: null,
      });
    });

    it("refuses a tick with no address before anything is written", async () => {
      const res = await donations.createDonationCheckout(null, { amountPennies: 2500, fund: "general", giftAid: true, declarant: { name: "Imogen Thwaite" } }, URLS);

      expect(res).toEqual({ ok: false, reason: "gift_aid_incomplete" });
      expect(await db.select().from(schema.contributions), "no gift without its declaration").toHaveLength(0);
      expect(await declarations()).toHaveLength(0);
    });

    it("asks a member whose address is on file for nothing, and declares from the record", async () => {
      const [m] = await db
        .insert(schema.members)
        .values({ email: `held-${n++}@example.org`, firstName: "Nell", lastName: "Gwyn", address: "12 Fennimore Row", town: "Marbury Cross", postcode: "RX1 4BU", country: "United Kingdom" })
        .returning({ id: schema.members.id });
      const actor = { id: m!.id, role: "member" as const };

      expect(await giftAid.giftAidAskFor(actor)).toBe("nothing");
      await donations.createDonationCheckout(actor, { amountPennies: 2500, fund: "general", giftAid: true }, URLS);

      const [d] = await declarations();
      expect(d).toMatchObject({ memberId: m!.id, declarantName: "Nell Gwyn", declarantAddress: "12 Fennimore Row, Marbury Cross", declarantPostcode: "RX1 4BU" });
    });

    it("asks a member holding only a district for an address, and declares under the name on their record", async () => {
      // A WordPress-era district alone ("KX5") is not a postcode HMRC will take.
      const [m] = await db
        .insert(schema.members)
        .values({ email: `district-${n++}@example.org`, firstName: "Ruth", lastName: "Calder", address: "4 Quillon Grove", postcode: "KX5", country: "United Kingdom" })
        .returning({ id: schema.members.id });
      const actor = { id: m!.id, role: "member" as const };

      expect(await giftAid.giftAidAskFor(actor)).toBe("address");
      const refused = await donations.createDonationCheckout(actor, { amountPennies: 2500, fund: "general", giftAid: true }, URLS);
      expect(refused).toEqual({ ok: false, reason: "gift_aid_incomplete" });

      await donations.createDonationCheckout(actor, { amountPennies: 2500, fund: "general", giftAid: true, declarant: { address: "4 Quillon Grove, Ashby Cleeve", postcode: "KX5 2DE" } }, URLS);
      const [d] = await declarations();
      expect(d).toMatchObject({ memberId: m!.id, declarantName: "Ruth Calder", declarantAddress: "4 Quillon Grove, Ashby Cleeve", declarantPostcode: "KX5 2DE" });
    });

    it("names the person settlement links the gift to by the Checkout email", async () => {
      await donations.createDonationCheckout(null, { amountPennies: 2500, fund: "general", giftAid: true, declarant: GUEST }, URLS);
      const [gift] = await db.select().from(schema.contributions);

      await stripe.applySettlement({
        kind: "settle_contribution",
        contributionId: gift!.id,
        paymentIntentId: "pi_guest_gift",
        invoiceId: null,
        customerEmail: "imogen.thwaite@example.org",
        customerName: "Imogen Thwaite",
      });

      const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "imogen.thwaite@example.org"));
      const [d] = await declarations();
      expect(person).toBeTruthy();
      expect(d!.memberId).toBe(person!.id);
    });
  });

  describe("on a guest booking with a gift", () => {
    async function giftEvent() {
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Existential Perspectives on Loss", slug: `loss-${n++}-${Date.now()}`, startsAt: new Date(Date.now() + 7 * DAY), published: true, bookingOpen: true, donationsEnabled: true })
        .returning();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 0 });
      return ev!;
    }

    const bookAsGuest = (eventId: string, body: Record<string, unknown>) =>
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

    it("records the declaration under the booking's name, against the person the booking made", async () => {
      const ev = await giftEvent();

      const res = await bookAsGuest(ev.id, {
        ticketLabel: "Standard",
        attendeeName: "Daniel Okafor",
        attendeeEmail: "daniel.okafor@example.org",
        donationPennies: 500,
        giftAid: true,
        giftAidAddress: "3 Corriemuir Terrace, Glenarrow",
        giftAidPostcode: "FV3 9QD",
      });

      expect(res.status).toBe(200);
      const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "daniel.okafor@example.org"));
      const [d] = await declarations();
      expect(d).toMatchObject({ memberId: person!.id, declarantName: "Daniel Okafor", declarantAddress: "3 Corriemuir Terrace, Glenarrow", declarantPostcode: "FV3 9QD" });
      const [gift] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, d!.contributionId));
      expect(gift!.type, "the gift, never the ticket").toBe("donation");
    });

    it("refuses a tick with no address before a place is held", async () => {
      const ev = await giftEvent();

      const res = await bookAsGuest(ev.id, { ticketLabel: "Standard", attendeeName: "Daniel Okafor", attendeeEmail: "d@example.org", donationPennies: 500, giftAid: true });

      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, reason: "gift_aid_incomplete" });
      expect(await db.select().from(schema.eventTickets)).toHaveLength(0);
      expect(await db.select().from(schema.contributions)).toHaveLength(0);
    });
  });

  describe("for the Treasurer", () => {
    it("shows a guest's declaration on the money list and the payment as declared", async () => {
      await donations.createDonationCheckout(null, { amountPennies: 2500, fund: "general", giftAid: true, declarant: GUEST }, URLS);
      const [gift] = await db.select().from(schema.contributions);
      await db.update(schema.contributions).set({ status: "succeeded" }).where(eq(schema.contributions.id, gift!.id));
      const [t] = await db.insert(schema.members).values({ email: `treasurer-${n++}@example.org`, firstName: "Tobias", lastName: "Grant" }).returning({ id: schema.members.id });
      await grantRoles(t!.id, ["treasurer"]);
      const treasurer = { id: t!.id, role: "treasurer" as const, roles: ["treasurer" as const] };

      const rows = await donations.listContributions(treasurer);
      expect(rows.find((r) => r.id === gift!.id)?.giftAid).toBe(true);
      const detail = await donations.getContribution(treasurer, gift!.id);
      expect(detail?.declaration).toMatchObject({ name: "Imogen Thwaite", address: "14 Wrenfold Lane, Ashby Cleeve", postcode: "KX7 2PL", claimFiledOn: null });
      expect(detail?.declaration?.wording).toContain(`I want to Gift Aid my donation of £25.00 to the ${ORG_NAME}.`);
      expect((await giftAid.giftAidTotals(treasurer)).declaredCount).toBe(1);
    });
  });
});
