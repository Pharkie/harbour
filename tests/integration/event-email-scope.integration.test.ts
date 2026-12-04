import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Email is live at the boundary only, so a reminder that fires leaves the comms
// row a sent message leaves.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, isEmailConfigured: () => true, sendEmail: async () => ({ ok: true, id: "ses_1" }) };
});

/**
 * WHO AN EVENT'S STAFF MAY EMAIL (docs/staff-permissions.md, decision 10).
 *
 * The Events admin and the Conference organiser email their event's own people
 * and nobody wider. A reminder to book goes to a saved view, so it
 * takes the Emails section as well as the event: refused to both roles at the
 * service and at the API, whatever the key. A superadmin still adds one; the
 * Emails admin reaches the same saved view through a campaign, which is where a
 * wider audience goes. An event made by either Events role is born without
 * reminders to book, and one already on an event keeps its schedule.
 */
describe.skipIf(!hasDb)("event emails reach the event's own people (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let reminders: typeof import("../../src/services/event-reminders.js");
  let campaigns: typeof import("../../src/services/campaigns.js");

  const superadmin = { id: "00000000-0000-0000-0000-00000000e5a1", role: "superadmin" as const };
  const eventsAdmin = { id: "00000000-0000-0000-0000-00000000e5a2", role: "events_admin" as const };
  const organiser = { id: "00000000-0000-0000-0000-00000000e5a3", role: "conference_organiser" as const };
  const emailsAdmin = { id: "00000000-0000-0000-0000-00000000e5a4", role: "emails_admin" as const };

  const DAY = 86_400_000;
  let viewId: string;
  let workshopId: string;
  let conferenceId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    reminders = await import("../../src/services/event-reminders.js");
    campaigns = await import("../../src/services/campaigns.js");
  });
  afterAll(async () => resetDb());

  /** A published event a month out, of `category`, made by the superadmin. */
  async function publishedEvent(title: string, category: string): Promise<string> {
    const [ev] = await db
      .insert(schema.events)
      .values({ title, slug: title.toLowerCase().replace(/\W+/g, "-"), category, startsAt: new Date(Date.now() + 30 * DAY), published: true })
      .returning({ id: schema.events.id });
    return ev!.id;
  }

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: superadmin.id, email: "super@example.org", firstName: "Sue", lastName: "Per" },
      { id: eventsAdmin.id, email: "events@example.org", firstName: "Eve", lastName: "Events" },
      { id: organiser.id, email: "connie@example.org", firstName: "Connie", lastName: "Farrow" },
      { id: emailsAdmin.id, email: "emails@example.org", firstName: "Em", lastName: "Ails" },
    ]);
    // One active member who takes event emails: somebody the event has never met.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [m] = await db.insert(schema.members).values({ email: "reader@example.org", firstName: "Rea", lastName: "Der", accreditation: "UKCP", marketingOptIn: true }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", renewalType: "auto" });
    // resetDb truncates saved_views: the system view production holds, arranged.
    const [view] = await db
      .insert(schema.savedViews)
      .values({ name: "Active members", scope: "system", filter: { categories: ["member"], status: "Active" }, position: 1 })
      .returning({ id: schema.savedViews.id });
    viewId = view!.id;
    workshopId = await publishedEvent("Spring Workshop", "workshop");
    conferenceId = await publishedEvent("Annual Conference", "conference");
  });

  const bookRows = async (eventId: string) =>
    db
      .select()
      .from(schema.eventReminders)
      .where(and(eq(schema.eventReminders.eventId, eventId), eq(schema.eventReminders.kind, "book")));

  // ── Through HTTP, the way the admin asks ─────────────────────────────────

  type Handler = (ctx: unknown) => Promise<Response>;
  async function call(mod: Promise<unknown>, method: "GET" | "POST", actor: unknown, opts: { params?: Record<string, string>; body?: unknown; search?: string } = {}): Promise<Response> {
    const handler = ((await mod) as Record<string, Handler>)[method]!;
    const url = new URL(`http://localhost/api${opts.search ?? ""}`);
    const request = new Request(url, { method, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body), headers: { "content-type": "application/json" } } : {}) });
    return handler({ params: opts.params ?? {}, locals: { actor }, request, url });
  }
  const audiencesRoute = () => import("../../src/pages/api/events/reminder-audiences.ts");
  const remindersRoute = () => import("../../src/pages/api/events/[id]/reminders.ts");

  const refused = async (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "forbidden" });

  // One case per Events role, each on an event it writes: the Events admin on a
  // workshop, the organiser on its conference. Both are refused the view, at
  // the service and at the API, and nothing is written.
  const EVENT_ROLES = [
    ["Events admin", eventsAdmin, () => workshopId],
    ["Conference organiser", organiser, () => conferenceId],
  ] as const;

  for (const [label, actor, eventOf] of EVENT_ROLES) {
    describe(label, () => {
      it("is refused a saved view by the service", async () => {
        await refused(campaigns.listReminderAudiences(actor));
        await refused(reminders.addEventReminder(actor, eventOf(), `view:${viewId}`, 7));
        expect(await bookRows(eventOf())).toHaveLength(0);
      });

      it("is refused them at the API: 403 on the picker's list and on the add", async () => {
        expect((await call(audiencesRoute(), "GET", actor)).status).toBe(403);
        const post = await call(remindersRoute(), "POST", actor, { params: { id: eventOf() }, body: { audienceKey: `view:${viewId}`, offsetDays: 7 } });
        expect(post.status).toBe(403);
        expect(await bookRows(eventOf())).toHaveLength(0);
      });

      it("still reaches its event's own people: the attendee reminder is theirs to switch", async () => {
        expect((await reminders.setAttendReminder(actor, eventOf(), true)).enabled).toBe(true);
        expect((await call(remindersRoute(), "GET", actor, { params: { id: eventOf() } })).status).toBe(200);
      });

      it("makes an event born with the attendee reminder and no reminder to book", async () => {
        const { id } = await events.createEvent(actor, { title: `${label}'s new event`, startsAtLocal: "2027-06-01T10:00" } as never);
        const rows = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, id));
        expect(rows.map((r) => r.kind)).toEqual(["attend"]);
      });
    });
  }

  describe("Superadmin", () => {
    it("is offered the saved view, and adds a reminder to book to it through the API", async () => {
      const listed = await call(audiencesRoute(), "GET", superadmin);
      expect(listed.status).toBe(200);
      const { audiences } = (await listed.json()) as { audiences: { key: string; name: string }[] };
      expect(audiences.map((a) => a.key)).toEqual(expect.arrayContaining([`view:${viewId}`]));

      const post = await call(remindersRoute(), "POST", superadmin, { params: { id: workshopId }, body: { audienceKey: `view:${viewId}`, offsetDays: 7 } });
      expect(post.status).toBe(200);
      const rows = await bookRows(workshopId);
      expect(rows.map((r) => [r.audienceViewId, r.audienceLabel])).toEqual([[viewId, "Active members"]]);
    });

    it("makes an event born with the reminders to book, as before", async () => {
      const { id } = await events.createEvent(superadmin, { title: "Superadmin's new event", startsAtLocal: "2027-06-01T10:00" } as never);
      const rows = await bookRows(id);
      expect(rows.map((r) => r.offsetDays).sort((a, b) => b - a)).toEqual([21, 3]);
      expect(rows.every((r) => r.audienceViewId === viewId)).toBe(true);
    });
  });

  describe("Emails admin", () => {
    it("reaches the same saved view where a wider audience goes: a scheduled campaign, through the API", async () => {
      const campaignsRoute = import("../../src/pages/api/campaigns.ts");
      const listed = await call(campaignsRoute, "GET", emailsAdmin, { search: "?category=event-reminders" });
      expect(listed.status).toBe(200);
      const { audiences } = (await listed.json()) as { audiences: { key: string }[] };
      expect(audiences.map((a) => a.key)).toContain(`view:${viewId}`);

      const saved = await call(import("../../src/pages/api/campaigns.ts"), "POST", emailsAdmin, {
        body: { subject: "Spring Workshop: book now", blocks: [{ type: "text", text: "Places are going." }], audienceKey: `view:${viewId}`, category: "event-reminders" },
      });
      expect(saved.status).toBe(200);
      const { id } = (await saved.json()) as { id: string };
      const scheduled = await call(import("../../src/pages/api/campaigns/[id]/schedule.ts"), "POST", emailsAdmin, { params: { id }, body: { when: new Date(Date.now() + 2 * DAY).toISOString() } });
      expect(scheduled.status).toBe(200);
      const [camp] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id));
      expect(camp!.audienceViewId).toBe(viewId);
      expect(camp!.scheduledBy).toBe(emailsAdmin.id);
    });

    it("has no event's reminders to reach (no Events section), as before", async () => {
      expect((await call(audiencesRoute(), "GET", emailsAdmin)).status).toBe(403);
      const post = await call(remindersRoute(), "POST", emailsAdmin, { params: { id: workshopId }, body: { audienceKey: `view:${viewId}`, offsetDays: 7 } });
      expect(post.status).toBe(403);
    });
  });

  // ── A reminder to book already on an event ───────────────────────────────

  describe("a reminder to book already on an Events admin's event", () => {
    async function existing(): Promise<{ id: string; sendAt: Date }> {
      const sendAt = new Date(Date.now() + 23 * DAY);
      const [row] = await db
        .insert(schema.eventReminders)
        .values({ eventId: workshopId, kind: "book", audienceViewId: viewId, audienceLabel: "Active members", offsetDays: 7, sendAt })
        .returning({ id: schema.eventReminders.id });
      return { id: row!.id, sendAt };
    }

    it("keeps its schedule and sends to the view when it fires", async () => {
      const { id, sendAt } = await existing();
      // Listed for the Events admin: what their event will send, as a count.
      expect((await reminders.listEventReminders(eventsAdmin, workshopId)).map((r) => [r.audienceLabel, r.status])).toEqual([["Active members", "scheduled"]]);
      await reminders.runEventReminder(id, sendAt.getTime());
      // Each message SES took is a comms row on its recipient's record.
      const comms = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.subject, "Reminder: Spring Workshop"));
      expect(comms).toHaveLength(1);
      const [fired] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.id, id));
      expect(fired!.sentAt).not.toBeNull();
    });

    it("may be removed by the Events admin, because stopping one reaches nobody", async () => {
      const { id } = await existing();
      expect((await reminders.removeEventReminder(eventsAdmin, id)).ok).toBe(true);
      expect(await bookRows(workshopId)).toHaveLength(0);
    });
  });
});
