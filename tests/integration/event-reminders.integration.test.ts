import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { reminderSendAt } from "../../src/lib/event-reminders.js";

const hasDb = await testDbAvailable();

/** Whether the mocked transport takes mail ("live") or answers as email being
 *  off does ("off"). Live unless a test says otherwise. */
let transport: "live" | "off" = "live";
const sent: string[] = [];
/** Every call to the transport, sent or not: with email off there should be none. */
let attempts = 0;

// Spread the real module and replace only the boundary, so the recipient set,
// bulkSend and the comms rows all run for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => transport === "live",
    sendEmail: async (msg: { to: string | string[] }) => {
      attempts++;
      if (transport === "off") return { ok: false, reason: "not_configured" };
      sent.push(String(msg.to));
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});
// Without an account rate the bulk sender paces itself at one a second.
vi.mock("../../src/services/ses.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/ses.js")>();
  return { ...actual, isSesConfigured: () => true, sesSendRate: async () => 1000 };
});

// Automated event reminders: scheduling, the send-time recompute when an event
// moves, and the worker's guards (published / future / not-full, skip existing
// ticket-holders, honour the event-reminders category opt-out). A
// member_communications row is an email SES accepted, so that is what the
// tests assert on.
describe.skipIf(!hasDb)("event reminders (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/event-reminders.js");
  let prefs: typeof import("../../src/services/email-prefs.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/event-reminders.js");
    prefs = await import("../../src/services/email-prefs.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    transport = "live";
    sent.length = 0;
    attempts = 0;
  });

  const DAY = 24 * 60 * 60 * 1000;

  async function seed(opts: { startsAt: Date; published?: boolean; capacity?: number | null }) {
    // The admin takes no marketing, so a view of everyone reaches A, B and C.
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min", marketingOptIn: false });
    const members = await db
      .insert(schema.members)
      .values([
        { email: "a@example.com", firstName: "A", lastName: "One", accreditation: "UKCP", marketingOptIn: true },
        { email: "b@example.com", firstName: "B", lastName: "Two", accreditation: "UKCP", marketingOptIn: true },
        { email: "c@example.com", firstName: "C", lastName: "Three", accreditation: "UKCP", marketingOptIn: true },
      ])
      .returning({ id: schema.members.id, email: schema.members.email });
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Workshop", slug: `w-${opts.startsAt.getTime()}`, startsAt: opts.startsAt, published: opts.published ?? true, capacity: opts.capacity ?? null })
      .returning();
    const [view] = await db.insert(schema.savedViews).values({ name: "Workshop folk", scope: "shared", filter: {} }).returning({ id: schema.savedViews.id });
    return { members, ev: ev!, aud: `view:${view!.id}` };
  }

  const commsFor = async (subject: string) => db.select({ memberId: schema.memberCommunications.memberId }).from(schema.memberCommunications).where(eq(schema.memberCommunications.subject, subject));

  it("schedules a reminder at start − offset and lists it", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev, aud } = await seed({ startsAt });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);

    const list = await svc.listEventReminders(admin, ev.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(id);
    expect(list[0]!.offsetDays).toBe(7);
    expect(list[0]!.status).toBe("scheduled");
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    // London days before, at the event's London time: pinned in tests/unit/event-reminder-send-at.test.ts.
    expect(row!.sendAt.getTime()).toBe(reminderSendAt(startsAt, 7).getTime());
  });

  it("sends to the opted-in audience, skipping members who already hold a ticket", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev, aud } = await seed({ startsAt });
    // C already booked → should be skipped.
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: members.find((m) => m.email === "c@example.com")!.id });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));

    await svc.runEventReminder(id, row!.sendAt.getTime());

    const comms = await commsFor("Reminder: Workshop");
    const got = new Set(comms.map((c) => c.memberId));
    expect(got.size).toBe(2); // A and B, not C (booked)
    const cId = members.find((m) => m.email === "c@example.com")!.id;
    expect(got.has(cId)).toBe(false);
    // Idempotent: marked sent, a second run does nothing new.
    const [after] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(after!.sentAt).toBeTruthy();
    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop")).toHaveLength(2);
  });

  it("🛑 a re-run of a reminder that never finished passes over everyone it reached", async () => {
    // A deploy restarting mid-send, or pg-boss retrying after a fault: the job
    // runs again before `sentAt` was stamped. Each recipient's comms row is a
    // claim, so the second run sends nobody a second copy.
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev, aud } = await seed({ startsAt });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));

    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop")).toHaveLength(3);
    // The first run died before it could mark itself sent.
    await db.update(schema.eventReminders).set({ sentAt: null, recipientCount: 0 }).where(eq(schema.eventReminders.id, id));

    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop"), "nobody claimed twice").toHaveLength(3);
    expect(sent, "nobody sent twice").toHaveLength(3);
  });

  it("🛑 with email off nothing reaches a timeline, and nothing stops the send once it is on", async () => {
    // A row is an email somebody received. Kept on a skip, it claimed three
    // reminders nobody got and, as the once-only key, passed all three over
    // when the job ran again with email on.
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev, aud } = await seed({ startsAt });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));

    transport = "off";
    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop")).toHaveLength(0);
    expect(attempts, "with email off the send does not start: nothing is claimed, paced or attempted").toBe(0);
    const [off] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(off!.recipientCount, "the count is what went").toBe(0);

    // The same job again, with email on.
    await db.update(schema.eventReminders).set({ sentAt: null }).where(eq(schema.eventReminders.id, id));
    transport = "live";
    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop")).toHaveLength(3);
    expect(sent).toHaveLength(3);
  });

  it("honours the event-reminders category opt-out", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev, aud } = await seed({ startsAt });
    const aId = members.find((m) => m.email === "a@example.com")!.id;
    await prefs.setMemberEmailPref(admin, aId, "event-reminders", false); // A opts out
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));

    await svc.runEventReminder(id, row!.sendAt.getTime());
    const got = new Set((await commsFor("Reminder: Workshop")).map((c) => c.memberId));
    expect(got.has(aId)).toBe(false); // A opted out of event reminders
    expect(got.size).toBe(2); // B and C
  });

  it("does not send for an unpublished, past, or full event (marks sent, 0)", async () => {
    // Full event.
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev, aud } = await seed({ startsAt, capacity: 1 });
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: members[0]!.id }); // 1/1 → full
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    // Listing reflects the pause.
    expect((await svc.listEventReminders(admin, ev.id))[0]!.status).toBe("paused");

    await svc.runEventReminder(id, row!.sendAt.getTime());
    expect(await commsFor("Reminder: Workshop")).toHaveLength(0);
    const [after] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(after!.sentAt).toBeTruthy();
    expect(after!.recipientCount).toBe(0);
  });

  it("reschedules unsent reminders when the event start moves; the stale job no-ops", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev, aud } = await seed({ startsAt });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    const [before] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    const oldSendAt = before!.sendAt.getTime();

    const moved = new Date(startsAt.getTime() + 14 * DAY);
    await db.update(schema.events).set({ startsAt: moved }).where(eq(schema.events.id, ev.id));
    await svc.syncEventReminders(ev.id);
    const [after] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(after!.sendAt.getTime()).toBe(reminderSendAt(moved, 7).getTime());
    expect(after!.sendAt.getTime()).not.toBe(oldSendAt);

    // A job fired for the OLD time is stale now and must not send.
    await svc.runEventReminder(id, oldSendAt);
    expect(await commsFor("Reminder: Workshop")).toHaveLength(0);
    const [still] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(still!.sentAt).toBeNull();
  });

  it("the attend reminder emails everyone BOOKED — ignoring the opt-out and a full event", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev } = await seed({ startsAt, capacity: 1 }); // capacity 1: two bookings = over-full
    const [a, b] = members;
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: a!.id },
      { eventId: ev.id, memberId: b!.id },
    ]);
    // A opted OUT of the marketing "event-reminders" category — must still get the
    // transactional attend reminder (they booked).
    await prefs.setMemberEmailPref(admin, a!.id, "event-reminders", false);

    const attend = await svc.setAttendReminder(admin, ev.id, true);
    expect(attend.enabled).toBe(true);
    const [row] = await db.select().from(schema.eventReminders).where(and(eq(schema.eventReminders.eventId, ev.id), eq(schema.eventReminders.kind, "attend")));
    await svc.runEventReminder(row!.id, row!.sendAt.getTime());

    const got = new Set((await commsFor("You’re booked: Workshop")).map((c) => c.memberId));
    expect(got.has(a!.id)).toBe(true); // opted-out, but booked → still reminded
    expect(got.has(b!.id)).toBe(true);
    expect(got.size).toBe(2); // only the booked two — not C, not the admin member
  });

  it("setAttendReminder off removes the unsent attend row", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev } = await seed({ startsAt });
    await svc.setAttendReminder(admin, ev.id, true);
    expect((await svc.getEventReminderState(admin, ev.id)).attend.enabled).toBe(true);
    await svc.setAttendReminder(admin, ev.id, false);
    expect((await svc.getEventReminderState(admin, ev.id)).attend.enabled).toBe(false);
    const rows = await db.select().from(schema.eventReminders).where(and(eq(schema.eventReminders.eventId, ev.id), eq(schema.eventReminders.kind, "attend")));
    expect(rows).toHaveLength(0);
  });

  it("message attendees emails booked members + logs one event_messages row", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev } = await seed({ startsAt });
    const msgs = await import("../../src/services/event-messages.js");
    const [a, b] = members;
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: a!.id },
      { eventId: ev.id, memberId: b!.id },
    ]);
    const res = await msgs.sendEventMessage(admin, ev.id, "Tube strike tomorrow", "Please plan ahead.");
    expect(res).toMatchObject({ sent: 2, addressed: 2 });

    const got = new Set((await commsFor("Tube strike tomorrow")).map((c) => c.memberId));
    expect(got.has(a!.id)).toBe(true);
    expect(got.has(b!.id)).toBe(true);
    const logged = await db.select().from(schema.eventMessages).where(eq(schema.eventMessages.eventId, ev.id));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.subject).toBe("Tube strike tomorrow");
    expect(logged[0]!.recipientCount).toBe(2);
  });

  it("a note to attendees records what went, not the size of the list", async () => {
    // With email off nothing leaves: the dialog and the log both say 0 of 2,
    // never "Sent to 2", and no member's timeline gains a row.
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { members, ev } = await seed({ startsAt });
    const msgs = await import("../../src/services/event-messages.js");
    const [a, b] = members;
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: a!.id },
      { eventId: ev.id, memberId: b!.id },
    ]);
    transport = "off";
    const res = await msgs.sendEventMessage(admin, ev.id, "Room change", "We have moved to the Garden Room.");
    expect(res).toMatchObject({ sent: 0, addressed: 2 });
    // Paced, a skip costs a token like a send: at the floor rate, one a second
    // per recipient of a staff member watching "Sending…" to be told 0.
    expect(attempts, "with email off the send does not start, so it is not paced").toBe(0);
    expect(await commsFor("Room change")).toHaveLength(0);
    const [logged] = await db.select().from(schema.eventMessages).where(eq(schema.eventMessages.eventId, ev.id));
    expect(logged!.recipientCount, "the count is what went").toBe(0);
  });

  it("a reminder to book with no saved view sends to nobody", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev } = await seed({ startsAt });
    const [row] = await db
      .insert(schema.eventReminders)
      .values({ eventId: ev.id, kind: "book", audienceViewId: null, audienceLabel: "An old audience", offsetDays: 7, sendAt: new Date(startsAt.getTime() - 7 * DAY) })
      .returning();
    await expect(svc.runEventReminder(row!.id, row!.sendAt.getTime())).rejects.toThrow(/no saved view/);
    expect(await commsFor("Reminder: Workshop")).toHaveLength(0);
  });

  it("a reminder to book whose saved view was deleted refuses, rather than sending to nobody and saying sent", async () => {
    const startsAt = new Date(Date.now() + 30 * DAY);
    const { ev, aud } = await seed({ startsAt });
    const { id } = await svc.addEventReminder(admin, ev.id, aud, 7);
    // Deleted from under it, as a row from before the delete guard could be.
    await db.delete(schema.savedViews).where(eq(schema.savedViews.id, aud.slice("view:".length)));
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    await expect(svc.runEventReminder(id, row!.sendAt.getTime())).rejects.toThrow(/has been deleted/);
    expect(await commsFor("Reminder: Workshop")).toHaveLength(0);
    const [after] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
    expect(after!.sentAt).toBeNull();
  });
});
