import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Cancelling is SOFT and must not leak: the row survives (audit + refund trail),
// but the seat is freed and every "who's coming" surface forgets them. These
// tests pin the leaks that would actually hurt — overselling a full event, and a
// cancelled booking still being treated as an attendee.
describe.skipIf(!hasDb)("event + booking cancellation (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // 🛑 The actor has to be a REAL member row. `audit_log.actor_id` is a foreign
    // key: a cancel or a publish writes an entry, and an actor who is not a
    // member fails the insert SILENTLY — recordAudit swallows its errors by
    // design, so the trail would just be empty.
    await db.insert(schema.members).values({ id: admin.id, email: `auditor-${Date.now()}@example.com`, firstName: "Aud", lastName: "Itor" });
  });

  /** An event with one free public tier, plus `n` booked members. */
  async function seed(opts: { capacity?: number | null; n: number }) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        slug: `cancel-test-${Date.now()}`,
        title: "Cancellation test event",
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        format: "online",
        published: true,
        bookingOpen: true,
        capacity: opts.capacity ?? null,
      })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Free", pricePennies: 0, audience: "public", position: 0 });
    const ticketIds: string[] = [];
    for (let i = 0; i < opts.n; i++) {
      const [m] = await db.insert(schema.members).values({ email: `booker${i}-${Date.now()}@example.com`, firstName: `Book${i}`, lastName: "Er" }).returning();
      const [t] = await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: m!.id, ticketType: "Free" }).returning({ id: schema.eventTickets.id });
      ticketIds.push(t!.id);
    }
    return { eventId: ev!.id, ticketIds };
  }

  it("a cancelled booking releases its seat, so a full event can be booked again", async () => {
    const { eventId, ticketIds } = await seed({ capacity: 1, n: 1 });
    expect(await events.ticketCountFor(eventId)).toBe(1);

    // Full: the next booking is refused.
    const full = await events.bookEvent({ id: "00000000-0000-0000-0000-0000000000b1", role: "member" }, eventId, { ticketLabel: "Free" });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.reason).toBe("full");

    const res = await events.cancelTicket(admin, ticketIds[0]!);
    expect(res.ok).toBe(true);
    // The seat is free again — the count ignores cancelled bookings...
    expect(await events.ticketCountFor(eventId)).toBe(0);
    // ...but the row is still there, for the audit + refund trail.
    const bookings = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId));
    expect(bookings).toHaveLength(1);
    expect(bookings[0]!.cancelledAt).not.toBeNull();
  });

  it("won't cancel the same booking twice", async () => {
    const { ticketIds } = await seed({ n: 1 });
    expect((await events.cancelTicket(admin, ticketIds[0]!)).ok).toBe(true);
    const again = await events.cancelTicket(admin, ticketIds[0]!);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe("already");
  });

  it("cancelling an event cancels every booking, records the reason and closes booking", async () => {
    const { eventId } = await seed({ n: 3 });
    const res = await events.cancelEvent(admin, eventId, { reason: "The facilitator is unwell." });
    expect(res.ok).toBe(true);

    const [ev] = await db.select().from(schema.events).where(eq(schema.events.id, eventId));
    expect(ev!.cancelledAt).not.toBeNull();
    expect(ev!.cancellationReason).toBe("The facilitator is unwell.");
    expect(ev!.bookingOpen).toBe(false); // no more bookings, belt and braces

    const bookings = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId));
    expect(bookings).toHaveLength(3);
    expect(bookings.every((b) => b.cancelledAt !== null)).toBe(true);
    expect(await events.ticketCountFor(eventId)).toBe(0);
  });

  it("refuses to book a cancelled event", async () => {
    const { eventId } = await seed({ n: 0 });
    await events.cancelEvent(admin, eventId, {});
    const res = await events.bookEvent({ id: "00000000-0000-0000-0000-0000000000b2", role: "member" }, eventId, { ticketLabel: "Free" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("cancelled");
  });

  it("won't cancel the same event twice", async () => {
    const { eventId } = await seed({ n: 0 });
    expect((await events.cancelEvent(admin, eventId, {})).ok).toBe(true);
    const again = await events.cancelEvent(admin, eventId, {});
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe("already");
  });

  it("🛑 two presses at once cancel it once, so every booker is told once", async () => {
    // Both requests pass the "already cancelled?" read before either writes;
    // only the claim on `cancelled_at` stops the second emailing everyone again.
    const { eventId } = await seed({ n: 3 });
    const results = await Promise.all([events.cancelEvent(admin, eventId, {}), events.cancelEvent(admin, eventId, {})]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "already")).toHaveLength(1);
    const audits = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.cancelled"));
    expect(audits, "one cancellation, one run of the emails").toHaveLength(1);
  });

  // Delete is for a draft nobody was told about; a published event is cancelled,
  // so anyone who booked is told.
  it("deletes a draft, and refuses to delete a published event, leaving it as it was", async () => {
    const { eventId } = await seed({ n: 0 });
    expect(await events.deleteEvent(admin, eventId)).toEqual({ ok: false, reason: "published" });
    const [still] = await db.select({ id: schema.events.id }).from(schema.events).where(eq(schema.events.id, eventId));
    expect(still, "the refused delete left the event alone").toBeTruthy();

    await db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId));
    expect(await events.deleteEvent(admin, eventId)).toEqual({ ok: true });
    expect(await db.select().from(schema.events).where(eq(schema.events.id, eventId))).toHaveLength(0);
  });

  // ── Refunds ────────────────────────────────────────────────────────────────
  // Cancelling refunds what was paid. Stripe is DORMANT in tests, so these pin the
  // decision logic + the guards, not a live Stripe call: which contributions are
  // refundable at all, and that a refund can never be taken twice.

  it("treats a free booking as nothing to refund", async () => {
    const stripe = await import("../../src/services/stripe.js");
    const [c] = await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 0, status: "succeeded" }).returning();
    const res = await stripe.refundContribution(c!.id);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.refunded).toBe(false);
  });

  it("won't refund a payment that never settled", async () => {
    const stripe = await import("../../src/services/stripe.js");
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 5000, status: "pending", stripePaymentIntentId: "pi_never_settled" })
      .returning();
    const res = await stripe.refundContribution(c!.id);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.refunded).toBe(false);
    // Untouched — a pending checkout has taken no money to give back.
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c!.id));
    expect(after!.refundedAt).toBeNull();
    expect(after!.status).toBe("pending");
  });

  it("never refunds the same payment twice", async () => {
    const stripe = await import("../../src/services/stripe.js");
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 5000, status: "succeeded", stripePaymentIntentId: "pi_paid", refundedAt: new Date(), stripeRefundId: "re_already" })
      .returning();
    const res = await stripe.refundContribution(c!.id);
    expect(res.ok).toBe(true);
    expect(res.ok && res.refunded === false && res.reason).toBe("already_refunded");
    // The original refund id must survive — a second attempt can't overwrite it.
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c!.id));
    expect(after!.stripeRefundId).toBe("re_already");
  });

  it("records that a refund is owed when Stripe is dormant, rather than losing it", async () => {
    const stripe = await import("../../src/services/stripe.js");
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 5000, status: "succeeded", stripePaymentIntentId: "pi_paid_dormant" })
      .returning();
    const res = await stripe.refundContribution(c!.id);
    expect(res.ok && res.refunded === false && res.reason).toBe("not_configured");
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c!.id));
    // NOT marked refunded (no money moved), but the debt is written down.
    expect(after!.refundedAt).toBeNull();
    expect(after!.refundNote).toMatch(/Refund owed/i);
  });

  // ── The audit trail ────────────────────────────────────────────────────────
  // The one section that takes money, emails attendees and issues refunds
  // must leave a trail. These pin the entry that the whole vocabulary exists
  // for, and the noise guard that keeps it findable once it is written.

  it("records who cancelled an event, naming the event and what it cost", async () => {
    const { eventId } = await seed({ n: 3 });
    const res = await events.cancelEvent(admin, eventId, { reason: "The facilitator is unwell." });
    expect(res.ok).toBe(true);

    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.cancelled"));
    expect(rows).toHaveLength(1);
    const entry = rows[0]!;
    // 🛑 `subject_id` is a foreign key to MEMBERS, so an event never goes in it —
    // the insert would fail and recordAudit would swallow the error, leaving no
    // entry at all. The event id rides in `detail`, as pages and builds do.
    expect(entry.subjectId).toBeNull();
    // 🛑 The TITLE, never an id — the entry has to be readable by whoever opens
    // the trail, and by then the event may not be reachable to look one up.
    expect(entry.subjectLabel).toBe("Cancellation test event");
    // The outcome, not just the intent: three people were affected, and the
    // reason given is the answer to the first question anyone asks afterwards.
    expect(entry.detail).toMatchObject({ eventId, booked: 3, reason: "The facilitator is unwell." });
    // Every count is present even at zero, so a reader can tell "nobody was
    // refunded" from "the refund figures were never recorded".
    expect(entry.detail).toHaveProperty("notified");
    expect(entry.detail).toHaveProperty("refunded");
    expect(entry.detail).toHaveProperty("refundFailures");
  });

  it("files the cancellation under Events, so the rail's new filter finds it", async () => {
    const { eventId } = await seed({ n: 1 });
    await events.cancelEvent(admin, eventId, {});
    const audit = await import("../../src/services/audit.js");
    // Filtering by the kind is the only way anyone reaches this entry in the UI —
    // a verb with the wrong kind is written and invisible, which is worse than
    // not written, because the trail then looks complete.
    const page = await audit.auditPage(admin, { kinds: ["events"] });
    expect(page.entries.map((e) => e.action)).toContain("event.cancelled");
    expect(page.kinds.find((k) => k.id === "events")?.label).toBe("Events");
  });

  it("records publishing and unpublishing, but stays silent when the flag didn't move", async () => {
    const { eventId } = await seed({ n: 0 }); // seeded published
    const countOf = async (action: string) => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action))).length;

    // 🛑 The editor sends the whole form on every save, so `published: true`
    // arrives on saves that published nothing. Recording on presence rather than
    // on change would file a publication every time somebody fixed a typo.
    await events.updateEvent(admin, eventId, { published: true, title: "Cancellation test event (typo fixed)" });
    expect(await countOf("event.published")).toBe(0);

    await events.updateEvent(admin, eventId, { published: false });
    expect(await countOf("event.unpublished")).toBe(1);
    await events.updateEvent(admin, eventId, { published: true });
    expect(await countOf("event.published")).toBe(1);
  });

  /** The one price change, as the trail recorded it. */
  async function priceDetail(eventId: string, from: number | null) {
    // 🛑 Arrange the "from" price explicitly. `seed` inserts a free TIER ROW but
    // leaves the event's headline price column null, and null vs 0 is precisely
    // what this pair of tests is about — taking the seed's default would have
    // asserted the wrong half without failing.
    await db.update(schema.events).set({ publicPricePennies: from }).where(eq(schema.events.id, eventId));
    await events.updateEvent(admin, eventId, {
      tiers: [{ label: "Standard", pricePennies: 2500, audience: "public", eligibility: null, concession: false }],
    });
    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.ticket_prices_changed"));
    expect(rows).toHaveLength(1);
    return rows[0]!.detail as Record<string, unknown>;
  }

  it("records a ticket price change from what to what", async () => {
    const { eventId } = await seed({ n: 0 });
    // A deliberately free ticket reads "free", never "£0".
    expect(await priceDetail(eventId, 0)).toMatchObject({ standard: "free → £25" });
  });

  it("tells an unpriced event apart from a deliberately free one", async () => {
    const { eventId } = await seed({ n: 0 });
    // The same change from null is "not set" — nobody had priced it, which is a
    // different fact from choosing to charge nothing, and the entry is where
    // that distinction survives.
    expect(await priceDetail(eventId, null)).toMatchObject({ standard: "not set → £25" });
  });

  it("drops a cancelled booking from the attendee list (so no reminders or CPD)", async () => {
    const { eventId, ticketIds } = await seed({ n: 2 });
    const reminders = await import("../../src/services/event-reminders.js");
    expect(await reminders.eventAttendeeRecipients(eventId)).toHaveLength(2);
    await events.cancelTicket(admin, ticketIds[0]!);
    expect(await reminders.eventAttendeeRecipients(eventId)).toHaveLength(1);
  });
});
