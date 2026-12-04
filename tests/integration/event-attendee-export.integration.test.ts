import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// THE ATTENDEE LIST AS A CSV (§147 sends the export here; §125 gives it its
// dialog).
//
// The assertions that matter are the ones a reader of the FILE would be misled
// by and nobody would notice on screen: "Member" meaning what it means
// everywhere else (a lapsed membership does not count), an "Attended" column
// that does not accuse fourteen people of missing an event that has not
// happened, and the Activity line that answers "who took the attendee list".

const hasDb = await testDbAvailable();

const rowsOf = (csv: string): string[] => csv.split("\n");

describe.skipIf(!hasDb)("exporting an event's attendees (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let attendees: typeof import("../../src/services/event-attendees.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    attendees = await import("../../src/services/event-attendees.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    // The audit line's actor is a FOREIGN KEY to members, and recordAudit
    // swallows its own errors — so without a real row the trail would simply be
    // empty and the assertion below would be testing nothing.
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  /** One current member, one FORMER member and one person who never had a
   *  membership — the three states the Member column has to tell apart. */
  const seed = async (startsAt: Date) => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "full", name: "Full", pricePennies: 9000 }).returning();
    const [current] = await db.insert(schema.members).values({ email: "joan@example.org", firstName: "Joan", lastName: "Bardwell" }).returning();
    const [former] = await db.insert(schema.members).values({ email: "lena@example.org", firstName: "Lena", lastName: "Prior" }).returning();
    await db.insert(schema.memberships).values({ memberId: current!.id, tierId: tier!.id, status: "active" });
    await db.insert(schema.memberships).values({ memberId: former!.id, tierId: tier!.id, status: "lapsed" });
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Time and the clinic", slug: "time-and-the-clinic", startsAt, endsAt: new Date(startsAt.getTime() + 3 * 3600_000), capacity: 40, published: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 3000, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 4500, position: 1 },
      { eventId: ev!.id, label: "Student / unwaged", pricePennies: 1500, concession: true, position: 2 },
    ]);
    return { ev: ev!, current: current!, former: former! };
  };

  it("writes the house CSV format, and names the file after the event", async () => {
    const { ev, current } = await seed(new Date(Date.now() + 14 * 86_400_000));
    await db.insert(schema.eventTickets).values({
      eventId: ev.id,
      memberId: current.id,
      attendeeName: "Joan Bardwell",
      attendeeEmail: "joan@example.org",
      ticketType: "Member",
      accessNeeds: "Large print handouts.\nHearing loop needed.",
    });

    const out = await attendees.exportEventAttendees(admin, ev.id);
    expect(out).not.toBeNull();
    expect(out!.filename).toBe("harbour-attendees-time-and-the-clinic.csv");
    expect(out!.count).toBe(1);

    const lines = rowsOf(out!.csv);
    expect(lines[0]).toBe("Name,Email,Ticket,Rate for,Price,Booked,Member,Concession,Declared eligible,Access needs,Attended,Cancelled,Cancellation reason");
    // Money as a decimal with no symbol, booleans as the words, and free text
    // flattened to one line — docs/data-export.md's format rules, through the
    // shared formatters rather than a fourth private copy of them.
    expect(lines[1]).toContain("30.00");
    expect(lines[1]).toContain("Yes");
    expect(lines[1]).toContain("Large print handouts. Hearing loop needed.");
    // LF, not CRLF — what `toCsv` has always emitted, and what every importer
    // researched for the portable export accepts.
    expect(out!.csv).not.toContain("\r");
  });

  it("🛑 MEMBER MEANS A CURRENT MEMBER — a lapsed one is No", async () => {
    const { ev, current, former } = await seed(new Date(Date.now() + 14 * 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: current.id, attendeeName: "Joan Bardwell", ticketType: "Member" },
      { eventId: ev.id, memberId: former.id, attendeeName: "Lena Prior", ticketType: "Standard" },
      { eventId: ev.id, attendeeName: "Sam Guest", ticketType: "Standard" },
    ]);

    const csv = (await attendees.exportEventAttendees(admin, ev.id))!.csv;
    const line = (name: string) => rowsOf(csv).find((r) => r.startsWith(name))!;
    // The same predicate the screen's Members / Non-members split uses
    // (services/membership-check.ts). A second derivation here is exactly the
    // drift this test exists to catch.
    expect(line("Joan Bardwell").split(",")[6]).toBe("Yes");
    expect(line("Lena Prior").split(",")[6]).toBe("No");
    expect(line("Sam Guest").split(",")[6]).toBe("No");
  });

  it("answers Attended once the event is past", async () => {
    const past = await seed(new Date(Date.now() - 14 * 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: past.ev.id, memberId: past.current.id, attendeeName: "Joan Bardwell", ticketType: "Member", attended: true, attendedAt: new Date() },
      { eventId: past.ev.id, attendeeName: "Sam Guest", ticketType: "Standard", attended: false, attendedAt: new Date() },
    ]);
    const after = (await attendees.exportEventAttendees(admin, past.ev.id))!.csv;
    const line = (name: string) => rowsOf(after).find((r) => r.startsWith(name))!;
    expect(line("Joan Bardwell").split(",")[10]).toBe("Yes");
    expect(line("Sam Guest").split(",")[10]).toBe("No");
  });

  it("keeps the cancelled bookings, flagged — the file is the whole list", async () => {
    const { ev, current } = await seed(new Date(Date.now() + 14 * 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: current.id, attendeeName: "Joan Bardwell", ticketType: "Member" },
      { eventId: ev.id, attendeeName: "Gone Away", ticketType: "Standard", cancelledAt: new Date("2026-02-03T09:00:00Z"), cancellationReason: "Double booked" },
    ]);

    const out = (await attendees.exportEventAttendees(admin, ev.id))!;
    // Two rows, where the screen's "SHOWING 1 OF 1" counts the room. Dropping
    // them silently is what makes a door list wrong in the direction nobody
    // checks.
    expect(out.count).toBe(2);
    const gone = rowsOf(out.csv).find((r) => r.startsWith("Gone Away"))!;
    expect(gone).toContain("2026-02-03");
    expect(gone).toContain("Double booked");
  });

  it("neutralises a formula, so a name cannot execute in Excel", async () => {
    const { ev } = await seed(new Date(Date.now() + 14 * 86_400_000));
    await db.insert(schema.eventTickets).values({ eventId: ev.id, attendeeName: "=cmd|'/c calc'!A1", ticketType: "Standard" });
    const csv = (await attendees.exportEventAttendees(admin, ev.id))!.csv;
    // Through the shared `esc()` in services/exports.ts: prefixed with an
    // apostrophe, so the cell is text rather than a formula Excel runs.
    expect(rowsOf(csv)[1]).toMatch(/^'=cmd/);
  });

  it("writes ONE Activity line, naming the event", async () => {
    const { ev, current } = await seed(new Date(Date.now() + 14 * 86_400_000));
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: current.id, attendeeName: "Joan Bardwell", ticketType: "Member" });

    await attendees.exportEventAttendees(admin, ev.id);
    const entries = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.event_attendees"));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.subjectLabel).toBe("Time and the clinic");
    expect(entries[0]!.detail).toMatchObject({ eventId: ev.id, rows: 1 });
    // 🛑 The event id goes in `detail`, never in `subjectId` — that column is a
    // foreign key to members, and recordAudit swallows the violation, so the
    // entry would never appear at all.
    expect(entries[0]!.subjectId).toBeNull();
  });

  it("is events:write, and unknown events return null rather than an empty file", async () => {
    const { ev } = await seed(new Date(Date.now() + 14 * 86_400_000));
    expect(await attendees.exportEventAttendees(admin, "00000000-0000-0000-0000-00000000dead")).toBeNull();
    expect(await attendees.exportEventAttendees(admin, "not-a-uuid")).toBeNull();
    await expect(attendees.exportEventAttendees({ id: admin.id, role: "journal_admin" }, ev.id)).rejects.toThrow();
  });
});
