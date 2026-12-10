import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// An event's hosts and its speakers with a person record are owed the same
// Certificate of Attendance as ticket holders, with no ticket: attended by
// default once the event has passed. A guest speaker typed in as free text has
// no record and is left out.
describe.skipIf(!hasDb)("CPD certificates for hosts and speakers (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/cpd-certificates.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eventId: string;
  const admin = { id: "00000000-0000-4000-8000-000000000001", role: "superadmin" } as never;
  const after = new Date("2026-08-07T10:00:00Z");

  const mkMember = async (email: string, first: string) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: first, lastName: "Person" }).returning({ id: schema.members.id });
    return m!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/cpd-certificates.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [e] = await db
      .insert(schema.events)
      .values({ slug: "prog-2026", title: "Working with Dreams", startsAt: new Date("2026-07-05T10:00:00Z"), endsAt: new Date("2026-07-05T12:00:00Z"), cpdHours: 2, cpdActivityType: 2 })
      .returning({ id: schema.events.id });
    eventId = e!.id;
  });

  it("lists a host and a speaker with a record, once each, with their role, and leaves a guest speaker out", async () => {
    const host = await mkMember("host@example.org", "Hazel");
    const speaker = await mkMember("speaker@example.org", "Sam");
    const booker = await mkMember("booker@example.org", "Bea");
    const both = await mkMember("both@example.org", "Bo");
    await db.insert(schema.eventPeople).values([
      { eventId, memberId: host, role: "host", isHost: true },
      { eventId, memberId: speaker, role: "speaker" },
      { eventId, memberId: both, role: "speaker", isHost: true },
    ]);
    await db.insert(schema.eventTickets).values([
      { eventId, memberId: booker, attendeeEmail: "booker@example.org" },
      { eventId, memberId: both, attendeeEmail: "both@example.org" },
    ]);
    await db.update(schema.events).set({ speakers: [{ name: "Dr Guest Speaker", bio: "", imageId: null }] }).where((await import("drizzle-orm")).eq(schema.events.id, eventId));

    const ctx = await svc.getCertContext(admin, eventId);
    const by = new Map(ctx!.recipients.map((r) => [r.memberId, r]));
    expect(ctx!.recipients).toHaveLength(4);
    expect(by.get(host)).toMatchObject({ programme: "Host", attended: true });
    expect(by.get(speaker)).toMatchObject({ programme: "Speaker", attended: true });
    expect(by.get(both)).toMatchObject({ programme: "Host, Speaker" });
    expect(by.get(booker)!.programme).toBeNull();
    // The event has passed, so they count as attended with no ticket.
    const sent = await svc.sendCpdCertificates(admin, eventId, [host, speaker], 2);
    expect(sent).toEqual({ ok: true, sent: 2 });
  });

  it("a member's own list holds the events they ran, and their certificate downloads", async () => {
    const host = await mkMember("host@example.org", "Hazel");
    await db.insert(schema.eventPeople).values({ eventId, memberId: host, role: "host", isHost: true });

    const own = await svc.listOwnCpdCertificates({ id: host, role: "member" } as never, after);
    expect(own.map((o) => o.eventId)).toEqual([eventId]);
    expect(await svc.getOwnCertFile({ id: host, role: "member" } as never, eventId, after)).not.toBeNull();
    // Before the event has happened: nothing yet.
    expect(await svc.listOwnCpdCertificates({ id: host, role: "member" } as never, new Date("2026-07-01T00:00:00Z"))).toEqual([]);
    // Somebody not on the programme and without a ticket gets nothing.
    const stranger = await mkMember("stranger@example.org", "Sid");
    expect(await svc.getOwnCertFile({ id: stranger, role: "member" } as never, eventId, after)).toBeNull();
  });

  it("the agent's owed list and the send include a host once, even if they also booked", async () => {
    const host = await mkMember("host@example.org", "Hazel");
    await db.insert(schema.eventPeople).values({ eventId, memberId: host, role: "host", isHost: true });
    await db.insert(schema.eventTickets).values({ eventId, memberId: host, attendeeEmail: "host@example.org", attended: true, attendedAt: new Date("2026-07-05T12:00:00Z") });

    const records = await import("../../src/services/agent-events-records.js");
    const plan = await records.assertCertificates(admin, eventId, after);
    expect(plan.memberIds).toEqual([host]);
    const ctx = await svc.getCertContext(admin, eventId);
    expect(ctx!.recipients.filter((r) => r.memberId === host)).toHaveLength(1);
  });
});
