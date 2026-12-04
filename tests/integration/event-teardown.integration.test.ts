import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// WHAT CANCELLING AN EVENT, CANCELLING A PLACE AND DELETING A DRAFT TAKE DOWN.
//
// event-cancellation.integration.test.ts pins the rows and the audit entry with
// Stripe and Zoom dormant. This file runs the same services with the two
// outside services replaced at their edge, so each teardown line is seen to
// reach them: money back once per payment, the Zoom meeting and registrations
// removed, an open Stripe page closed, the waiting list told, an unsent call
// email taken off its schedule, and the people told.

type Sent = { to: string | string[]; subject: string; text?: string };
const sent: Sent[] = [];
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const zoomMeetingsDeleted: string[] = [];
const zoomRegistrantsCancelled: { meetingId: string; email: string }[] = [];
vi.mock("../../src/services/zoom.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/zoom.js")>();
  return {
    ...actual,
    isZoomConfigured: async () => true,
    deleteEventMeeting: async (meetingId: string) => {
      zoomMeetingsDeleted.push(meetingId);
      return { ok: true };
    },
    cancelRegistrant: async (meetingId: string, email: string) => {
      zoomRegistrantsCancelled.push({ meetingId, email });
      return { ok: true };
    },
  };
});

const refunds: { params: { payment_intent: string; amount: number } }[] = [];
const expired: string[] = [];
vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  class FakeStripe {
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    checkout = {
      sessions: {
        expire: async (id: string) => {
          expired.push(id);
          return { id };
        },
      },
    };
    refunds = {
      create: async (params: { payment_intent: string; amount: number }) => {
        refunds.push({ params });
        return { id: `re_fake_${refunds.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

describe.skipIf(!hasDb)("event teardown reaches Stripe, Zoom and the people (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    zoomMeetingsDeleted.length = 0;
    zoomRegistrantsCancelled.length = 0;
    refunds.length = 0;
    expired.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: `auditor-${Date.now()}@example.com`, firstName: "Aud", lastName: "Itor" });
  });

  const person = async (label: string) => {
    n += 1;
    const email = `${label}${n}@example.com`;
    const [m] = await db.insert(schema.members).values({ email, firstName: label, lastName: "Tester" }).returning({ id: schema.members.id });
    return { id: m!.id, email };
  };

  const anEvent = async (extra: Partial<typeof schema.events.$inferInsert> = {}) => {
    n += 1;
    const [ev] = await db
      .insert(schema.events)
      .values({ slug: `teardown-${n}-${Date.now()}`, title: "Teardown test event", startsAt: new Date(Date.now() + 7 * 86_400_000), format: "online", published: true, bookingOpen: true, ...extra })
      .returning();
    return ev!.id;
  };

  const payment = async (memberId: string, amountPennies: number, status: "succeeded" | "pending", metadata?: Record<string, unknown>) => {
    n += 1;
    const [c] = await db
      .insert(schema.contributions)
      .values({ memberId, type: "event_ticket", amountPennies, status, stripePaymentIntentId: status === "succeeded" ? `pi_teardown_${n}` : null, ...(metadata ? { metadata } : {}) })
      .returning();
    return c!;
  };

  const place = async (eventId: string, memberId: string, contributionId: string | null, pricePennies: number, zoomRegistrantId?: string) => {
    const [t] = await db
      .insert(schema.eventTickets)
      .values({ eventId, memberId, ticketType: "Paid", contributionId, pricePennies, ...(zoomRegistrantId ? { zoomRegistrantId, zoomJoinUrl: "https://zoom.us/w/x" } : {}) })
      .returning({ id: schema.eventTickets.id });
    return t!.id;
  };

  // ── cancelEvent ────────────────────────────────────────────────────────────

  it("cancelling an event gives each payment back ONCE, however many places it holds", async () => {
    const eventId = await anEvent();
    const payer = await person("payer");
    const guest = await person("guest");
    const other = await person("other");
    const c1 = await payment(payer.id, 4000, "succeeded");
    const c2 = await payment(other.id, 2000, "succeeded");
    await place(eventId, payer.id, c1.id, 2000);
    await place(eventId, guest.id, c1.id, 2000);
    await place(eventId, other.id, c2.id, 2000);

    const res = await events.cancelEvent(admin, eventId, { reason: "Unwell" });
    expect(res).toMatchObject({ ok: true, refunded: 2, refundFailures: 0 });

    // Two payments, two Stripe refunds, for what each paid: not one per place.
    expect(refunds.map((r) => [r.params.payment_intent, r.params.amount]).sort()).toEqual(
      [
        [c1.stripePaymentIntentId, 4000],
        [c2.stripePaymentIntentId, 2000],
      ].sort(),
    );
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c1.id));
    expect(after!.refundedAt).not.toBeNull();
    expect(after!.stripeRefundId).toMatch(/^re_fake_/);
  });

  it("cancelling an event closes the Stripe page of a booking not yet paid", async () => {
    const eventId = await anEvent();
    const booker = await person("unpaid");
    const c = await payment(booker.id, 2000, "pending", { checkoutSessionId: "cs_open_1" });
    await place(eventId, booker.id, c.id, 2000);

    await events.cancelEvent(admin, eventId, {});
    expect(expired).toEqual(["cs_open_1"]);
    expect(refunds, "nothing was paid, so nothing goes back").toHaveLength(0);
  });

  it("cancelling an event deletes its Zoom meeting and clears every saved link", async () => {
    const eventId = await anEvent({ zoomMeetingId: "zm_123", zoomJoinUrl: "https://zoom.us/j/123" });
    const booker = await person("zoomer");
    const tid = await place(eventId, booker.id, null, 0, "reg_1");

    await events.cancelEvent(admin, eventId, {});
    expect(zoomMeetingsDeleted).toEqual(["zm_123"]);
    const [ev] = await db.select().from(schema.events).where(eq(schema.events.id, eventId));
    expect(ev!.zoomMeetingId).toBeNull();
    expect(ev!.zoomJoinUrl).toBeNull();
    const [t] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, tid));
    expect(t!.zoomRegistrantId).toBeNull();
    expect(t!.zoomJoinUrl).toBeNull();
  });

  it("cancelling an event tells each person once, and only the payer is told their money is coming back", async () => {
    const eventId = await anEvent();
    const payer = await person("payer");
    const guest = await person("guest");
    const c = await payment(payer.id, 4000, "succeeded");
    await place(eventId, payer.id, c.id, 2000);
    await place(eventId, guest.id, c.id, 2000);

    await events.cancelEvent(admin, eventId, {});
    const to = (email: string) => sent.filter((s) => s.to === email);
    expect(to(payer.email)).toHaveLength(1);
    expect(to(guest.email)).toHaveLength(1);
    expect(to(payer.email)[0]!.text).toMatch(/refunded your payment/);
    expect(to(guest.email)[0]!.text).not.toMatch(/refunded your payment/);
  });

  // ── cancelTicket ───────────────────────────────────────────────────────────

  it("cancelling one place of two refunds that place's share only, and revokes its Zoom registration", async () => {
    const eventId = await anEvent({ zoomMeetingId: "zm_456", capacity: 2 });
    const payer = await person("payer");
    const guest = await person("guest");
    const c = await payment(payer.id, 4000, "succeeded");
    await place(eventId, payer.id, c.id, 2000, "reg_payer");
    const guestPlace = await place(eventId, guest.id, c.id, 2000, "reg_guest");

    const res = await events.cancelTicket(admin, guestPlace, { reason: "Can't come" });
    expect(res).toMatchObject({ ok: true });

    expect(refunds.map((r) => r.params.amount)).toEqual([2000]);
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
    expect(after!.refundAmountPennies).toBe(2000);
    expect(after!.refundedAt, "the other place is still paid for").toBeNull();

    expect(zoomRegistrantsCancelled).toEqual([{ meetingId: "zm_456", email: guest.email }]);
    const [t] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, guestPlace));
    expect(t!.zoomRegistrantId).toBeNull();
  });

  it("cancelling the last place of an unpaid booking closes its Stripe page", async () => {
    const eventId = await anEvent();
    const booker = await person("unpaid");
    const c = await payment(booker.id, 2000, "pending", { checkoutSessionId: "cs_open_2" });
    const tid = await place(eventId, booker.id, c.id, 2000);

    await events.cancelTicket(admin, tid);
    expect(expired).toEqual(["cs_open_2"]);
  });

  it("a cancelled place is offered to the first person on the waiting list", async () => {
    const eventId = await anEvent({ capacity: 1 });
    const holder = await person("holder");
    const waiting = await person("waiting");
    await db.insert(schema.eventTicketTypes).values({ eventId, label: "Paid", pricePennies: 0, audience: "public", position: 0 });
    const tid = await place(eventId, holder.id, null, 0);
    await db.insert(schema.eventWaitingList).values({ eventId, memberId: waiting.id });

    await events.cancelTicket(admin, tid);
    const [row] = await db.select().from(schema.eventWaitingList).where(eq(schema.eventWaitingList.eventId, eventId));
    expect(row!.notifiedAt).not.toBeNull();
    expect(sent.some((s) => s.to === waiting.email)).toBe(true);
  });

  // ── deleteEvent ────────────────────────────────────────────────────────────

  it("deleting a draft takes its unsent call email off the schedule and drops its unanswered proposals form", async () => {
    const eventId = await anEvent({ published: false, bookingOpen: false });
    const [camp] = await db
      .insert(schema.emailCampaigns)
      .values({ subject: "Call for proposals", scheduledAt: new Date(Date.now() + 86_400_000), scheduledBy: admin.id })
      .returning({ id: schema.emailCampaigns.id });
    await db.insert(schema.eventProposalCalls).values({ eventId, kind: "call", offsetDays: 7, sendAt: new Date(Date.now() + 86_400_000), campaignId: camp!.id, scheduledBy: admin.id });
    const { formId } = await (await import("../../src/services/event-proposals.js")).ensureEventProposalForm(admin, eventId);

    expect(await events.deleteEvent(admin, eventId)).toEqual({ ok: true });

    const [c] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, camp!.id));
    expect(c!.scheduledAt, "the call email must not send for an event that is gone").toBeNull();
    expect(await db.select().from(schema.forms).where(eq(schema.forms.id, formId))).toHaveLength(0);
  });

  it("deleting refuses an event that has a booking, and takes nothing down", async () => {
    const eventId = await anEvent({ published: false, bookingOpen: false });
    const booker = await person("booker");
    await place(eventId, booker.id, null, 0);
    expect(await events.deleteEvent(admin, eventId)).toEqual({ ok: false, reason: "has_bookings" });
    expect(await db.select().from(schema.events).where(eq(schema.events.id, eventId))).toHaveLength(1);
  });
});
