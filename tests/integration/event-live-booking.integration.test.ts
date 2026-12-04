import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Tickets stay on sale until the event ENDS (an event with no end time: two
// hours after it starts), and a place bought while it is under way carries its
// joining link on the account page at once.

const hasDb = await testDbAvailable();
const H = 3_600_000;

describe.skipIf(!hasDb)("booking while an event is under way (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function onlineEvent(startsAt: Date, endsAt: Date | null) {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Live talk", slug: `live-${n++}`, startsAt, endsAt, published: true, bookingOpen: true, format: "online", joinUrl: "https://example.org/join/abc" })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 });
    return ev!;
  }
  const book = (id: string) => events.bookEvent(null, id, { ticketLabel: "Standard", attendeeName: "Jane Smith", attendeeEmail: `j${n++}@example.com` });

  it("books between the start and the end", async () => {
    const ev = await onlineEvent(new Date(Date.now() - H), new Date(Date.now() + H));
    expect((await book(ev.id)).ok).toBe(true);
  });

  it("refuses once the end has passed", async () => {
    const ev = await onlineEvent(new Date(Date.now() - 3 * H), new Date(Date.now() - H));
    expect(await book(ev.id)).toEqual({ ok: false, reason: "past" });
  });

  it("with no end time, stays on sale for two hours after the start, then closes", async () => {
    const live = await onlineEvent(new Date(Date.now() - 1.5 * H), null);
    expect((await book(live.id)).ok).toBe(true);
    const over = await onlineEvent(new Date(Date.now() - 2.5 * H), null);
    expect(await book(over.id)).toEqual({ ok: false, reason: "past" });
  });

  it("is 'Upcoming' (on sale) in the admin record while under way, 'Past' after", async () => {
    const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ada", lastName: "Office" });
    const live = await onlineEvent(new Date(Date.now() - H), new Date(Date.now() + H));
    const over = await onlineEvent(new Date(Date.now() - 3 * H), new Date(Date.now() - H));
    expect((await events.getEventForAdmin(admin, live.id))!.status).toBe("Upcoming");
    expect((await events.getEventForAdmin(admin, over.id))!.status).toBe("Past");
  });

  it("the account page lists a booked, in-progress event with its joining link", async () => {
    const ev = await onlineEvent(new Date(Date.now() - H), new Date(Date.now() + H));
    const [m] = await db.insert(schema.members).values({ email: "mem@example.com", firstName: "Mem", lastName: "Ber" }).returning();
    const res = await events.bookEvent({ id: m!.id, role: "member" } as never, ev.id, { ticketLabel: "Standard" });
    expect(res.ok).toBe(true);
    const summary = await account.getAccountSummary({ id: m!.id, role: "member" } as never);
    const row = summary?.upcoming.find((e) => e.slug === ev.slug);
    expect(row?.joinUrl).toBe("https://example.org/join/abc");
  });
});
