import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// DUPLICATING AN EVENT (§147, the Status… menu's first item).
//
// What is under test is not "a row appeared" — it is the LINE between what
// carries and what must not. Every assertion below is one half of that line, and
// three of them are the ones that would be silent in production: a copy holding
// the old event's attachment KEYS (deleting the copy's file would delete the
// original's bytes), a copy holding the old event's Zoom meeting (next year's
// attendees sent to last year's room), and a copy that is somehow published.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("duplicating an event (integration)", () => {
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
    // The actor has to be a real member row: `audit_log.actor_id` is a foreign
    // key, and creating the copy writes a price-change entry through
    // `updateEvent`. recordAudit swallows its own errors, so without this the
    // run is green over a console full of constraint violations.
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  /** A fully furnished event: the thing worth copying, with one of everything
   *  the decision list mentions. */
  const seed = async () => {
    const [picture] = await db
      .insert(schema.siteFiles)
      .values({ title: "Poster", storageKey: "site/poster.png", filename: "poster.png", contentType: "image/png", sizeBytes: 100, alt: "A poster" })
      .returning();
    const [venue] = await db.insert(schema.venues).values({ name: "Regent's", address: "1 Park Road", city: "London", postcode: "NW1 4NK" }).returning();
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Annual conference",
        slug: "annual-conference",
        startsAt: new Date("2026-03-14T10:00:00Z"),
        endsAt: new Date("2026-03-14T16:30:00Z"),
        format: "hybrid",
        venueId: venue!.id,
        capacity: 80,
        cpdHours: 5,
        published: true,
        bookingOpen: true,
        recordingAvailable: true,
        contactFormEnabled: true,
        donationsEnabled: true,
        onlinePlatform: "zoom",
        joinUrl: "https://zoom.us/j/last-years-room",
        zoomMeetingId: "8877665544",
        imageId: picture!.id,
        links: [{ text: "Programme", url: "https://example.org/programme" }],
        speakers: [{ name: "Lorenzo Bellucci", bio: "Existential psychotherapist.", imageId: picture!.id }],
        attachments: [{ key: `event-attachments/abc/one.pdf`, name: "Joining notes.pdf", mime: "application/pdf", size: 2048 }],
      })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 6500, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 9500, position: 1 },
      { eventId: ev!.id, label: "Student / unwaged", pricePennies: 4500, concession: true, eligibility: "With a student card", position: 2 },
    ]);
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, attendeeName: "Joan Bardwell", attendeeEmail: "joan@example.org", ticketType: "Standard" });
    return { ev: ev!, picture: picture!, venue: venue! };
  };

  it("copies the event into a NEW DRAFT, with its own slug and a marked title", async () => {
    const { ev } = await seed();
    const made = await events.duplicateEvent(admin, ev.id);
    expect(made).not.toBeNull();
    expect(made!.id).not.toBe(ev.id);

    const copy = await events.getEventForAdmin(admin, made!.id);
    expect(copy).not.toBeNull();
    expect(copy!.title).toBe("Annual conference (copy)");
    // A slug of its own, so the two events do not fight over one public URL.
    expect(copy!.slug).not.toBe(ev.slug);
    // 🛑 BORN A DRAFT. `published` is typed out of the create input AND
    // destructured off at run time, so this cannot regress quietly.
    expect(copy!.published).toBe(false);
    expect(copy!.cancelled).toBe(false);

    // And the original is untouched — the whole argument for Duplicate being a
    // quiet menu item is that it changes nothing here.
    const source = await events.getEventForAdmin(admin, ev.id);
    expect(source!.title).toBe("Annual conference");
    expect(source!.published).toBe(true);
  });

  it("carries the details, the tiers, the links, the speakers and the picture", async () => {
    const { ev, picture, venue } = await seed();
    const made = await events.duplicateEvent(admin, ev.id);
    const copy = (await events.getEventForAdmin(admin, made!.id))!;
    const source = (await events.getEventForAdmin(admin, ev.id))!;

    // The DATES come across unchanged, both ends — so the copy keeps the event's
    // length, and its date is visibly last year's rather than a plausible one
    // Harbour invented.
    expect(copy.startsAtLocal).toBe(source.startsAtLocal);
    expect(copy.endsAtLocal).toBe(source.endsAtLocal);

    expect(copy.format).toBe("hybrid");
    expect(copy.venueId).toBe(venue.id);
    expect(copy.capacity).toBe(80);
    expect(copy.cpdHours).toBe(5);
    expect(copy.recordingAvailable).toBe(true);
    expect(copy.contactFormEnabled).toBe(true);
    expect(copy.donationsEnabled).toBe(true);
    expect(copy.onlinePlatform).toBe("zoom");

    // The picture and the speaker's headshot are ids into the shared library,
    // so two events pointing at one picture breaks nothing.
    expect(copy.imageId).toBe(picture.id);
    expect(copy.speakers).toEqual(source.speakers);
    expect(copy.links).toEqual(source.links);

    // Priced identically, note and concession flag included — and the headline
    // prices re-derived from those tiers rather than copied. As types of its
    // own: a type's id is what its tickets are counted by, so the copy's must
    // not be the original's.
    const withoutId = <T extends { id?: string }>({ id: _id, ...t }: T) => t;
    expect(copy.tiers.map(withoutId)).toEqual(source.tiers.map(withoutId));
    for (const t of copy.tiers) expect(source.tiers.map((s) => s.id)).not.toContain(t.id);
    expect(copy.publicPricePennies).toBe(9500);
    expect(copy.memberPricePennies).toBe(6500);
  });

  it("does NOT carry the bookings, the attachments or the Zoom meeting", async () => {
    const { ev } = await seed();
    const made = await events.duplicateEvent(admin, ev.id);

    const tickets = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, made!.id));
    expect(tickets).toHaveLength(0);

    const [row] = await db.select().from(schema.events).where(eq(schema.events.id, made!.id));
    // 🛑 THE ATTACHMENT KEYS ARE THE DANGEROUS ONE. They are storage paths under
    // the SOURCE event's id, and `updateEvent` deletes the object behind any
    // attachment removed from an event — so a copy carrying them would let
    // somebody tidying the copy delete the original's file.
    expect(row!.attachments ?? []).toHaveLength(0);
    // Last year's room, and the link to it.
    expect(row!.zoomMeetingId).toBeNull();
    expect(row!.joinUrl).toBeNull();
  });

  it("gives the copy the STANDARD reminder schedule, not the original's", async () => {
    const { ev } = await seed();
    // A reminder the office added by hand to the original. It must not follow
    // the copy: the copy is a new event and gets what a new event gets.
    await db.insert(schema.eventReminders).values({ eventId: ev.id, kind: "book", audienceLabel: "Committee", offsetDays: 60, sendAt: new Date("2026-01-13T09:00:00Z") });

    const made = await events.duplicateEvent(admin, ev.id);
    const mine = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, made!.id));
    expect(mine.some((r) => r.offsetDays === 60)).toBe(false);
    // What `createDefaultReminders` seeds for any new event: the attend
    // reminder, 24 hours out.
    expect(mine.some((r) => r.kind === "attend")).toBe(true);
  });

});
