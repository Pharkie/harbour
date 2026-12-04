import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// CPD attendance for an ONLINE event on Zoom with Harbour's meeting comes from
// Zoom's report or a staff tick, once the report has been read. Before that,
// and for any other event, the default-on-pass applies.

type P = { registrantId: string | null; email: string | null; leftAt?: Date | null; minutes?: number };
const zoomApi = vi.hoisted(() => ({
  fail: false as boolean,
  participants: null as P[] | null,
  keys: [] as string[],
  registered: [] as string[],
  deleted: [] as string[],
  created: 0,
}));
vi.mock("../../src/services/zoom.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/zoom.js")>();
  return {
    ...real,
    isZoomConfigured: async () => true,
    meetingParticipants: async (key: string) => {
      zoomApi.keys.push(key);
      if (zoomApi.fail) return { ok: false, reason: "error" };
      const list = zoomApi.participants ?? [{ registrantId: null, email: "seen@example.com", minutes: 42 }];
      return { ok: true, participants: list.map((p) => ({ name: "", joinedAt: new Date(), leftAt: p.leftAt ?? null, minutes: p.minutes ?? 5, registrantId: p.registrantId, email: p.email })) };
    },
    createEventMeeting: async () => {
      zoomApi.created += 1;
      return { ok: true, meeting: { meetingId: `m-${zoomApi.created}`, meetingUuid: `uuid-${zoomApi.created}`, joinUrl: "https://zoom.example/j" } };
    },
    updateEventMeeting: async () => ({ ok: true }),
    deleteEventMeeting: async (id: string) => {
      zoomApi.deleted.push(id);
      return { ok: true };
    },
    addRegistrant: async (_m: string, person: { email: string }) => {
      zoomApi.registered.push(person.email);
      return { ok: true, registrant: { registrantId: `r-${person.email}`, joinUrl: `https://zoom.example/w/${person.email}` } };
    },
    cancelRegistrant: async () => ({ ok: true }),
  };
});
vi.mock("../../src/services/extensions.js", async (orig) => ({ ...(await orig<typeof import("../../src/services/extensions.js")>()), extensionLive: async () => true }));
const queued = vi.hoisted(() => [] as { eventId: string; uuid?: string }[]);
vi.mock("../../src/services/jobs.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/jobs.js")>()),
  enqueueZoomAttendance: async (eventId: string, uuid?: string) => {
    queued.push({ eventId, uuid });
  },
}));

const hasDb = await testDbAvailable();
const DAY = 86_400_000;

