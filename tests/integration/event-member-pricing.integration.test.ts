import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * WHO GETS THE MEMBERS' RATE.
 *
 * "Member" means holding a current membership, not having an account. Asking
 * `actor?.id ?? null` and calling the answer `memberId` sells a former member
 * the £12 members' ticket on an £18 event AND refuses them the £18 public
 * one, which makes the wrong price the only price they can pay, and gives a
 * staff account the discount too.
 *
 * 🛑 The public rate is what a non-member pays, the member rate stays visible
 * but greyed, member-only EVENTS follow the same rule, and "price follows
 * membership, not role" — so staff are excluded from the discount even though
 * they read every gated thing in the product by role.
 *
 * A signed-in NON-member is the case, so it has its own fixture: staff pass
 * by role and an active member passes by holding a membership.
 */
describe.skipIf(!hasDb)("event ticket pricing follows membership (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  const MEMBER = "00000000-0000-0000-0000-00000000b001";
  const FORMER = "00000000-0000-0000-0000-00000000b002";
  const ARCHIVED = "00000000-0000-0000-0000-00000000b003";
  const STAFF = "00000000-0000-0000-0000-00000000b004";

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: MEMBER, email: "member@example.com", firstName: "Ada", lastName: "Active" },
      { id: FORMER, email: "former@example.com", firstName: "Len", lastName: "Lapsed" },
      { id: ARCHIVED, email: "filed@example.com", firstName: "Arch", lastName: "Ived", filingState: "archived", archivedAt: new Date() },
      { id: STAFF, email: "boss@example.com", firstName: "Su", lastName: "Peradmin" },
    ]);
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "event-pricing-test", name: "Full", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values([
      { memberId: MEMBER, tierId: tier!.id, status: "active" },
      { memberId: FORMER, tierId: tier!.id, status: "lapsed" },
      // Archived AND carrying an active row — the state a stale Stripe mandate
      // could produce. It must buy nothing.
      { memberId: ARCHIVED, tierId: tier!.id, status: "active" },
    ]);
  });

  /**
   * A two-tier event: a public rate and a cheaper members' rate.
   *
   * 🛑 PRICED AT ZERO BY DEFAULT, and that is not a shortcut. Stripe is dormant
   * in the test environment, so `bookEvent` refuses ANY chargeable booking with
   * `payments_not_live` (events.ts:1662) — which lands AFTER the audience check
   * and would mask it. Free tiers let a permitted booking complete, so these
   * assert the tier a person actually got rather than merely which refusal they
   * hit. The last case in this block covers the money shape at £18/£12 by
   * reading the refusal reasons, which are what distinguish the bug.
   */
  async function twoTierEvent(memberOnly = false, prices: [number, number] = [0, 0]) {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Seminar", slug: `s-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true, memberOnly })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Standard", pricePennies: prices[0], audience: "public", position: 0 },
      { eventId: ev!.id, label: "Member", pricePennies: prices[1], audience: "members", position: 1 },
    ]);
    return ev!;
  }

  const bookedLabel = async (memberId: string): Promise<string | null> => {
    const [t] = await db.select({ l: schema.eventTickets.ticketType }).from(schema.eventTickets).where(eq(schema.eventTickets.memberId, memberId));
    return t?.l ?? null;
  };

  it("a current member books the members' rate", async () => {
    const ev = await twoTierEvent();
    const res = await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Member" });
    expect(res.ok).toBe(true);
    expect(await bookedLabel(MEMBER)).toBe("Member");
  });

  it("a former member is REFUSED the members' rate", async () => {
    const ev = await twoTierEvent();
    const res = await events.bookEvent({ id: FORMER, role: "member" }, ev.id, { ticketLabel: "Member" });
    expect(res).toEqual({ ok: false, reason: "members_only" });
  });

  // 🛑 THE HALF THAT KEEPS IT FIXABLE FOR THE PERSON. Refusing the member rate
  // is only right if the public one is open to them; refusing that too
  // (`audience === "public" && memberId` → bad_ticket) would leave a former
  // member unable to book at any price.
  it("a former member CAN book the public rate", async () => {
    const ev = await twoTierEvent();
    const res = await events.bookEvent({ id: FORMER, role: "member" }, ev.id, { ticketLabel: "Standard" });
    expect(res.ok).toBe(true);
    expect(await bookedLabel(FORMER)).toBe("Standard");
  });

  it("an archived person is refused the members' rate too", async () => {
    const ev = await twoTierEvent();
    expect(await events.bookEvent({ id: ARCHIVED, role: "member" }, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "members_only" });
  });

  // "Price follows membership, not role." Staff read every
  // gated thing in the product by role and that is right; a staff account is an
  // administrative privilege, not a paid subscription.
  it("a staff account does NOT get the members' rate", async () => {
    const ev = await twoTierEvent();
    expect(await events.bookEvent({ id: STAFF, role: "superadmin" }, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "members_only" });
    expect((await events.bookEvent({ id: STAFF, role: "superadmin" }, ev.id, { ticketLabel: "Standard" })).ok).toBe(true);
    expect(await bookedLabel(STAFF)).toBe("Standard");
  });

  it("a current member may not take the public rate while a member rate exists", async () => {
    const ev = await twoTierEvent();
    expect(await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Standard" })).toEqual({ ok: false, reason: "bad_ticket" });
  });

  /**
   * The money shape, £18 public / £12 members — read through the refusals,
   * because Stripe is dormant here and no chargeable booking can complete.
   *
   * The pair of reasons IS the rule: a former member gets `members_only` on
   * "Member" and `payments_not_live` on "Standard" (through the gate on the
   * £18). The wrong build is exactly the other way round: through the gate on
   * £12, and `bad_ticket` on the £18 they should pay.
   */
  it("charges a former member the public £18 and refuses them the £12", async () => {
    const ev = await twoTierEvent(false, [1800, 1200]);
    expect(await events.bookEvent({ id: FORMER, role: "member" }, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "members_only" });
    // Not `bad_ticket`: the public tier is open to them, and the only thing
    // stopping this booking is that the Society cannot take card payments yet.
    expect(await events.bookEvent({ id: FORMER, role: "member" }, ev.id, { ticketLabel: "Standard" })).toEqual({ ok: false, reason: "payments_not_live" });
  });

  describe("member-only EVENTS", () => {
    it("admit a current member", async () => {
      const ev = await twoTierEvent(true);
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Member" })).ok).toBe(true);
    });

    it("refuse a former member, even one with a login", async () => {
      const ev = await twoTierEvent(true);
      expect(await events.bookEvent({ id: FORMER, role: "member" }, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "members_only" });
    });

    it("refuse an archived person", async () => {
      const ev = await twoTierEvent(true);
      expect(await events.bookEvent({ id: ARCHIVED, role: "member" }, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "members_only" });
    });

    it("still refuse a visitor", async () => {
      const ev = await twoTierEvent(true);
      expect(await events.bookEvent(null, ev.id, { ticketLabel: "Member", attendeeName: "V", attendeeEmail: "v@example.com" })).toEqual({ ok: false, reason: "members_only" });
    });
  });
});
