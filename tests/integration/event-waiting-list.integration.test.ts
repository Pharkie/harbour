import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE WAITING LIST FOR A FULL EVENT, AND "STILL WANT TO COME?".
 *
 * "Email me if a place comes up" (internally `event_waiting_list`, though it is
 * not a waiting list). Ask when full; a place coming back emails
 * EVERYBODY who asked and can book it, at most once a day each; booking, staff,
 * erasure and the event starting each take somebody off; the subject-access
 * export carries it. The email after an unpaid hold: one, to the booker, only
 * with Events consent.
 *
 * Nothing reaches SES or Stripe. The transactional sender is faked one layer
 * below the chokepoint (as payment-emails.integration.test.ts does), so every
 * template really renders; Stripe answers from a fake that records the Session
 * it was asked for, so an expiry can be delivered from what was really sent.
 */
type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

type SessionParams = { mode?: string; client_reference_id?: string; metadata?: Record<string, string> };
const created: SessionParams[] = [];
vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  class FakeStripe {
    static errors = actual.default.errors;
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_test_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
      },
    };
    // Erasure asks Stripe what it holds under a person's id: nothing here.
    subscriptions = { search: async function* () {} };
    customers = { search: async function* () {} };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();
const DAY = 24 * 60 * 60_000;

describe.skipIf(!hasDb)("email me if a place comes up (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let wl: typeof import("../../src/services/event-waiting-list.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let n = 0;
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    // Before the first import: services/stripe.ts reads it at module scope, and
    // without it a paid booking is refused `payments_not_live`.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    wl = await import("../../src/services/event-waiting-list.js");
    stripe = await import("../../src/services/stripe.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    created.length = 0;
  });

  async function anEvent(opts: { capacity?: number | null; pricePennies?: number; memberOnly?: boolean; startsAt?: Date } = {}) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Existential Perspectives on Loss",
        slug: `loss-${n++}-${Date.now()}`,
        startsAt: opts.startsAt ?? new Date(Date.now() + 7 * DAY),
        published: true,
        bookingOpen: true,
        memberOnly: opts.memberOnly ?? false,
        capacity: opts.capacity === undefined ? 1 : opts.capacity,
      })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: opts.pricePennies ?? 0, audience: "public", position: 0 });
    return ev!;
  }

  async function aPerson(first: string, opts: { member?: boolean; optIn?: boolean } = {}) {
    const [m] = await db
      .insert(schema.members)
      .values({ email: `${first.toLowerCase()}-${n++}@example.org`, firstName: first, lastName: "Calder", marketingOptIn: opts.optIn ?? true })
      .returning();
    if (opts.member) {
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: `full-${n++}`, name: "Full", pricePennies: 9000 }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    }
    return { ...m!, actor: { id: m!.id, role: "member" as const } };
  }

  /** Fill the event: one free place, booked by somebody else. */
  async function fill(eventId: string) {
    const holder = await aPerson("Holder");
    const r = await events.bookEvent(holder.actor, eventId, { ticketLabel: "Standard" });
    if (!r.ok) throw new Error(`could not fill: ${r.reason}`);
    return { holder, ticketId: r.ticketIds[0]! };
  }

  const entries = (eventId: string) => db.select().from(schema.eventWaitingList).where(eq(schema.eventWaitingList.eventId, eventId));
  const placeEmails = () => sent.filter((s) => s.subject.startsWith("A place is available"));

  // ── joining ────────────────────────────────────────────────────────────────

  describe("joining", () => {
    it("takes a signed-in reader in one step, once however often they press", async () => {
      const ev = await anEvent();
      await fill(ev.id);
      const jane = await aPerson("Jane");

      expect(await wl.joinWaitingList(jane.actor, ev.id, {})).toEqual({ ok: true });
      expect(await wl.joinWaitingList(jane.actor, ev.id, {})).toEqual({ ok: true });

      const rows = await entries(ev.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.memberId).toBe(jane.id);
      expect(await wl.isOnWaitingList(ev.id, jane.id)).toBe(true);
    });

    it("makes a guest a contact with no marketing consent, as a guest booking does", async () => {
      const ev = await anEvent();
      await fill(ev.id);

      expect(await wl.joinWaitingList(null, ev.id, { name: "Ruth Okafor", email: "Ruth@Example.org" })).toEqual({ ok: true });

      const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "ruth@example.org"));
      expect(person).toMatchObject({ firstName: "Ruth", lastName: "Okafor", filingState: "contact", marketingOptIn: false });
      expect((await entries(ev.id))[0]!.memberId).toBe(person!.id);
    });

    it("has no list while there is a place to book", async () => {
      const ev = await anEvent({ capacity: 2 });
      await fill(ev.id);
      const jane = await aPerson("Jane");
      expect(await wl.joinWaitingList(jane.actor, ev.id, {})).toEqual({ ok: false, reason: "not_full" });
    });

    it("does not queue somebody for a members' event they could not book", async () => {
      const ev = await anEvent({ memberOnly: true });
      const holder = await aPerson("Holder", { member: true });
      await events.bookEvent(holder.actor, ev.id, { ticketLabel: "Standard" });
      const visitor = await aPerson("Visitor");
      const member = await aPerson("Member", { member: true });

      expect(await wl.joinWaitingList(visitor.actor, ev.id, {})).toEqual({ ok: false, reason: "members_only" });
      expect(await wl.joinWaitingList(member.actor, ev.id, {})).toEqual({ ok: true });
    });
  });

  // ── a place comes back ─────────────────────────────────────────────────────

  describe("when a place comes back", () => {
    it("emails everybody who asked at once, then nobody again that day", async () => {
      const ev = await anEvent({ capacity: 2 });
      const a = await fill(ev.id);
      const b = await fill(ev.id);
      const first = await aPerson("First");
      const second = await aPerson("Second");
      await wl.joinWaitingList(first.actor, ev.id, {});
      await wl.joinWaitingList(second.actor, ev.id, {});

      await events.cancelTicket(admin, a.ticketId);

      // Both, not the first: whoever books first gets it.
      expect(placeEmails().map((s) => s.to).sort()).toEqual([first.email, second.email].sort());
      const email = placeEmails()[0]!;
      expect(email.subject).toBe("A place is available at Existential Perspectives on Loss");
      expect(email.text).toContain("It isn’t held for you: whoever books first gets it.");
      expect(email.text).not.toMatch(/waiting list/i);
      // "a place", not "your place": none is theirs until they book it.
      expect(email.text).toContain(`Book a place: `);
      expect(email.text).toContain(`/events/${ev.slug}#event-booking-panel`);
      for (const r of await entries(ev.id)) expect(r.notifiedAt, "stamped for both").not.toBeNull();
      const comms = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, first.id));
      expect(comms.map((c) => c.kind)).toEqual(["waiting-list-place"]);

      // A second place comes back the same day: nobody is written to again.
      await events.cancelTicket(admin, b.ticketId);
      expect(placeEmails()).toHaveLength(2);

      // A day on, a place coming back is news again.
      await db.update(schema.eventWaitingList).set({ notifiedAt: new Date(Date.now() - DAY - 60_000) }).where(eq(schema.eventWaitingList.eventId, ev.id));
      await events.bookEvent((await aPerson("Rebooker")).actor, ev.id, { ticketLabel: "Standard" }).then(async (r) => {
        if (!r.ok) throw new Error(r.reason);
        await events.cancelTicket(admin, r.ticketIds[0]!);
      });
      expect(placeEmails()).toHaveLength(4);
    });

    it("takes the booker off the list when they book", async () => {
      const ev = await anEvent({ capacity: 1 });
      const a = await fill(ev.id);
      const first = await aPerson("First");
      await wl.joinWaitingList(first.actor, ev.id, {});
      await events.cancelTicket(admin, a.ticketId);

      const r = await events.bookEvent(first.actor, ev.id, { ticketLabel: "Standard" });

      expect(r.ok).toBe(true);
      expect(await entries(ev.id)).toHaveLength(0);
    });
  });

  // ── only the reader's own rates are full ───────────────────────────────────

  describe("when only the reader's own rates are at their limits (the room has space)", () => {
    /** Ten places; the Member rate at most one, Standard at most one. A member
     *  may book only the Member rate here, a visitor only Standard. */
    async function twoRates() {
      const ev = await anEvent({ capacity: 10 });
      await db.delete(schema.eventTicketTypes).where(eq(schema.eventTicketTypes.eventId, ev.id));
      await db.insert(schema.eventTicketTypes).values([
        { eventId: ev.id, label: "Member", pricePennies: 0, audience: "members", maxPlaces: 1, position: 0 },
        { eventId: ev.id, label: "Standard", pricePennies: 0, audience: "public", maxPlaces: 1, position: 1 },
      ]);
      const book = async (who: Awaited<ReturnType<typeof aPerson>>, label: string) => {
        const r = await events.bookEvent(who.actor, ev.id, { ticketLabel: label });
        if (!r.ok) throw new Error(`could not book ${label}: ${r.reason}`);
        return r.ticketIds[0]!;
      };
      return { ev, book };
    }

    it("lets a member whose Member rate is full join, and refuses a visitor who can still book Standard", async () => {
      const { ev, book } = await twoRates();
      await book(await aPerson("Holder", { member: true }), "Member");
      const member = await aPerson("Member", { member: true });
      const visitor = await aPerson("Visitor");

      expect(await wl.joinWaitingList(member.actor, ev.id, {})).toEqual({ ok: true });
      expect(await wl.joinWaitingList(visitor.actor, ev.id, {})).toEqual({ ok: false, reason: "not_full" });
    });
  });

  // ── an unpaid hold runs out ────────────────────────────────────────────────

  describe("when a paid place's hold runs out unpaid", () => {
    async function bookPaid(eventId: string, actor: { id: string; role: "member" } | null, email?: string) {
      const res = await bookRoute.POST({
        params: { id: eventId },
        request: new Request(`http://localhost/api/events/${eventId}/book`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketLabel: "Standard", attendeeName: "Guest Booker", attendeeEmail: email }),
        }),
        locals: { actor },
        redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);
      return (await res.json()) as { ok?: boolean; checkoutUrl?: string };
    }
    const expire = (i: number) => {
      const p = created[i]!;
      const event = {
        type: "checkout.session.expired",
        data: { object: { id: `cs_test_${i + 1}`, object: "checkout.session", mode: p.mode, status: "expired", client_reference_id: p.client_reference_id, metadata: p.metadata } },
      } as unknown as Stripe.Event;
      return stripe.applySettlement(stripe.planSettlement(event));
    };
    const stillWant = () => sent.filter((s) => s.subject.startsWith("Still want to come"));

    it("emails whoever asked about a place, and the booker once, with the Events unsubscribe", async () => {
      const ev = await anEvent({ capacity: 1, pricePennies: 4500 });
      const booker = await aPerson("Booker");
      expect((await bookPaid(ev.id, booker.actor)).checkoutUrl).toBeTruthy();
      const waiting = await aPerson("Waiting");
      await wl.joinWaitingList(waiting.actor, ev.id, {});

      await expire(0);
      await expire(0);

      expect(placeEmails().map((s) => s.to)).toEqual([waiting.email]);
      expect(stillWant().map((s) => s.to)).toEqual([booker.email]);
      const nudge = stillWant()[0]!;
      expect(nudge.subject).toBe("Still want to come to Existential Perspectives on Loss?");
      expect(nudge.text).toContain("Your place wasn’t booked");
      expect(nudge.text).toMatch(/Unsubscribe from Events: .*\/unsubscribe/);
      const comms = await db.select().from(schema.memberCommunications).where(and(eq(schema.memberCommunications.memberId, booker.id), eq(schema.memberCommunications.kind, "booking-hold-expired")));
      expect(comms).toHaveLength(1);
    });

    it("says nothing to a booker without Events consent: marketing off, or Events turned off", async () => {
      const ev = await anEvent({ capacity: 5, pricePennies: 4500 });
      const optedOut = await aPerson("Optedout", { optIn: false });
      const noEvents = await aPerson("Noevents");
      await db.insert(schema.memberEmailPrefs).values({ memberId: noEvents.id, category: "event-reminders" });
      await bookPaid(ev.id, optedOut.actor);
      await bookPaid(ev.id, noEvents.actor);

      await expire(0);
      await expire(1);

      expect(stillWant()).toHaveLength(0);
    });
  });

  // ── leaving, and the person's rights ───────────────────────────────────────

  describe("leaving the list", () => {
    it("lets staff see who asked and take somebody off, with an audit line naming them", async () => {
      const ev = await anEvent();
      await fill(ev.id);
      const first = await aPerson("First");
      const second = await aPerson("Second");
      await wl.joinWaitingList(first.actor, ev.id, {});
      await wl.joinWaitingList(second.actor, ev.id, {});

      const list = await wl.listWaitingList(admin, ev.id);
      expect(list.map((e) => e.name)).toEqual(["First Calder", "Second Calder"]);
      expect(list[0]!.emailedAt).toBeNull();

      expect(await wl.removeFromWaitingList(admin, ev.id, list[0]!.id)).toEqual({ ok: true });
      expect((await wl.listWaitingList(admin, ev.id)).map((e) => e.name)).toEqual(["Second Calder"]);
      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.waiting_list_removed"));
      expect(audit).toMatchObject({ subjectId: first.id, subjectLabel: "First Calder" });
    });

    it("empties once the event is over", async () => {
      const ev = await anEvent();
      await fill(ev.id);
      const first = await aPerson("First");
      await wl.joinWaitingList(first.actor, ev.id, {});
      await db.update(schema.events).set({ startsAt: new Date(Date.now() - 3 * 3_600_000), endsAt: null }).where(eq(schema.events.id, ev.id));

      expect(await wl.listWaitingList(admin, ev.id)).toEqual([]);
      expect(await wl.clearStartedWaitingLists()).toBe(1);
      expect(await entries(ev.id)).toHaveLength(0);
    });

    it("goes with the person on erasure, counted in the dialog, and travels in their export first", async () => {
      const ev = await anEvent();
      await fill(ev.id);
      const first = await aPerson("First");
      await wl.joinWaitingList(first.actor, ev.id, {});

      const { exportMemberRecord } = await import("../../src/services/member-export.js");
      const exported = JSON.parse((await exportMemberRecord(admin, first.id))!.json) as { placeEmailRequests: { event: string; eventSlug: string; askedAt: string; lastEmailedAt: string | null }[] };
      expect(exported.placeEmailRequests).toEqual([expect.objectContaining({ event: "Existential Perspectives on Loss", eventSlug: ev.slug, lastEmailedAt: null })]);
      expect(JSON.stringify(exported)).not.toMatch(/waiting/i);

      const erase = await import("../../src/services/member-erase.js");
      expect((await erase.eraseInventory(admin, first.id))!.deleted).toContainEqual({ label: "1 request to be emailed when an event place comes up", count: 1 });
      expect(await erase.eraseMember(admin, first.id, "First Calder")).toEqual({ ok: true });
      expect(await entries(ev.id)).toHaveLength(0);
    });
  });
});
