import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

type Sent = { to: string | string[]; replyTo?: string; subject: string };
const sent: Sent[] = [];

// Only the boundary is replaced: the route, the organiser lookup and the rate
// limit all run for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, replyTo: msg.replyTo, subject: msg.subject });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

/**
 * SEVERAL ORGANISERS ON EVERY EVENT. An enquiry from the
 * event page reaches all of them.
 */
describe.skipIf(!hasDb)("event organisers (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let events: typeof import("../../src/services/events.js");
  let reminders: typeof import("../../src/services/event-reminders.js");
  let activity: typeof import("../../src/services/member-activity.js");
  let erase: typeof import("../../src/services/member-erase.js");
  let route: typeof import("../../src/pages/api/events/[id]/enquire.js");

  const superadmin = { id: "00000000-0000-0000-0000-0000000e0f01", role: "superadmin" as const };
  const org = { id: "00000000-0000-0000-0000-0000000e0f02", role: "conference_organiser" as const };
  const A = { id: "00000000-0000-0000-0000-0000000e0fa1", email: "ada@example.org", firstName: "Ada", lastName: "Organa" };
  const B = { id: "00000000-0000-0000-0000-0000000e0fb2", email: "ben@example.org", firstName: "Ben", lastName: "Second" };
  const C = { id: "00000000-0000-0000-0000-0000000e0fc3", email: "cat@example.org", firstName: "Cat", lastName: "Third" };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    events = await import("../../src/services/events.js");
    reminders = await import("../../src/services/event-reminders.js");
    activity = await import("../../src/services/member-activity.js");
    erase = await import("../../src/services/member-erase.js");
    route = await import("../../src/pages/api/events/[id]/enquire.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values([
      { id: superadmin.id, email: "super@example.org", firstName: "Sue", lastName: "Per" },
      { id: org.id, email: "connie@example.org", firstName: "Connie", lastName: "Farrow" },
      A,
      B,
      C,
    ]);
  });

  /** A published event with the enquiry form switched on. */
  async function anEvent(title: string, category = "workshop"): Promise<string> {
    const { id } = await events.createEvent(superadmin, { title, category, startsAtLocal: "2027-06-01T10:00" } as never);
    await db
      .update(schema.events)
      .set({ published: true, contactFormEnabled: true, startsAt: new Date(Date.now() + 30 * 86_400_000) })
      .where(drizzle.eq(schema.events.id, id));
    return id;
  }

  /** The list, in order, read off the table. */
  async function stored(eventId: string): Promise<string[]> {
    const rows = await db
      .select({ id: schema.eventOrganisers.memberId })
      .from(schema.eventOrganisers)
      .where(drizzle.eq(schema.eventOrganisers.eventId, eventId))
      .orderBy(drizzle.asc(schema.eventOrganisers.position));
    return rows.map((r) => r.id);
  }

  const setOrganisers = (eventId: string, ids: string[], actor: { id: string; role: string } = superadmin) =>
    events.updateEvent(actor as never, eventId, { organisers: ids.map((memberId) => ({ memberId })) });

  /** A guest's enquiry, or with `member` a signed-in one: the form shows them their name and email and posts neither. */
  const enquire = (eventId: string, slug: string, member: { firstName: string; lastName: string; email: string } | null = null) => {
    const body = new FormData();
    const who = member ? {} : { name: "An Asker", email: "asker@example.com" };
    for (const [k, v] of Object.entries({ slug, ...who, message: "Is there a student rate?" })) body.set(k, v);
    return route.POST({
      params: { id: eventId },
      request: new Request("http://localhost/api", { method: "POST", body }),
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      clientAddress: `203.0.113.${sent.length + 10}`,
      locals: { member },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
  };

  it("adds, reorders and removes organisers", async () => {
    const id = await anEvent("Spring Workshop");

    await setOrganisers(id, [A.id, B.id]);
    expect(await stored(id)).toEqual([A.id, B.id]);
    const full = await events.getEventForAdmin(superadmin, id);
    expect(full!.organisers.map(({ id, name, email }) => ({ id, name, email }))).toEqual([
      { id: A.id, name: "Ada Organa", email: A.email },
      { id: B.id, name: "Ben Second", email: B.email },
    ]);
    // The list goes back as it was read: the editor sends the people it holds.
    await events.updateEvent(superadmin, id, { organisers: full!.organisers });
    expect(await stored(id)).toEqual([A.id, B.id]);

    await setOrganisers(id, [B.id, A.id]);
    expect(await stored(id)).toEqual([B.id, A.id]);

    // Removing the first leaves whoever is first now.
    await setOrganisers(id, [A.id]);
    expect(await stored(id)).toEqual([A.id]);

    await setOrganisers(id, []);
    expect(await stored(id)).toEqual([]);

    // A repeat and a malformed id are dropped, not stored and not refused.
    await setOrganisers(id, [A.id, A.id, "not-a-member", C.id]);
    expect(await stored(id)).toEqual([A.id, C.id]);

    // A save that does not mention organisers leaves them alone.
    await events.updateEvent(superadmin, id, { title: "Spring Workshop, retitled" });
    expect(await stored(id)).toEqual([A.id, C.id]);
  });

  it("sends an enquiry to every organiser, on one message, and says 'organisers'", async () => {
    const id = await anEvent("Spring Workshop");
    const slug = (await events.getEventForAdmin(superadmin, id))!.slug;
    await setOrganisers(id, [A.id, B.id]);

    const page = await events.getEventBySlug(slug);
    expect(page).toMatchObject({ contactFormEnabled: true, organiserCount: 2 });

    const res = await enquire(id, slug);
    expect(res.headers.get("location")).toContain("enquiry=sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([A.email, B.email]);
    expect(sent[0]!.replyTo, "the organisers reply to the asker, not to Harbour").toBe("asker@example.com");

    // Signed in, the asker's name and email come from the session.
    const signedIn = await enquire(id, slug, C);
    expect(signedIn.headers.get("location")).toContain("enquiry=sent");
    expect(sent.at(-1)!.replyTo).toBe(C.email);
    expect(sent.at(-1)!.subject).toBe("Event enquiry from Cat Third");
  });

  it("draws no form with nobody to reach, and keeps it when the first of two is erased", async () => {
    const id = await anEvent("Spring Workshop");
    const slug = (await events.getEventForAdmin(superadmin, id))!.slug;

    expect(await events.getEventBySlug(slug)).toMatchObject({ contactFormEnabled: false, organiserCount: 0 });
    expect((await enquire(id, slug)).headers.get("location")).toContain("enquiry=error");
    expect(sent).toHaveLength(0);

    await setOrganisers(id, [A.id, B.id]);
    expect(await erase.eraseMember(superadmin, A.id, "Ada Organa")).toEqual({ ok: true });

    // The second organiser is still there, and still reached.
    expect(await stored(id)).toEqual([B.id]);
    expect(await events.getEventBySlug(slug)).toMatchObject({ contactFormEnabled: true, organiserCount: 1 });
    await enquire(id, slug);
    expect(sent.at(-1)!.to).toEqual([B.email]);
  });

  it("lets a Conference organiser run a conference with two organisers, neither of them", async () => {
    // The role's right is the CATEGORY (lib/capabilities.ts `roleCanEvent`),
    // never being one of the event's organisers — so a second organiser changes
    // nothing about who may edit, and being listed grants nothing.
    const conf = await anEvent("Annual Conference 2027", "conference");
    const workshop = await anEvent("Spring Workshop", "workshop");
    await setOrganisers(conf, [A.id, B.id]);
    await setOrganisers(workshop, [org.id, A.id]);

    await setOrganisers(conf, [B.id, A.id, C.id], org);
    expect(await stored(conf)).toEqual([B.id, A.id, C.id]);
    expect((await events.getEventForAdmin(org as never, conf))!.organisers.map((o) => o.id)).toEqual([B.id, A.id, C.id]);

    await expect(setOrganisers(workshop, [org.id], org)).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored(workshop), "the refused save wrote nothing").toEqual([org.id, A.id]);
  });

  it("gives every host a 'host' line on their record, and leaves them out of the attend reminder (the day-before email is theirs)", async () => {
    const id = await anEvent("Spring Workshop");
    await setOrganisers(id, [A.id, B.id]);

    expect(await reminders.eventAttendeeRecipients(id)).toEqual([]);

    for (const who of [A, B]) {
      const rows = await activity.memberEventActivity(who.id);
      expect(rows.filter((r) => r.eventId === id).map((r) => r.kind)).toEqual(["host"]);
    }
    expect((await activity.memberEventActivity(C.id)).filter((r) => r.eventId === id)).toEqual([]);
  });
});
