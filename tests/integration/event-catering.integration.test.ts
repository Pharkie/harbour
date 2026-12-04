import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// CATERING (lib/dietary.ts): the two event settings gate the question, the
// answers reach the attendee list, its export and the catering list, and the
// lists stay behind the event's access rules.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("event catering and dietary notes (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let attendees: typeof import("../../src/services/event-attendees.js");
  let dietary: typeof import("../../src/services/event-dietary.js");
  let tokens: typeof import("../../src/services/unsubscribe.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    attendees = await import("../../src/services/event-attendees.js");
    dietary = await import("../../src/services/event-dietary.js");
    tokens = await import("../../src/services/unsubscribe.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  const seed = async (flags: { catered: boolean; asksDietary: boolean }) => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Annual conference", slug: `conf-${Math.random().toString(36).slice(2, 8)}`, startsAt: new Date(Date.now() + 30 * 86_400_000), published: true, ...flags })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Free place", pricePennies: 0, position: 0 });
    return ev!;
  };

  const bookGuest = (eventId: string, name: string, email: string, text: string) =>
    events.bookEvent(null, eventId, { ticketLabel: "Free place", attendeeName: name, attendeeEmail: email, dietaryRequirements: text });

  it("stores the answer only when the event is catered AND asks", async () => {
    const asks = await seed({ catered: true, asksDietary: true });
    const cateredOnly = await seed({ catered: true, asksDietary: false });
    const neither = await seed({ catered: false, asksDietary: true });
    for (const ev of [asks, cateredOnly, neither]) expect((await bookGuest(ev.id, "Dana Guest", "dana@example.org", "Vegan")).ok).toBe(true);
    const stored = async (eventId: string) =>
      (await db.select({ d: schema.eventTickets.dietaryRequirements }).from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId)))[0]?.d;
    expect(await stored(asks.id)).toBe("Vegan");
    expect(await stored(cateredOnly.id)).toBeNull();
    expect(await stored(neither.id)).toBeNull();
  });

  it("turning catering off turns asking off with it", async () => {
    const ev = await seed({ catered: true, asksDietary: true });
    await events.updateEvent(admin, ev.id, { catered: false });
    const [row] = await db.select({ catered: schema.events.catered, asks: schema.events.asksDietary }).from(schema.events).where(eq(schema.events.id, ev.id));
    expect(row).toEqual({ catered: false, asks: false });
  });

  it("the answer reaches the attendee list, its export and the catering list, with speakers", async () => {
    const ev = await seed({ catered: true, asksDietary: true });
    await bookGuest(ev.id, "Dana Guest", "dana@example.org", "Vegan\nNo nuts");
    const [speaker] = await db.insert(schema.members).values({ email: "sp@example.org", firstName: "Sam", lastName: "Speaker" }).returning();
    await db.insert(schema.eventPeople).values({ eventId: ev.id, memberId: speaker!.id, role: "speaker" });

    const list = await attendees.listAttendees(admin, ev.id);
    expect(list!.rows[0]!.dietary).toBe("Vegan\nNo nuts");
    expect(list!.counts.withDietary).toBe(1);

    const out = await attendees.exportEventAttendees(admin, ev.id);
    const [head, line] = out!.csv.split("\n");
    expect(head).toContain("Dietary notes");
    expect(line).toContain("Vegan No nuts");

    // The speaker answers through their signed link; a wrong token does nothing.
    expect(await dietary.saveSpeakerDietary(ev.id, speaker!.id, "x".repeat(32), "Gluten free")).toBe(false);
    const t = tokens.dietaryLinkToken(speaker!.id, ev.id);
    expect(await dietary.saveSpeakerDietary(ev.id, speaker!.id, t, "Gluten free")).toBe(true);
    expect((await dietary.speakerDietaryForm({ slug: ev.slug }, speaker!.id, t))!.dietary).toBe("Gluten free");

    const catering = await attendees.cateringList(admin, ev.id);
    expect(catering!.rows).toEqual([
      { name: "Sam Speaker", kind: "speaker", dietary: "Gluten free" },
      { name: "Dana Guest", kind: "attendee", dietary: "Vegan\nNo nuts" },
    ]);
    const csv = await attendees.exportCateringList(admin, ev.id);
    expect(csv!.csv.split("\n")[0]).toBe("Name,Attending as,Dietary notes");
    expect(csv!.csv).not.toContain("dana@example.org");
  });

  it("a non-catered event's export has no dietary column", async () => {
    const ev = await seed({ catered: false, asksDietary: false });
    await bookGuest(ev.id, "Dana Guest", "dana@example.org", "Vegan");
    const out = await attendees.exportEventAttendees(admin, ev.id);
    expect(out!.csv.split("\n")[0]).not.toContain("Dietary");
  });

  it("the speaker link opens nothing on an event that does not ask", async () => {
    const ev = await seed({ catered: true, asksDietary: false });
    const [speaker] = await db.insert(schema.members).values({ email: "sp@example.org", firstName: "Sam", lastName: "Speaker" }).returning();
    await db.insert(schema.eventPeople).values({ eventId: ev.id, memberId: speaker!.id, role: "speaker" });
    const t = tokens.dietaryLinkToken(speaker!.id, ev.id);
    expect(await dietary.speakerDietaryForm({ slug: ev.slug }, speaker!.id, t)).toBeNull();
  });

  it("🛑 a member without Events can neither read nor export the catering list", async () => {
    const ev = await seed({ catered: true, asksDietary: true });
    const [m] = await db.insert(schema.members).values({ email: "m@example.org", firstName: "Joan", lastName: "Member" }).returning();
    const member = { id: m!.id, role: "member" as const };
    await expect(attendees.cateringList(member, ev.id)).rejects.toThrow();
    await expect(attendees.exportCateringList(member, ev.id)).rejects.toThrow();
  });
});