describe.skipIf(!hasDb)("Zoom as the record of attendance (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let attendees: typeof import("../../src/services/event-attendees.js");
  let zoom: typeof import("../../src/services/event-zoom.js");
  let certs: typeof import("../../src/services/cpd-certificates.js");
  let hooks: typeof import("../../src/services/zoom-events.js");
  let eventsSvc: typeof import("../../src/services/events.js");
  let admin: { id: string; role: "superadmin" };
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    attendees = await import("../../src/services/event-attendees.js");
    zoom = await import("../../src/services/event-zoom.js");
    certs = await import("../../src/services/cpd-certificates.js");
    hooks = await import("../../src/services/zoom-events.js");
    eventsSvc = await import("../../src/services/events.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    Object.assign(zoomApi, { fail: false, participants: null, keys: [], registered: [], deleted: [], created: 0 });
    queued.length = 0;
    const [a] = await db.insert(schema.members).values({ email: "office@example.com", firstName: "Olive", lastName: "Office" }).returning();
    admin = { id: a!.id, role: "superadmin" };
  });

  type Over = { format?: string; onlinePlatform?: string | null; zoomMeetingId?: string | null; zoomReportReadAt?: Date | null; startsAt?: Date };
  async function seed(over: Over = {}) {
    const [seen] = await db.insert(schema.members).values({ email: "seen@example.com", firstName: "Sean", lastName: "Seen" }).returning();
    const [missed] = await db.insert(schema.members).values({ email: "missed@example.com", firstName: "Mia", lastName: "Missed" }).returning();
    const [phone] = await db.insert(schema.members).values({ email: "phone@example.com", firstName: "Pat", lastName: "Phone" }).returning();
    const startsAt = over.startsAt ?? new Date(Date.now() - 2 * DAY);
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "CPD Zoom", slug: `z-${n++}`, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), cpdHours: 1, published: true, format: "online", onlinePlatform: "zoom", zoomMeetingId: "123", ...over })
      .returning();
    await db.insert(schema.eventTickets).values([seen!, missed!, phone!].map((m) => ({ eventId: ev!.id, memberId: m.id, attendeeEmail: m.email })));
    return { ev: ev!, seen: seen!, missed: missed!, phone: phone! };
  }
  const attendedOf = async (eventId: string): Promise<Record<string, { attended: boolean; zoomSeen: boolean | null }>> => {
    const list = await attendees.listAttendees(admin, eventId);
    return Object.fromEntries(list!.rows.map((r) => [r.email ?? "", { attended: r.attended, zoomSeen: r.zoomSeen }]));
  };
  const readAt = async (eventId: string) => (await db.select({ at: schema.events.zoomReportReadAt }).from(schema.events).where(eq(schema.events.id, eventId)))[0]!.at;

  it("until the report is read the default applies; once read only who Zoom saw, or staff ticked, counts", async () => {
    const { ev, phone } = await seed();
    // No report read yet: the default, everybody attended.
    expect(Object.values(await attendedOf(ev.id)).every((r) => r.attended)).toBe(true);

    await zoom.reconcileEventAttendance(ev.id);
    expect(await readAt(ev.id)).not.toBeNull();
    const [phonePlace] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, phone.id));
    await attendees.setTicketAttendance(admin, phonePlace!.id, true);

    const after = await attendedOf(ev.id);
    expect(after["seen@example.com"]).toEqual({ attended: true, zoomSeen: true });
    expect(after["missed@example.com"]).toEqual({ attended: false, zoomSeen: false });
    expect(after["phone@example.com"]).toEqual({ attended: true, zoomSeen: false });

    const ctx = await certs.getCertContext(admin, ev.id);
    expect(ctx!.recipients.filter((r) => r.attended)).toHaveLength(2);
    expect((await attendedOf(ev.id))["missed@example.com"]!.attended).toBe(false);
  });

  it("a default the certificates wrote before the read is withdrawn when the report is read; a staff untick stands", async () => {
    const { ev, missed, seen } = await seed();
    // Staff open the certificates while the report is unread: the default is written.
    await certs.getCertContext(admin, ev.id);
    const [seenPlace] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, seen.id));
    expect(seenPlace!.attended).toBe(true);
    // Staff untick somebody Zoom will see.
    await attendees.setTicketAttendance(admin, seenPlace!.id, false);

    await zoom.reconcileEventAttendance(ev.id);
    const rows = await attendedOf(ev.id);
    expect(rows["missed@example.com"]!.attended).toBe(false);
    expect(rows["phone@example.com"]!.attended).toBe(false);
    expect(rows["seen@example.com"]).toEqual({ attended: false, zoomSeen: true });
    const [mia] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, missed.id));
    expect(mia!.attendedAt).toBeNull();
  });

  it("a late read never withdraws a default from a place whose certificate is already issued", async () => {
    const { ev, missed } = await seed();
    await certs.getCertContext(admin, ev.id);
    // Mia's certificate went out while the report was unread; Pat's did not.
    await db.insert(schema.cpdCertificateNumbers).values({ eventId: ev.id, memberId: missed.id, year: 2026, seq: 1, number: "CPD-2026-0001" });
    await zoom.reconcileEventAttendance(ev.id);
    const rows = await attendedOf(ev.id);
    expect(rows["missed@example.com"]!.attended).toBe(true);
    expect(rows["phone@example.com"]!.attended).toBe(false);
    expect(rows["seen@example.com"]).toEqual({ attended: true, zoomSeen: true });
    // Staff can still untick the issued place.
    const [mia] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, missed.id));
    await attendees.setTicketAttendance(admin, mia!.id, false);
    expect((await attendedOf(ev.id))["missed@example.com"]!.attended).toBe(false);
  });

  it("an event moved off Zoom (even after the start), or without Harbour's meeting, keeps the default", async () => {
    const teams = await seed({ onlinePlatform: "teams", zoomReportReadAt: new Date() });
    expect(Object.values(await attendedOf(teams.ev.id)).every((r) => r.attended && r.zoomSeen === null)).toBe(true);
    await resetDb();
    const none = await seed({ zoomMeetingId: null });
    expect(Object.values(await attendedOf(none.ev.id)).every((r) => r.attended)).toBe(true);
    await resetDb();
    const inPerson = await seed({ format: "in_person", zoomReportReadAt: new Date() });
    expect(Object.values(await attendedOf(inPerson.ev.id)).every((r) => r.attended)).toBe(true);
  });

  it("a failed or empty report throws so the queue retries it, and stamps nothing", async () => {
    const { ev } = await seed();
    zoomApi.fail = true;
    await expect(zoom.reconcileEventAttendance(ev.id)).rejects.toThrow(/participant report/);
    zoomApi.fail = false;
    zoomApi.participants = [];
    await expect(zoom.reconcileEventAttendance(ev.id)).rejects.toThrow(/empty/);
    expect(await readAt(ev.id)).toBeNull();
    zoomApi.participants = null;
    expect((await zoom.reconcileEventAttendance(ev.id)).matched).toBe(1);
  });

  it("reads the occurrence the job carries, and ignores a join that ended before the start", async () => {
    const { ev } = await seed();
    zoomApi.participants = [
      { registrantId: null, email: "seen@example.com", leftAt: new Date(ev.startsAt.getTime() - DAY) },
      { registrantId: null, email: "missed@example.com" },
    ];
    await zoom.reconcileEventAttendance(ev.id, "occ-uuid");
    expect(zoomApi.keys).toEqual(["occ-uuid"]);
    const rows = await attendedOf(ev.id);
    expect(rows["seen@example.com"]!.attended).toBe(false);
    expect(rows["missed@example.com"]!.attended).toBe(true);
  });

  it("meeting.ended before the event starts queues nothing; after the start it queues its own occurrence", async () => {
    const early = await seed({ startsAt: new Date(Date.now() + DAY) });
    expect((await hooks.applyZoomEvent({ event: "meeting.ended", payload: { object: { id: "123", uuid: "early" } } })).applied).toBe("ignored:before-start");
    expect(queued).toEqual([]);
    // The early try's UUID is not kept either.
    expect((await db.select({ uuid: schema.events.zoomMeetingUuid }).from(schema.events).where(eq(schema.events.id, early.ev.id)))[0]!.uuid).toBeNull();
    await db.update(schema.events).set({ startsAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.events.id, early.ev.id));
    await hooks.applyZoomEvent({ event: "meeting.ended", payload: { object: { id: "123", uuid: "real" } } });
    expect(queued).toEqual([{ eventId: early.ev.id, uuid: "real" }]);
    // Once read, a later stray occurrence does not replace the stored UUID.
    await db.update(schema.events).set({ zoomReportReadAt: new Date() }).where(eq(schema.events.id, early.ev.id));
    await hooks.applyZoomEvent({ event: "meeting.ended", payload: { object: { id: "123", uuid: "stray" } } });
    const [row] = await db.select({ uuid: schema.events.zoomMeetingUuid }).from(schema.events).where(eq(schema.events.id, early.ev.id));
    expect(row!.uuid).toBe("real");
  });

  it("matches by registrant id when the email differs, and never ticks a cancelled place", async () => {
    const { ev, missed, seen } = await seed();
    await db.update(schema.eventTickets).set({ zoomRegistrantId: "reg-mia" }).where(eq(schema.eventTickets.memberId, missed.id));
    await db.update(schema.eventTickets).set({ cancelledAt: new Date() }).where(eq(schema.eventTickets.memberId, seen.id));
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: seen.id, attendeeEmail: seen.email });
    zoomApi.participants = [
      { registrantId: null, email: "seen@example.com" },
      { registrantId: "reg-mia", email: "other@example.org" },
    ];
    await zoom.reconcileEventAttendance(ev.id);
    const tickets = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id));
    expect(tickets.find((t) => t.memberId === missed.id)!.attended).toBe(true);
    expect(tickets.find((t) => t.memberId === seen.id && t.cancelledAt)!.attended).toBeFalsy();
    expect(tickets.find((t) => t.memberId === seen.id && !t.cancelledAt)!.attended).toBe(true);
  });

  it("a platform change alone tears the meeting down, and switching back re-registers live places only", async () => {
    const { ev, phone } = await seed({ startsAt: new Date(Date.now() + 7 * DAY), zoomMeetingId: null });
    await zoom.syncEventMeeting(ev.id);
    await zoom.backfillEventRegistrations(ev.id);
    expect(zoomApi.registered.sort()).toEqual(["missed@example.com", "phone@example.com", "seen@example.com"]);
    // Pat cancels: their link is revoked.
    const [patPlace] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, phone.id));
    await db.update(schema.eventTickets).set({ cancelledAt: new Date() }).where(eq(schema.eventTickets.id, patPlace!.id));
    await zoom.revokeTicketRegistration(patPlace!.id);
    expect((await eventsSvc.getEventForAdmin(admin, ev.id))!.zoomLinkHolders).toBe(2);

    // The platform alone, as an agent's change sends it.
    await eventsSvc.updateEvent(admin, ev.id, { onlinePlatform: "teams" });
    expect(zoomApi.deleted).toEqual(["m-1"]);
    const [off] = await db.select().from(schema.events).where(eq(schema.events.id, ev.id));
    expect(off!.zoomMeetingId).toBeNull();
    expect(off!.zoomReportReadAt).toBeNull();
    const links = await db.select({ url: schema.eventTickets.zoomJoinUrl }).from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id));
    expect(links.every((l) => l.url === null)).toBe(true);

    zoomApi.registered = [];
    await eventsSvc.updateEvent(admin, ev.id, { onlinePlatform: "zoom" });
    const [back] = await db.select().from(schema.events).where(eq(schema.events.id, ev.id));
    expect(back!.zoomMeetingId).toBe("m-2");
    expect(zoomApi.registered.sort()).toEqual(["missed@example.com", "seen@example.com"]);
  });

  it("switching platform after the start leaves the meeting and its report alone", async () => {
    const { ev } = await seed({ zoomReportReadAt: new Date() });
    await eventsSvc.updateEvent(admin, ev.id, { onlinePlatform: "teams" });
    expect(zoomApi.deleted).toEqual([]);
    const [row] = await db.select().from(schema.events).where(eq(schema.events.id, ev.id));
    expect(row!.zoomMeetingId).toBe("123");
    expect(row!.zoomReportReadAt).not.toBeNull();
  });

  it("staff read Zoom's record again from the Attendees tab", async () => {
    const { ev } = await seed();
    expect(await attendees.readZoomRecord(admin, ev.id)).toEqual({ ok: true, seen: 1 });
    expect(await readAt(ev.id)).not.toBeNull();
    zoomApi.fail = true;
    expect(await attendees.readZoomRecord(admin, ev.id)).toEqual({ ok: false, reason: "error" });
    zoomApi.fail = false;
    zoomApi.participants = [];
    expect(await attendees.readZoomRecord(admin, ev.id)).toEqual({ ok: false, reason: "not_ready" });
    const list = await attendees.listAttendees(admin, ev.id);
    expect(list!.event.zoomMeeting).toBe(true);
    expect(list!.event.zoomReadAt).not.toBeNull();
  });
});
