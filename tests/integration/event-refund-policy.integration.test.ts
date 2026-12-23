import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Money and booking state: a member cancels their own place, and the event's
// refund policy decides whether Stripe is asked to give the money back. Stripe is
// faked (never a real refund); `refundAttempts` proves what did and did not reach it.
const refundAttempts: { params: unknown; opts: unknown }[] = [];
/** Set to make the fake Stripe refuse the next refunds, as a dispute would. */
let stripeRefuses = false;
vi.mock("stripe", () => {
  class FakeStripe {
    refunds = {
      create: async (params: unknown, opts: unknown) => {
        refundAttempts.push({ params, opts });
        if (stripeRefuses) throw Object.assign(new Error("charge is disputed"), { type: "StripeInvalidRequestError" });
        return { id: "re_fake_policy", amount: 4500 };
      },
    };
  }
  return { default: FakeStripe };
});

/** Every message handed to the sender, with its plain text. */
const mail: { to: string; subject: string; text: string }[] = [];
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[]; subject: string; text: string }) => {
      mail.push({ to: String(msg.to), subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${mail.length}` };
    },
  };
});
vi.mock("../../src/services/ses.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/ses.js")>();
  return { ...actual, isSesConfigured: () => true, sesSendRate: async () => 1000 };
});

describe.skipIf(!hasDb)("event refund policy (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const staff = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const DAY = 86_400_000;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    refundAttempts.length = 0;
    mail.length = 0;
    stripeRefuses = false;
    await db.insert(schema.members).values({ id: staff.id, email: `staff-${Date.now()}@example.com`, firstName: "Sta", lastName: "Ff" });
  });

  /** A paid place: an event starting `startsInDays` from now under `policy`, one
   *  ticket held and paid for by one member. */
  async function seed(o: { policy?: string; startsInDays: number; paidPennies?: number; payerIsHolder?: boolean; manual?: boolean; canSignIn?: boolean }) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        slug: `refund-policy-${Date.now()}-${Math.random()}`,
        title: "Refund policy event",
        startsAt: new Date(Date.now() + o.startsInDays * DAY),
        format: "online",
        published: true,
        ...(o.policy ? { refundPolicy: o.policy } : {}),
      })
      .returning();
    const [holder] = await db.insert(schema.members).values({ email: `holder-${Date.now()}-${Math.random()}@example.com`, firstName: "Hol", lastName: "Der" }).returning();
    const [payer] = o.payerIsHolder === false ? await db.insert(schema.members).values({ email: `payer-${Date.now()}-${Math.random()}@example.com`, firstName: "Pay", lastName: "Er" }).returning() : [holder];
    const [c] = await db
      .insert(schema.contributions)
      .values({
        memberId: payer!.id,
        type: "event_ticket",
        amountPennies: o.paidPennies ?? 4500,
        status: "succeeded",
        metadata: { eventId: ev!.id, ticket: "Member", quantity: 1 },
        ...(o.manual ? { source: "manual" as const } : { stripePaymentIntentId: `pi_${Math.random()}` }),
      })
      .returning();
    const [t] = await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: holder!.id, ticketType: "Member", contributionId: c!.id, attendeeEmail: holder!.email }).returning();
    if (o.canSignIn !== false) await db.insert(schema.authCredentials).values({ memberId: payer!.id, type: "password", hashedPassword: "argon2id$test" });
    return { ev: ev!, ticketId: t!.id, holder: { id: holder!.id, role: "member" as const }, holderEmail: holder!.email, contributionId: c!.id };
  }

  const ticketRow = async (id: string) => (await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, id)))[0]!;

  it("an event with no policy chosen is non-refundable", async () => {
    const s = await seed({ startsInDays: 60 });
    expect(s.ev.refundPolicy).toBe("none");
    const res = await events.cancelOwnTicket(s.holder, s.ticketId);
    expect(res).toEqual({ ok: false, reason: "not_refundable" });
    expect((await ticketRow(s.ticketId)).cancelledAt).toBeNull();
    expect(refundAttempts).toHaveLength(0);
  });

  it("inside the window, a member's cancel frees the place and refunds in Stripe at once", async () => {
    const s = await seed({ policy: "until_7_days", startsInDays: 10 });
    const res = await events.cancelOwnTicket(s.holder, s.ticketId);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.refunded).toBe(true);
    expect((await ticketRow(s.ticketId)).cancelledAt).not.toBeNull();
    expect(refundAttempts).toHaveLength(1);
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, s.contributionId));
    expect(c!.refundedAt).not.toBeNull();
  });

  it("outside the window it is refused: the place stays booked and nothing reaches Stripe", async () => {
    const s = await seed({ policy: "until_7_days", startsInDays: 3 });
    const res = await events.cancelOwnTicket(s.holder, s.ticketId);
    expect(res).toEqual({ ok: false, reason: "not_refundable" });
    expect((await ticketRow(s.ticketId)).cancelledAt).toBeNull();
    expect(refundAttempts).toHaveLength(0);
  });

  it("the window runs to the end of the named London day, and not a second past it", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 45 });
    const { refundDeadline, refundLastDay } = await import("../../src/lib/event-refund.js");
    const { londonLocalToUtc } = await import("../../src/lib/format.js");
    const deadline = refundDeadline(s.ev.startsAt, "until_30_days")!;
    // The deadline is midnight in London at the end of the day the panel names.
    expect(deadline.getTime()).toBe(londonLocalToUtc(`${refundLastDay(s.ev.startsAt, "until_30_days")}T23:59`).getTime() + 60_000);
    expect(await events.cancelOwnTicket(s.holder, s.ticketId, deadline)).toEqual({ ok: false, reason: "not_refundable" });
    const lateAfternoon = londonLocalToUtc(`${refundLastDay(s.ev.startsAt, "until_30_days")}T15:00`);
    const onTime = await events.cancelOwnTicket(s.holder, s.ticketId, lateAfternoon);
    expect(onTime.ok).toBe(true);
  });

  it("staff can cancel and refund anyone at any time, whatever the policy", async () => {
    const s = await seed({ policy: "none", startsInDays: 1 });
    const res = await events.cancelTicket(staff, s.ticketId);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.refunded).toBe(true);
    expect(refundAttempts).toHaveLength(1);
  });

  it("a member cannot cancel somebody else's place, nor one they did not pay for", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60 });
    const stranger = { id: "00000000-0000-0000-0000-0000000000b9", role: "member" as const };
    expect(await events.cancelOwnTicket(stranger, s.ticketId)).toEqual({ ok: false, reason: "not_found" });
    const guest = await seed({ policy: "until_30_days", startsInDays: 60, payerIsHolder: false });
    expect(await events.cancelOwnTicket(guest.holder, guest.ticketId)).toEqual({ ok: false, reason: "not_refundable" });
    expect(refundAttempts).toHaveLength(0);
  });

  it("a free place has nothing to cancel here", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60, paidPennies: 0 });
    expect(await events.cancelOwnTicket(s.holder, s.ticketId)).toEqual({ ok: false, reason: "not_refundable" });
  });

  it("the account offers Cancel only inside the window, with what it gives back", async () => {
    const inside = await seed({ policy: "until_7_days", startsInDays: 10 });
    const row = (await account.getAccountSummary(inside.holder))!.upcoming[0]!;
    expect(row.ticketId).toBe(inside.ticketId);
    expect(row.cancel?.refundPennies).toBe(4500);
    const outside = await seed({ policy: "until_7_days", startsInDays: 3 });
    const closed = (await account.getAccountSummary(outside.holder))!.upcoming[0]!;
    expect(closed.cancel).toBeNull();
  });

  it("staff set the policy in the editor save, and an unknown value is ignored", async () => {
    const s = await seed({ startsInDays: 60 });
    const saved = await events.updateEvent(staff, s.ev.id, { refundPolicy: "until_30_days" });
    expect(saved?.refundPolicy).toBe("until_30_days");
    const bogus = await events.updateEvent(staff, s.ev.id, { refundPolicy: "whenever" });
    expect(bogus?.refundPolicy).toBe("until_30_days");
  });

  it("tells a self-cancelling member they cancelled it, and keeps the longer reason on the record", async () => {
    const s = await seed({ policy: "until_7_days", startsInDays: 10 });
    await events.cancelOwnTicket(s.holder, s.ticketId);
    const notice = mail.find((m) => m.to === s.holderEmail && /cancelled/.test(m.subject));
    expect(notice?.subject).toMatch(/^You’ve cancelled your place at /);
    expect(notice?.text).toContain("You’ve cancelled your place at the event above.");
    expect(notice?.text).not.toContain("We’ve cancelled your place");
    expect(notice?.text).not.toContain("You cancelled this booking");
    expect(notice?.text).not.toContain("Cancelled by the member");
    expect(notice?.text).toContain("We’ve refunded your payment");
    expect((await ticketRow(s.ticketId)).cancellationReason).toBe("Cancelled by the member inside the refund period.");
  });

  it("refuses up front a payment Stripe cannot refund, leaving the place booked", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60, manual: true });
    expect(await events.cancelOwnTicket(s.holder, s.ticketId)).toEqual({ ok: false, reason: "office_refund" });
    expect((await ticketRow(s.ticketId)).cancelledAt).toBeNull();
    expect((await account.getAccountSummary(s.holder))!.upcoming[0]!.cancel).toBeNull();
    expect(refundAttempts).toHaveLength(0);
  });

  it("a refund Stripe refuses after the place is cancelled shows as owed on the event's money", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60 });
    stripeRefuses = true;
    const res = await events.cancelOwnTicket(s.holder, s.ticketId);
    expect(res).toMatchObject({ ok: true, refunded: false, refundFailed: true });
    const notice = mail.find((m) => m.to === s.holderEmail && /cancelled/.test(m.subject));
    expect(notice?.text).not.toContain("We’ve refunded your payment");
    expect(notice?.text).toContain("The refund didn’t go through. Please contact us and we’ll put it right.");
    const { getEventMoney } = await import("../../src/services/event-money.js");
    const money = await getEventMoney(staff, s.ev.id);
    expect(money?.payments.find((p) => p.id === s.contributionId)?.refundOwed).toBe(true);
  });

  it("refuses a place whose share is nothing, so a stale press never reads as a failed refund", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60, paidPennies: 9000 });
    await db.update(schema.contributions).set({ metadata: { eventId: s.ev.id, ticket: "Member", quantity: 2, compPlaces: 2 } }).where(eq(schema.contributions.id, s.contributionId));
    await db.update(schema.eventTickets).set({ pricePennies: 0 }).where(eq(schema.eventTickets.id, s.ticketId));
    const [other] = await db.insert(schema.members).values({ email: `other0-${Date.now()}@example.com`, firstName: "Ot", lastName: "Her" }).returning();
    await db.insert(schema.eventTickets).values({ eventId: s.ev.id, memberId: other!.id, ticketType: "Member", contributionId: s.contributionId, pricePennies: 9000 });
    expect(await events.cancelOwnTicket(s.holder, s.ticketId)).toEqual({ ok: false, reason: "not_refundable" });
    expect((await ticketRow(s.ticketId)).cancelledAt).toBeNull();
    expect(refundAttempts).toHaveLength(0);
  });

  it("the button's amount is the refund the cancel makes, for one place of several", async () => {
    const s = await seed({ policy: "until_30_days", startsInDays: 60, paidPennies: 9000 });
    // An older booking of two places on one payment, no per-place price, the
    // second a committee member's free place.
    await db.update(schema.contributions).set({ metadata: { eventId: s.ev.id, ticket: "Member", quantity: 2, compPlaces: 1 } }).where(eq(schema.contributions.id, s.contributionId));
    const [other] = await db.insert(schema.members).values({ email: `other-${Date.now()}@example.com`, firstName: "Ot", lastName: "Her" }).returning();
    await db.insert(schema.eventTickets).values({ eventId: s.ev.id, memberId: other!.id, ticketType: "Member", contributionId: s.contributionId });
    const shown = (await account.getAccountSummary(s.holder))!.upcoming[0]!.cancel!.refundPennies;
    await events.cancelOwnTicket(s.holder, s.ticketId);
    expect((refundAttempts[0]!.params as { amount: number }).amount).toBe(shown);
  });

  it("the cancel route sends a signed-out visitor to sign in and maps each answer to its notice", async () => {
    const { POST } = await import("../../src/pages/api/account/bookings/cancel.js");
    const call = async (actor: { id: string; role: "member" } | null, ticketId: string) => {
      const body = new FormData();
      body.set("ticketId", ticketId);
      const res = await POST({
        request: new Request("http://localhost/api/account/bookings/cancel", { method: "POST", body }),
        locals: { actor },
        redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      } as never);
      return [res.status, res.headers.get("location")];
    };
    const s = await seed({ policy: "until_7_days", startsInDays: 10 });
    expect(await call(null, s.ticketId)).toEqual([303, "/sign-in?next=/account"]);
    expect(await call(s.holder, s.ticketId)).toEqual([303, "/account?booking=refunded"]);
    // A second press, from another tab: the booking has gone and the refund was made.
    expect(await call(s.holder, s.ticketId)).toEqual([303, "/account"]);
    const late = await seed({ policy: "until_7_days", startsInDays: 3 });
    expect(await call(late.holder, late.ticketId)).toEqual([303, "/account?booking=closed"]);
    const office = await seed({ policy: "until_7_days", startsInDays: 10, manual: true });
    expect(await call(office.holder, office.ticketId)).toEqual([303, "/account?booking=office"]);
    stripeRefuses = true;
    const refused = await seed({ policy: "until_7_days", startsInDays: 10 });
    expect(await call(refused.holder, refused.ticketId)).toEqual([303, "/account?booking=refund-owed"]);
    expect(await call(s.holder, "not-a-ticket")).toEqual([303, "/account?booking=error"]);
  });

  describe("the booking confirmation's refund line", () => {
    const termsOf = async (contributionId: string, to: string) => {
      const { sendBookingConfirmation } = await import("../../src/services/payment-emails.js");
      await sendBookingConfirmation(contributionId);
      return mail.find((m) => m.to === to)?.text ?? "";
    };

    it("tells somebody who can sign in and paid for their own place to cancel from their account", async () => {
      const s = await seed({ policy: "until_7_days", startsInDays: 20 });
      const text = await termsOf(s.contributionId, s.holderEmail);
      expect(text).toMatch(/Cancel from your account by \d{1,2} \w+ \d{4} for a full refund\./);
    });

    it("tells a guest with no login where to ask, not to use an account", async () => {
      const s = await seed({ policy: "until_7_days", startsInDays: 20, canSignIn: false });
      const text = await termsOf(s.contributionId, s.holderEmail);
      expect(text).toMatch(/Full refund if you cancel by \d{1,2} \w+ \d{4}\. To cancel, write to us at \S+\/contact\./);
      expect(text).not.toContain("from your account");
    });

    it("tells a payer whose place is held by someone else to write to us", async () => {
      const s = await seed({ policy: "until_7_days", startsInDays: 20, payerIsHolder: false });
      const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, s.contributionId));
      const [payer] = await db.select().from(schema.members).where(eq(schema.members.id, c!.memberId!));
      const text = await termsOf(s.contributionId, payer!.email);
      expect(text).toMatch(/To cancel, write to us at \S+\/contact\./);
      expect(text).not.toContain("from your account");
    });

    it("sends the non-refundable line once the window has closed at the send", async () => {
      const s = await seed({ policy: "until_7_days", startsInDays: 3 });
      const text = await termsOf(s.contributionId, s.holderEmail);
      expect(text).toContain("If we cancel the event, we’ll refund your booking in full. Otherwise bookings are non-refundable.");
      expect(text).not.toContain("Full refund");
    });
  });
});
