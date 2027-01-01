import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * Selling an event's recording: the one click, the sale window, the access it
 * grants, and that a bought recording is no place (no attendance, CPD or
 * reminder) against a live database.
 */
describe.skipIf(!hasDb)("selling an event's recording (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let sales: typeof import("../../src/services/event-recording-sales.js");
  let recs: typeof import("../../src/services/event-recordings.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  type Actor = { id: string; role: "member" | "events_admin" };
  let eventId: string;
  let staff: Actor;
  let member: Actor;
  let other: Actor;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    sales = await import("../../src/services/event-recording-sales.js");
    recs = await import("../../src/services/event-recordings.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  const person = async (email: string, role: Actor["role"] = "member"): Promise<Actor> => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "A", lastName: email.split("@")[0]! }).returning({ id: schema.members.id });
    return { id: m!.id, role };
  };
  const makeEvent = async (startsAt: Date, endsAt: Date | null) => {
    const [ev] = await db.insert(schema.events).values({ slug: `e-${Math.random().toString(36).slice(2, 8)}`, title: "Anxiety", startsAt, endsAt, published: true }).returning({ id: schema.events.id });
    return ev!.id;
  };
  const watchable = async (a: Actor | null) => (await recs.listRecordingsForViewer(a, eventId)).filter((r) => !r.locked).map((r) => r.label);
  /** What a paid purchase becomes once Stripe's webhook has settled it. */
  const settle = (contributionId: string) => db.update(schema.contributions).set({ status: "succeeded" }).where(eq(schema.contributions.id, contributionId));

  beforeEach(async () => {
    await resetDb();
    eventId = await makeEvent(new Date("2026-01-15T18:30:00Z"), new Date("2026-01-15T20:00:00Z"));
    staff = await person("events@example.org", "events_admin");
    member = await person("member@example.org");
    other = await person("other@example.org");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: member.id, tierId: tier!.id, status: "active" });
    await db.insert(schema.eventRecordings).values({ eventId, label: "Keynote", url: "https://vimeo.com/keynote", visibility: "booked" });
  });

  it("puts the recording on sale in one click, at the default prices, and only once", async () => {
    expect((await sales.recordingSaleState(staff, eventId)).offer).toBeNull();
    const offer = await sales.sellRecording(staff, eventId);
    expect(offer).toEqual({ pricePennies: 1000, memberPricePennies: 500 });
    await sales.sellRecording(staff, eventId);
    expect(await sales.getRecordingOffer(eventId)).toEqual(offer);
    const audits = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.recordings_changed"));
    expect(audits).toHaveLength(1);
  });

  it("offers nothing to sell without a recording for people who booked, and refuses a member", async () => {
    await db.update(schema.eventRecordings).set({ visibility: "members" });
    expect((await sales.recordingSaleState(staff, eventId)).canSell).toBe(false);
    await expect(sales.sellRecording(staff, eventId)).rejects.toThrow();
    await db.update(schema.eventRecordings).set({ visibility: "booked" });
    await expect(sales.sellRecording(member, eventId)).rejects.toThrow();
  });

  it("changes the prices, and never a member price above the price", async () => {
    await sales.sellRecording(staff, eventId);
    expect(await sales.setRecordingPrices(staff, eventId, { pricePennies: 1500, memberPricePennies: 900 })).toEqual({ pricePennies: 1500, memberPricePennies: 900 });
    await expect(sales.setRecordingPrices(staff, eventId, { pricePennies: 500, memberPricePennies: 900 })).rejects.toThrow();
    await expect(sales.setRecordingPrices(staff, eventId, { pricePennies: -1, memberPricePennies: 0 })).rejects.toThrow();
    await sales.stopSellingRecording(staff, eventId);
    expect(await sales.getRecordingOffer(eventId)).toBeNull();
  });

  it("is on sale from when the event ends, not before", async () => {
    await sales.sellRecording(staff, eventId);
    const during = new Date("2026-01-15T19:00:00Z");
    const after = new Date("2026-01-15T20:00:00Z");
    expect(await sales.bookRecording(member, eventId, during)).toEqual({ ok: false, reason: "not_on_sale" });
    expect(await sales.recordingOfferFor(member, { id: eventId, startsAt: new Date("2026-01-15T18:30:00Z"), endsAt: new Date("2026-01-15T20:00:00Z") }, during)).toBeNull();
    expect((await sales.bookRecording(member, eventId, after)).ok).toBe(true);
  });

  it("charges the member price to a member and the price to anyone else, and needs a sign-in", async () => {
    await sales.sellRecording(staff, eventId);
    expect(await sales.bookRecording(null, eventId)).toEqual({ ok: false, reason: "sign_in" });
    const m = await sales.bookRecording(member, eventId);
    expect(m).toMatchObject({ ok: true, chargeablePennies: 500, free: false });
    const o = await sales.bookRecording(other, eventId);
    expect(o).toMatchObject({ ok: true, chargeablePennies: 1000 });
  });

  it("grants the 'People who booked' recordings once paid, and not before", async () => {
    await sales.sellRecording(staff, eventId);
    const bought = await sales.bookRecording(other, eventId);
    if (!bought.ok) throw new Error("not booked");
    // Pending: held for payment, nothing opened.
    expect(await watchable(other)).toEqual([]);
    await settle(bought.contributionId);
    expect(await watchable(other)).toEqual(["Keynote"]);
    expect(await watchable(member)).toEqual([]);
    expect((await recs.recordingArchive(other)).flatMap((e) => e.recordings.map((r) => r.label))).toEqual(["Keynote"]);
    expect(await sales.recordingOfferFor(other, { id: eventId, startsAt: new Date("2026-01-15T18:30:00Z"), endsAt: new Date("2026-01-15T20:00:00Z") }, new Date("2026-02-01T00:00:00Z"))).toBeNull();
    expect((await sales.ownRecordingTickets(other)).map((r) => r.title)).toEqual(["Anxiety"]);
  });

  it("refuses somebody who already holds a place or has bought it", async () => {
    await sales.sellRecording(staff, eventId);
    await db.insert(schema.eventTickets).values({ eventId, memberId: member.id, attendeeName: "A", attendeeEmail: "member@example.org", ticketType: "Standard" });
    expect(await sales.bookRecording(member, eventId)).toEqual({ ok: false, reason: "already_has_access" });
    const bought = await sales.bookRecording(other, eventId);
    if (!bought.ok) throw new Error("not booked");
    await settle(bought.contributionId);
    expect(await sales.bookRecording(other, eventId)).toEqual({ ok: false, reason: "already_has_access" });
  });

  it("creates no place: no attendance, CPD, reminder, capacity or attendee", async () => {
    await db.update(schema.events).set({ capacity: 1, cpdHours: 2 }).where(eq(schema.events.id, eventId));
    await sales.sellRecording(staff, eventId);
    const bought = await sales.bookRecording(other, eventId);
    if (!bought.ok) throw new Error("not booked");
    await settle(bought.contributionId);
    expect(await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId))).toHaveLength(0);
    const { ticketCountFor } = await import("../../src/services/events-booking.js");
    expect(await ticketCountFor(eventId)).toBe(0);
    const { listAttendees } = await import("../../src/services/event-attendees.js");
    const attendees = await listAttendees(staff, eventId);
    expect(JSON.stringify(attendees)).not.toContain("other@example.org");
    const { listOwnCpdCertificates } = await import("../../src/services/cpd-certificates.js");
    expect(await listOwnCpdCertificates(other, new Date("2026-02-01T00:00:00Z"))).toEqual([]);
    const { getEventMoney } = await import("../../src/services/event-money.js");
    const money = await getEventMoney(staff, eventId);
    expect(money.booked).toBe(0);
    expect(money.takenPennies).toBe(1000);
    expect(money.payments.map((p) => p.amountPennies)).toEqual([1000]);
  });

  it("settles a free recording at once, and releases an unpaid one with its contribution", async () => {
    await sales.sellRecording(staff, eventId);
    await sales.setRecordingPrices(staff, eventId, { pricePennies: 0, memberPricePennies: 0 });
    const free = await sales.bookRecording(other, eventId);
    expect(free).toMatchObject({ ok: true, free: true });
    expect(await watchable(other)).toEqual(["Keynote"]);

    await sales.setRecordingPrices(staff, eventId, { pricePennies: 1000, memberPricePennies: 500 });
    const unpaid = await sales.bookRecording(member, eventId);
    if (!unpaid.ok) throw new Error("not booked");
    await sales.releaseUnpaidRecording(unpaid.contributionId);
    expect(await db.select().from(schema.eventRecordingTickets).where(eq(schema.eventRecordingTickets.memberId, member.id))).toHaveLength(0);
    expect(await watchable(member)).toEqual([]);
  });

  it("revokes access when the payment is refunded", async () => {
    await sales.sellRecording(staff, eventId);
    const bought = await sales.bookRecording(other, eventId);
    if (!bought.ok) throw new Error("not booked");
    await settle(bought.contributionId);
    await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, bought.contributionId));
    expect(await watchable(other)).toEqual([]);
  });

  describe("taking a sold recording down", () => {
    const ended = new Date("2026-02-01T00:00:00Z");
    const buy = async (a: Actor) => {
      const r = await sales.bookRecording(a, eventId, ended);
      if (!r.ok) throw new Error(r.reason);
      return r.contributionId;
    };
    const unpublish = () => db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId));
    beforeEach(() => sales.sellRecording(staff, eventId));

    it("counts buyers paid or still paying, not refunded ones", async () => {
      await settle(await buy(member));
      await buy(other);
      expect(await sales.recordingBuyerCount(eventId)).toBe(2);
      await db.update(schema.contributions).set({ status: "refunded" });
      expect(await sales.recordingBuyerCount(eventId)).toBe(0);
    });

    it("refuses Delete, on the screen and to an agent, while anyone has bought it", async () => {
      await buy(other);
      await unpublish();
      const { deleteEvent } = await import("../../src/services/events-cancel.js");
      expect(await deleteEvent(staff, eventId)).toEqual({ ok: false, reason: "has_buyers", buyers: 1 });
      const agent = await import("../../src/services/agent-events-records.js");
      await expect(agent.assertDraftDelete(staff, eventId)).rejects.toThrow("1 person has bought the recording, so this event can’t be deleted.");
      await db.update(schema.contributions).set({ status: "refunded" });
      expect(await deleteEvent(staff, eventId)).toEqual({ ok: true });
    });

    it("refuses an agent taking the event off the site, or the recording to members only", async () => {
      await settle(await buy(other));
      const changes = await import("../../src/services/agent-events-changes.js");
      await expect(changes.assertLiveEventChange(staff, eventId, { on_site: false })).rejects.toThrow(/1 person has bought the recording and won’t be able to watch it/);
      const records = await import("../../src/services/agent-events-records.js");
      const [rec] = await db.select({ id: schema.eventRecordings.id }).from(schema.eventRecordings);
      await expect(records.assertRecordingChange(staff, eventId, { action: "change", recording_id: rec!.id, visibility: "members" })).rejects.toThrow(/can lock them out/);
      await db.update(schema.contributions).set({ status: "refunded" });
      await expect(changes.assertLiveEventChange(staff, eventId, { on_site: false })).resolves.toMatchObject({ off: true });
      await expect(records.assertRecordingChange(staff, eventId, { action: "change", recording_id: rec!.id, visibility: "members" })).resolves.toMatchObject({ action: "change" });
    });

    it("offers Watch on /account only for a recording this person can watch, on the site", async () => {
      await settle(await buy(other));
      const watchable = async () => (await sales.ownRecordingTickets(other))[0]!.watchable;
      expect(await watchable()).toBe(true);
      // Members only, and this buyer is not one.
      await db.update(schema.eventRecordings).set({ visibility: "members" });
      expect(await watchable()).toBe(false);
      await db.update(schema.eventRecordings).set({ visibility: "public" });
      expect(await watchable()).toBe(true);
      await unpublish();
      expect(await watchable()).toBe(false);
      await db.update(schema.events).set({ published: true });
      await db.delete(schema.eventRecordings);
      expect(await watchable()).toBe(false);
    });

    it("offers Watch even when a passcode can't be decrypted", async () => {
      await settle(await buy(other));
      await db.update(schema.eventRecordings).set({ accessNote: "enc:v1:bm90IGEgcmVhbCBjaXBoZXJ0ZXh0IGF0IGFsbCwgbm8=" });
      expect(await sales.ownRecordingTickets(other)).toMatchObject([{ watchable: true }]);
    });

    /** A paid ticket written straight to the tables. */
    const ticket = async (tx: Pick<typeof db, "insert">, memberId: string | null) => {
      const [c] = await tx.insert(schema.contributions).values({ memberId, type: "event_ticket", amountPennies: 500, status: "succeeded" }).returning({ id: schema.contributions.id });
      await tx.insert(schema.eventRecordingTickets).values({ eventId, memberId, contributionId: c!.id, pricePennies: 500 });
    };

    it("does not count an erased buyer", async () => {
      await ticket(db, null);
      expect(await sales.recordingBuyerCount(eventId)).toBe(0);
    });

    it("counts once somebody who bought on two records since merged", async () => {
      await ticket(db, other.id);
      await ticket(db, other.id);
      expect(await sales.recordingBuyerCount(eventId)).toBe(1);
    });

    /** Runs `first` in its own transaction, starts `second` on another
     *  connection while it is still open, then commits. */
    const overlapping = async <T>(first: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>, second: () => Promise<T>): Promise<T> => {
      let commit!: () => void;
      const held = new Promise<void>((r) => (commit = r));
      let written!: () => void;
      const isWritten = new Promise<void>((r) => (written = r));
      const holder = db.transaction(async (tx) => {
        await first(tx);
        written();
        await held;
      });
      await isWritten;
      const other = second();
      other.catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      commit();
      await holder;
      return other;
    };

    it("refuses Delete for a purchase that was landing as it was pressed", async () => {
      await unpublish();
      const { deleteEvent } = await import("../../src/services/events-cancel.js");
      expect(await overlapping((tx) => ticket(tx, other.id), () => deleteEvent(staff, eventId))).toEqual({ ok: false, reason: "has_buyers", buyers: 1 });
      expect(await sales.recordingBuyerCount(eventId)).toBe(1);
    });

    it("turns away, before any payment, a purchase that waited for the delete", async () => {
      const result = await overlapping(
        async (tx) => {
          await tx.select({ id: schema.events.id }).from(schema.events).where(eq(schema.events.id, eventId)).for("update");
          await tx.delete(schema.events).where(eq(schema.events.id, eventId));
        },
        () => sales.bookRecording(other, eventId, ended),
      );
      expect(result).toEqual({ ok: false, reason: "not_found" });
      expect(await db.select().from(schema.contributions)).toEqual([]);
    });
  });

});
