import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Serving on ExCo makes your own event place free. Committee members pay their
// membership like anyone else, and free tickets are the whole benefit.
//
// Applied automatically rather than as a "Committee £0" tier an organiser adds
// per event, so the thing worth pinning is that it happens with NO event-side
// configuration at all — every event below is priced normally and nobody sets
// anything up for the committee.
//
// 🛑 WITH ONE EXCEPTION: "if category is conference, then committee members do
// not get a free ticket". The conference cases are down at the foot of this
// file rather than woven through it — the tests above describe an event with
// NO category, and they pass unchanged, which is the claim.
describe.skipIf(!hasDb)("the ExCo ticket comp (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  beforeAll(async () => {
    // The paid bookings here have to reach the ledger, and a booking that owes
    // money is refused outright while Stripe is dormant. Same guard stub the
    // membership and donation suites use — it is never called, only tested for.
    process.env["STRIPE_SECRET_KEY"] ??= "sk_test_not-a-real-key-for-the-guard-only";
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /**
   * A person who is a Society MEMBER, because the header above says so: "committee
   * members pay their membership like anyone else". `bookEvent` admits only a
   * member to a members-audience tier, so a fixture without a membership would
   * rest on the wrong rule.
   *
   * The comp itself does NOT require a membership — see the open question in
   * docs/backlog.md about an ExCo member who is not a member and an event with
   * only a members' tier. Nothing here answers that.
   */
  const person = async (first: string) => {
    const [m] = await db.insert(schema.members).values({ email: `${first.toLowerCase()}${n}@example.org`, firstName: first, lastName: "T" }).returning({ id: schema.members.id });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `exco-comp-${n++}`, name: "Full", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return m!.id;
  };
  const appointToExco = async (memberId: string, grouping: "exec" | "subcommittee" = "exec") => {
    const [pos] = await db.insert(schema.committeePositions).values({ title: `Role ${n++}`, grouping }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId });
  };
  /** A £30 members-rate event with a £45 standard rate, priced like any other.
   *  Nothing here knows about the committee — that is the point. */
  const paidEvent = async () => {
    const [ev] = await db.insert(schema.events).values({
      title: "Workshop", slug: `ws-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000),
      published: true, bookingOpen: true,
    }).returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 3000, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 1 },
    ]);
    return ev!.id;
  };
  const contributionFor = async (memberId: string) => {
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, memberId)).limit(1);
    return c;
  };

  // ── How far the comp reaches ──────────────────────────────────────────────
  // "If category is conference, then committee members do not get a free
  // ticket" ships as the DEFAULT of a setting rather than as a rule in the
  // code, because the committee has not settled it. These fixtures add the one
  // thing the events above deliberately do not have — a category.
  //
  // 🛑 BOTH SCOPES ARE TESTED, and that is not belt and braces. A suite that
  // only pinned the default would go red the day the committee says "all
  // events", which is a supported answer, and would say nothing about whether
  // the switch works.

  /** A person with an ACCOUNT and NO membership: a committee member whose
   *  subscription has run out. `person()` above gives them one, which is the
   *  normal case and hides the case that matters here. */
  const personWithoutMembership = async (first: string) => {
    const [m] = await db.insert(schema.members).values({ email: `${first.toLowerCase()}${n++}@example.org`, firstName: first, lastName: "T" }).returning({ id: schema.members.id });
    return m!.id;
  };

  /** An event filed under `slug`, priced like the real conference: £65 members,
   *  £95 public. Both tiers, because which one a committee member may book is
   *  half of what the rule decides. */
  const categorisedEvent = async (slug: string, label: string) => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: label, slug: `${slug}-${n++}`, category: slug, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 6500, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 9500, audience: "public", position: 1 },
    ]);
    return ev!.id;
  };

  /** Set the scope. `resetDb()` reseeds app_settings from DEFAULT_SETTINGS, so
   *  every test starts at `except_conferences` and only the ones testing the
   *  other answer call this. Written straight to the row: `configRow()` does
   *  not cache under vitest, so nothing has to be invalidated. */
  const setScope = async (scope: "all_events" | "except_conferences" | "none") => {
    await db.update(schema.appSettings).set({ committeeTicketScope: scope });
  };

  it("the setting starts at except_conferences — a fresh install withholds the conference comp", async () => {
    // 🛑 THE DEFAULT IS THE DECISION, so it is asserted through the SERVICE that
    // reads it rather than by re-reading the constant: the value a fresh
    // install runs with.
    const settings = await import("../../src/services/settings.js");
    expect(await settings.committeeTicketScope()).toBe("except_conferences");
  });

  it("a committee member's place at a WEBINAR is still free — the exception is one category", async () => {
    const chair = await person("Webinar");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await categorisedEvent("webinar", "Webinar"), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(0);
    const c = await contributionFor(chair);
    expect(c!.amountPennies).toBe(0);
    expect(c!.metadata).toMatchObject({ comp: "exco", compPlaces: 1 });
  });

  it("🛑 at the CONFERENCE they pay the member rate — no comp", async () => {
    const chair = await person("Conference");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await categorisedEvent("conference", "Conference"), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The whole £65, and the booking owes money like anybody else's.
    expect(res.chargeablePennies).toBe(6500);
    expect(res.free).toBe(false);
    const c = await contributionFor(chair);
    expect(c!.amountPennies).toBe(6500);
    expect(c!.status).toBe("pending");
    // Nothing in the ledger claims a comp that was not granted — the flag is
    // what tells a £0 committee place from an event that was free for everyone,
    // and a comped-looking £65 would be worse than either.
    expect(c!.metadata).not.toHaveProperty("comp");
  });

  it("🛑 a committee member who is NOT a current member pays the PUBLIC conference rate", async () => {
    // The comp survives a lapsed membership everywhere else — it follows the
    // committee seat, not the subscription. At the conference
    // there is no comp to survive, so what is left is the price their membership
    // status entitles them to, and theirs entitles them to nothing: the member
    // tier is refused outright and the public one is £95.
    const lapsed = await personWithoutMembership("Lapsed");
    await appointToExco(lapsed);
    const eventId = await categorisedEvent("conference", "Conference");

    const refused = await events.bookEvent({ id: lapsed, role: "member" }, eventId, { ticketLabel: "Member" });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.reason).toBe("members_only");

    const res = await events.bookEvent({ id: lapsed, role: "member" }, eventId, { ticketLabel: "Standard" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(9500);
    expect((await contributionFor(lapsed))!.amountPennies).toBe(9500);
  });

  it("a committee member who is NOT a current member still gets the comp at a webinar", async () => {
    // The other half of the pair above, and the reason the two rules have to be
    // kept apart: A6 is untouched away from the conference. They book the public
    // tier (their membership has gone) and the comp zeroes their own place.
    const lapsed = await personWithoutMembership("Badge");
    await appointToExco(lapsed);
    const res = await events.bookEvent({ id: lapsed, role: "member" }, await categorisedEvent("webinar", "Webinar"), { ticketLabel: "Standard" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(0);
    expect((await contributionFor(lapsed))!.metadata).toMatchObject({ comp: "exco", compPlaces: 1 });
  });

  it("🛑 set to “no events”, a committee member pays at a webinar too — no comp anywhere", async () => {
    await setScope("none");
    const chair = await person("None");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await categorisedEvent("webinar", "Webinar"), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(6500);
    expect((await contributionFor(chair))!.amountPennies).toBe(6500);
    expect((await contributionFor(chair))!.metadata).not.toHaveProperty("comp");
  });

  // ── The other answer ───────────────────────────────────────────────────────

  it("🛑 set to “all events”, the conference comp comes back", async () => {
    // The "all events" scope, which the committee may decide it
    // wants. If this fails, the switch does not switch and the setting is
    // decoration.
    await setScope("all_events");
    const chair = await person("AllEvents");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await categorisedEvent("conference", "Conference"), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(0);
    expect(res.free).toBe(true);
    const c = await contributionFor(chair);
    expect(c!.amountPennies).toBe(0);
    expect(c!.metadata).toMatchObject({ comp: "exco", compPlaces: 1 });
  });

  it("set to “all events”, a webinar is unaffected — the switch touches conferences only", async () => {
    await setScope("all_events");
    const chair = await person("Unaffected");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await categorisedEvent("webinar", "Webinar"), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.chargeablePennies).toBe(0);
  });

  it("🛑 changing the setting is audited, and the entry names who and which way", async () => {
    // This decides whether eleven people pay for a conference ticket, and the
    // committee has not finished deciding it — so "who changed it, when, and to
    // what" is the first question anybody will ask about a booking taken either
    // side of the change.
    const settings = await import("../../src/services/settings.js");
    const [who] = await db.insert(schema.members).values({ email: `chair-audit${n++}@example.org`, firstName: "Ada", lastName: "Chair" }).returning({ id: schema.members.id });
    const actor = { id: who!.id, role: "superadmin" as const };

    await settings.updateSettings(actor, { events: { committeeTicketScope: "all_events" } });
    expect(await settings.committeeTicketScope()).toBe("all_events");

    const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.committee_ticket_scope_changed"));
    expect(entry, "an audit entry for the change").toBeTruthy();
    expect(entry!.actorId).toBe(who!.id);
    expect(entry!.detail).toMatchObject({ from: "All events except conferences", to: "All events" });

    // Saving the same value again is not a change, and a trail full of
    // no-op entries is a trail nobody reads.
    await settings.updateSettings(actor, { events: { committeeTicketScope: "all_events" } });
    const all = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.committee_ticket_scope_changed"));
    expect(all).toHaveLength(1);
  });

  it("🛑 saving “no events” is audited as No events, from and to", async () => {
    const settings = await import("../../src/services/settings.js");
    const [who] = await db.insert(schema.members).values({ email: `chair-none${n++}@example.org`, firstName: "Ada", lastName: "Chair" }).returning({ id: schema.members.id });
    await settings.updateSettings({ id: who!.id, role: "superadmin" as const }, { events: { committeeTicketScope: "none" } });
    expect(await settings.committeeTicketScope()).toBe("none");
    const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.committee_ticket_scope_changed"));
    expect(entry!.detail).toMatchObject({ from: "All events except conferences", to: "No events" });
  });

  it("an unrecognised scope is refused, not turned into the default", async () => {
    // /api/settings is the out-of-process entry point, so a PATCH can carry
    // anything. A stored value matching neither branch would be a comp rule
    // nobody could reason about.
    const settings = await import("../../src/services/settings.js");
    const admin = { id: "00000000-0000-0000-0000-0000000000c9", role: "superadmin" as const };
    await expect(settings.updateSettings(admin, { events: { committeeTicketScope: "sometimes" } })).rejects.toMatchObject({ code: "invalid" });
    expect(await settings.committeeTicketScope()).toBe("except_conferences");
  });

  it("an ExCo member's own place costs nothing, and the ledger says why", async () => {
    const chair = await person("Chair");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await paidEvent(), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);

    const c = await contributionFor(chair);
    expect(c!.amountPennies).toBe(0);
    // Settled, not pending: nothing is owed, so this must not sit in Stripe's queue.
    expect(c!.status).toBe("succeeded");
    // A committee comp and an event that was free for everyone are both £0 and
    // are not the same thing. The ledger has to be able to tell them apart.
    expect(c!.metadata).toMatchObject({ comp: "exco", compPlaces: 1 });
  });

  it("a comped booking reports itself FREE, so it never reaches Checkout", async () => {
    const chair = await person("Checkout");
    await appointToExco(chair);
    const res = await events.bookEvent({ id: chair, role: "member" }, await paidEvent(), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // `free` and `chargeablePennies` are what api/events/[id]/book.ts reads to
    // decide whether to hand off to Stripe. They must describe what is OWED: the
    // tier is £30, the contribution is £0, and a £0 line item is rejected by
    // Stripe — so a committee member would have hit a broken payment page for a
    // ticket they had already been given.
    expect(res.free).toBe(true);
    expect(res.chargeablePennies).toBe(0);
    // The tier's own rate is still reported, unchanged.
    expect(res.pricePennies).toBe(3000);
  });

  it("an ordinary member is still charged", async () => {
    const ordinary = await person("Ordinary");
    const res = await events.bookEvent({ id: ordinary, role: "member" }, await paidEvent(), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    const c = await contributionFor(ordinary);
    expect(c!.amountPennies).toBe(3000);
    expect(c!.metadata).not.toHaveProperty("comp");
  });

  it("a subcommittee member is charged — the comp is ExCo only", async () => {
    const journal = await person("Journal");
    await appointToExco(journal, "subcommittee");
    const res = await events.bookEvent({ id: journal, role: "member" }, await paidEvent(), { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    expect((await contributionFor(journal))!.amountPennies).toBe(3000);
  });

  it("the free place is once per EVENT — booking again is charged", async () => {
    const chair = await person("Repeat");
    await appointToExco(chair);
    const eventId = await paidEvent();
    await events.bookEvent({ id: chair, role: "member" }, eventId, { ticketLabel: "Member" });
    // The member rate is theirs once too, so the second place is at the
    // standard rate.
    const second = await events.bookEvent({ id: chair, role: "member" }, eventId, { ticketLabel: "Standard" });
    expect(second.ok).toBe(true);

    // Two contributions: the comp, then a full-price one. Without this,
    // booking again would add another free ticket, without limit.
    const rows = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, chair));
    expect(rows.map((r) => r.amountPennies).sort((a, b) => a - b)).toEqual([0, 4500]);
    const paid = rows.find((r) => r.amountPennies === 4500);
    expect(paid!.metadata).not.toHaveProperty("comp");
  });

  it("cancelling gives the place back, so the comp is unclaimed again", async () => {
    const chair = await person("Cancelled");
    await appointToExco(chair);
    const eventId = await paidEvent();
    await events.bookEvent({ id: chair, role: "member" }, eventId, { ticketLabel: "Member" });
    // `ownTicketsFor` ignores cancelled tickets: they hold no seat, so this
    // person's place at this event is genuinely unclaimed again.
    await db.update(schema.eventTickets).set({ cancelledAt: new Date() }).where(eq(schema.eventTickets.eventId, eventId));

    const again = await events.bookEvent({ id: chair, role: "member" }, eventId, { ticketLabel: "Member" });
    expect(again.ok).toBe(true);
    const rows = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, chair));
    expect(rows.every((r) => r.amountPennies === 0)).toBe(true);
  });

  it("still takes a seat — a free place is not an invisible one", async () => {
    const chair = await person("Seated");
    await appointToExco(chair);
    const eventId = await paidEvent();
    await events.bookEvent({ id: chair, role: "member" }, eventId, { ticketLabel: "Member" });
    const seats = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId));
    expect(seats).toHaveLength(1);
  });
});
