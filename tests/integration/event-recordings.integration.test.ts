import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * Who may watch what, through the service, against a live database. What is
 * asserted is that a recording (and its passcode) never leaves the service for
 * a viewer the rule refuses, not that a page declined to render it.
 */
describe.skipIf(!hasDb)("event recordings — who may watch what (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/event-recordings.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  let eventId: string;
  type Actor = { id: string; role: "member" | "events_admin" | "website_editor" };
  let member: Actor;
  let lapsed: Actor;
  let staff: Actor;
  let websiteEditor: Actor;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/event-recordings.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    await resetDb();
  });

  const addPerson = async (email: string, role: Actor["role"] = "member"): Promise<Actor> => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "A", lastName: email.split("@")[0]! }).returning({ id: schema.members.id });
    return { id: m!.id, role };
  };

  beforeEach(async () => {
    await resetDb();
    const [ev] = await db
      .insert(schema.events)
      .values({ slug: "recorded-webinar", title: "Recorded webinar", startsAt: new Date("2026-01-15T18:30:00Z"), published: true })
      .returning({ id: schema.events.id });
    eventId = ev!.id;
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    member = await addPerson("member@example.org");
    await db.insert(schema.memberships).values({ memberId: member.id, tierId: tier!.id, status: "active" });
    lapsed = await addPerson("lapsed@example.org");
    await db.insert(schema.memberships).values({ memberId: lapsed.id, tierId: tier!.id, status: "lapsed" });
    staff = await addPerson("events@example.org", "events_admin");
    websiteEditor = await addPerson("web@example.org", "website_editor");

    await db.insert(schema.eventRecordings).values([
      { eventId, label: "For members", url: "https://vimeo.com/members", visibility: "members", accessNote: "Password: existential-2026", position: 0 },
      { eventId, label: "Open", url: "https://www.youtube.com/watch?v=open", visibility: "public", position: 1 },
    ]);
  });

  const watchableFor = async (actor: Actor | null) => (await svc.listRecordingsForViewer(actor, eventId)).filter((r) => !r.locked).map((r) => r.label);

  it("shows each viewer what they may watch", async () => {
    expect(await watchableFor(null)).toEqual(["Open"]);
    expect(await watchableFor(member)).toEqual(["For members", "Open"]);
    expect(await watchableFor(lapsed)).toEqual(["Open"]);
    // Staff of the EVENTS section, not staff of any section.
    expect(await watchableFor(websiteEditor)).toEqual(["Open"]);
    expect(await watchableFor(staff)).toEqual(["For members", "Open"]);
  });

  it("lists a members' recording locked, with nothing that would play it", async () => {
    const listed = await svc.listRecordingsForViewer(lapsed, eventId);
    expect(listed.map((r) => r.label)).toEqual(["For members", "Open"]);
    const locked = listed.filter((r) => r.locked);
    expect(locked).toEqual([{ locked: true, id: expect.any(String), label: "For members", audience: "Available to members", for: "members" }]);
    expect(JSON.stringify(listed)).not.toContain("vimeo.com");
    expect(JSON.stringify(listed)).not.toContain("existential-2026");
  });

  it("hands the passcode to a member", async () => {
    const forMembers = (await svc.listRecordingsForViewer(member, eventId)).find((r) => r.label === "For members");
    expect(forMembers).toMatchObject({ locked: false, url: "https://vimeo.com/members", accessNote: "Password: existential-2026" });
  });

  it("builds the archive and its count from what the viewer may watch", async () => {
    expect((await svc.recordingArchive(member)).flatMap((e) => e.recordings.map((r) => r.label))).toEqual(["For members", "Open"]);
    expect(await svc.visibleRecordingCount(null)).toBe(1);
    await db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId));
    expect(await svc.recordingArchive(staff)).toEqual([]);
  });

  describe("people who booked", () => {
    let booker: Actor;
    let cancelled: Actor;
    let outsider: Actor;
    const place = (memberId: string, cancelledAt: Date | null = null) =>
      db.insert(schema.eventTickets).values({ eventId, memberId, attendeeName: "A", attendeeEmail: "a@example.org", ticketType: "Standard", cancelledAt });
    beforeEach(async () => {
      await db.insert(schema.eventRecordings).values({ eventId, label: "For bookers", url: "https://vimeo.com/bookers", visibility: "booked", position: 2 });
      booker = await addPerson("booker@example.org", "member");
      cancelled = await addPerson("cancelled@example.org", "member");
      outsider = await addPerson("outsider@example.org", "member");
      await place(booker.id);
      await place(cancelled.id, new Date());
      // A member of the Society who did not book: `member` above holds no place.
    });

    it("lets a booked non-member watch, and nobody else bar staff", async () => {
      expect(await watchableFor(booker)).toEqual(["Open", "For bookers"]);
      expect(await watchableFor(cancelled)).toEqual(["Open"]);
      expect(await watchableFor(outsider)).toEqual(["Open"]);
      expect(await watchableFor(member)).toEqual(["For members", "Open"]);
      expect(await watchableFor(null)).toEqual(["Open"]);
      expect(await watchableFor(staff)).toEqual(["For members", "Open", "For bookers"]);
    });

    it("lists it locked, never playable, to someone who did not book", async () => {
      const listed = await svc.listRecordingsForViewer(member, eventId);
      expect(listed.find((r) => r.label === "For bookers")).toEqual({ locked: true, id: expect.any(String), label: "For bookers", audience: "Available to people who booked", for: "booked" });
      expect(JSON.stringify(listed)).not.toContain("vimeo.com/bookers");
    });

    it("follows the booking into the archive and its count", async () => {
      expect((await svc.recordingArchive(booker)).flatMap((e) => e.recordings.map((r) => r.label))).toEqual(["Open", "For bookers"]);
      expect((await svc.recordingArchive(cancelled)).flatMap((e) => e.recordings.map((r) => r.label))).toEqual(["Open"]);
      expect(await svc.visibleRecordingCount(booker)).toBe(2);
    });

    it("counts the person who paid for a place held by someone else", async () => {
      const guest = await addPerson("guest@example.org", "member");
      const [c] = await db.insert(schema.contributions).values({ memberId: outsider.id, type: "event_ticket", amountPennies: 1000, status: "succeeded" }).returning({ id: schema.contributions.id });
      await db.insert(schema.eventTickets).values({ eventId, memberId: guest.id, contributionId: c!.id, attendeeName: "G", attendeeEmail: "g@example.org", ticketType: "Standard" });
      expect(await watchableFor(outsider)).toEqual(["Open", "For bookers"]);
    });
  });

  describe("editing", () => {
    it("adds a recording for members unless told otherwise", async () => {
      const rec = await svc.addRecording(staff, eventId, { label: "Keynote", url: "https://vimeo.com/keynote" });
      expect(rec.visibility).toBe("members");
      const admin = await svc.listRecordingsForAdmin(staff, eventId);
      expect(admin.map((r) => [r.label, r.visibility])).toEqual([
        ["For members", "members"],
        ["Open", "public"],
        ["Keynote", "members"],
      ]);
    });

    it("refuses a level other than the two, and a link that isn't http(s)", async () => {
      await expect(svc.addRecording(staff, eventId, { label: "x", url: "https://vimeo.com/x", visibility: "attendees" })).rejects.toThrow(/visibility/i);
      await expect(svc.addRecording(staff, eventId, { label: "x", url: "javascript:alert(1)" })).rejects.toThrow(/http/i);
    });
  });
});
