import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 THE "BOOKING OPEN" SWITCH COULD NOT BE TURNED OFF, and nothing said so.
//
// `updateEvent` set `patch.bookingOpen` from the input and then, thirty lines
// later, `Object.assign(patch, deriveFromTiers(tiers))` overwrote it with
// `tiers.length > 0`. The Tickets tab's save sends `bookingOpen` AND `tiers`
// every time — so on any event with a tier, which is every bookable event,
// turning the switch off and pressing Save turned it straight back on. The form
// then re-seeded from the saved record and the switch was simply on again.
//
// The rule now: AN EXPLICIT VALUE WINS, THE DERIVATION GOVERNS THE SILENT CASE.
// This file is the measurement that found it, kept — the behaviour had no test,
// which is how it shipped.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("an event's booking switch (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    // `audit_log.actor_id` is a foreign key and a price change is audited here;
    // recordAudit swallows its own errors, so without a real row the run is
    // green over a console full of constraint violations.
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  const seed = async (opts: { bookingOpen: boolean; withTier: boolean }) => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Time and the clinic", slug: `bo-${Date.now()}-${Math.random().toString(16).slice(2)}`, startsAt: new Date(Date.now() + 14 * 86_400_000), published: true, bookingOpen: opts.bookingOpen })
      .returning();
    if (opts.withTier) await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 2000, position: 0 });
    return ev!;
  };

  /** Exactly what `saveTickets` in admin/EventDetail.tsx sends. Written as the
   *  client sends it, not as the service is convenient to call: the defect only
   *  existed in the combination of the two fields. */
  const saveTicketsRegion = (id: string, bookingOpen: boolean | undefined, tiers: { label: string; pricePennies: number }[]) =>
    events.updateEvent(admin, id, {
      ...(bookingOpen === undefined ? {} : { bookingOpen }),
      capacity: null,
      donationsEnabled: true,
      tiers: tiers.map((t) => ({ ...t, audience: "public" as const, eligibility: null, concession: false })),
    });

  it("🛑 turning it OFF sticks, even though the same save carries the tiers", async () => {
    const ev = await seed({ bookingOpen: true, withTier: true });
    const after = await saveTicketsRegion(ev.id, false, [{ label: "Standard", pricePennies: 2000 }]);
    // Asked for false, got false, not a silent `true`.
    expect(after!.bookingOpen).toBe(false);
    // And it is on the ROW, not just in the response — the next read is what the
    // form re-seeds from, and that is where the old behaviour became invisible.
    expect((await events.getEventForAdmin(admin, ev.id))!.bookingOpen).toBe(false);
  });

  it("when the input is SILENT, the tiers still decide — a tier opens booking", async () => {
    const ev = await seed({ bookingOpen: false, withTier: false });
    // No `bookingOpen` in the patch: the create page's shape, and every API
    // consumer that sends tiers and nothing else.
    const after = await saveTicketsRegion(ev.id, undefined, [{ label: "Standard", pricePennies: 2000 }]);
    expect(after!.bookingOpen).toBe(true);
  });

  it("🛑 an explicit ON cannot open an event with nothing to sell", async () => {
    // The gap the rule above left. The comment beside it claimed "an event whose
    // last tier is deleted still closes" — true only while the caller stayed
    // silent, and the Tickets tab never does: it sends `bookingOpen` on every
    // save. So deleting the last tier with the switch on saved `bookingOpen:
    // true` against no tiers, which `bookEvent` refuses. A control that says
    // "open" over an event nobody can book is worse than one that says "closed".
    const ev = await seed({ bookingOpen: true, withTier: true });
    const after = await saveTicketsRegion(ev.id, true, []);
    expect(after!.bookingOpen).toBe(false);
    expect((await events.getEventForAdmin(admin, ev.id))!.bookingOpen).toBe(false);
  });

  it("🛑 a malformed price never reaches the headline price columns", async () => {
    // The tier INSERT has always guarded this (`Number.isFinite(...) ? ... : 0`);
    // the mapping that feeds `deriveFromTiers` — and through it the event's stored
    // `public_price_pennies` — did not, and `Math.max(0, Math.round(NaN))` is NaN.
    // So the listing price and the ticket the buyer actually pays for came from
    // the same submission and disagreed about it.
    const ev = await seed({ bookingOpen: false, withTier: false });
    const after = await saveTicketsRegion(ev.id, true, [{ label: "Standard", pricePennies: Number.NaN }]);
    expect(after!.publicPricePennies).toBe(0);
    const [tier] = await db.select().from(schema.eventTicketTypes).where(eq(schema.eventTicketTypes.eventId, ev.id));
    // The two figures agree, which is the point — not merely that each is sane.
    expect(tier!.pricePennies).toBe(0);
  });
});
