import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

// Spread the real module and replace only the boundary, so everything above it
// (the recipient set, bulkSend, the comms rows) runs for real. Email is LIVE
// here: a guest speaker has no member record, so with SES dormant there would be
// nothing to see of them at all.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});
// Without an account rate the bulk sender paces itself at one a second, which
// is 20 seconds of this file doing nothing. The pacing is bulk-send's own test.
vi.mock("../../src/services/ses.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/ses.js")>();
  return { ...actual, isSesConfigured: () => true, sesSendRate: async () => 1000 };
});

/**
 * THE NOTE TO SPEAKERS AND HOSTS: who it reaches,
 * that each address hears once, and that it lands in the same log as the
 * attendee note. Who may send it is staff-actions.integration.test.ts.
 */
describe.skipIf(!hasDb)("the note to speakers and hosts (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/event-messages.js");
  let route: typeof import("../../src/pages/api/events/[id]/messages/speakers.js");
  let drizzle: typeof import("drizzle-orm");
  let caps: typeof import("../../src/lib/capabilities.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d7", role: "events_admin" as const };
  let ids: Record<"dana" | "sam" | "ruth" | "pat", string>;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/event-messages.js");
    route = await import("../../src/pages/api/events/[id]/messages/speakers.js");
    drizzle = await import("drizzle-orm");
    caps = await import("../../src/lib/capabilities.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: "events@example.org", firstName: "Eve", lastName: "Events" });
    const add = async (email: string, first: string, last: string) =>
      (await db.insert(schema.members).values({ email, firstName: first, lastName: last }).returning({ id: schema.members.id }))[0]!.id;
    ids = {
      dana: await add("dana@example.org", "Dana", "Whitfield"),
      sam: await add("sam@example.org", "Sam", "Host"),
      // On no programme: a guest speaker below uses her address.
      ruth: await add("ruth@example.org", "Ruth", "Adeyemi"),
      pat: await add("pat@example.org", "Pat", "Plain"),
    };
  });

  const ctx = (params: Record<string, string>, actor: unknown, body?: unknown) =>
    ({
      params,
      locals: { actor },
      request: new Request("http://localhost/api", body ? { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } } : undefined),
    }) as never;

  type Guest = { name: string; bio: string; imageId: null; email?: string };
  /** Three guests. One repeats Dana's address in capitals (so she is one row,
   *  billed as the guest), one uses Ruth's (a member who is not otherwise on
   *  the programme), one has an address of her own (a contact is made). */
  const GUESTS: Guest[] = [
    { name: "Ada Nkemelu", bio: "", imageId: null, email: "ada@example.org" },
    { name: "Dana W.", bio: "", imageId: null, email: " DANA@example.org " },
    { name: "R. Adeyemi", bio: "", imageId: null, email: "Ruth@Example.org" },
  ];
  /** A guest saved before emails were required: written straight to the row,
   *  because no save through the service can produce her any more. */
  const OLD_GUEST: Guest = { name: "Old Guest", bio: "", imageId: null };
  const DAY = 86_400_000;

  /** The 2027 conference, sixty days out unless `startsAt` says otherwise:
   *  Dana speaks, Sam hosts, and the guests. */
  async function arrange(opts: { people?: boolean; guests?: Guest[]; startsAt?: Date; published?: boolean } = {}) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Society Annual Conference 2027",
        slug: `conf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        startsAt: opts.startsAt ?? new Date(Date.now() + 60 * DAY),
        published: opts.published ?? true,
      })
      .returning({ id: schema.events.id });
    if (opts.people ?? true) {
      await db.insert(schema.eventPeople).values([
        { eventId: ev!.id, memberId: ids.dana, role: "speaker", position: 0 },
        { eventId: ev!.id, memberId: ids.sam, role: "host", position: 1 },
      ]);
    }
    await saveGuests(ev!.id, opts.guests ?? GUESTS);
    return ev!.id;
  }

  /** The guests as an event's save stores them, past the email rule the save
   *  applies first, so the guest with none can be written too. */
  async function saveGuests(eventId: string, guests: Guest[]) {
    const { saveGuestSpeakers } = await import("../../src/services/events.js");
    await db.transaction(async (tx) => {
      const speakers = await saveGuestSpeakers(tx, admin, eventId, guests);
      await tx.update(schema.events).set({ speakers }).where(drizzle.eq(schema.events.id, eventId));
    });
  }

  it("lists everyone on the programme once each, the members picked from People first", async () => {
    const eventId = await arrange();
    const { recipients, missingEmail } = await svc.listSpeakerNoteRecipients(admin, eventId);
    const [ada] = await db.select({ id: schema.members.id }).from(schema.members).where(drizzle.eq(schema.members.email, "ada@example.org"));
    expect(recipients.map((p) => [p.name, p.role, p.email, p.memberId])).toEqual([
      ["Sam Host", "host", "sam@example.org", ids.sam],
      // Each guest by the name the event bills them under, at their record's
      // address, so the note is on their record. Dana's guest entry is Dana.
      ["Ada Nkemelu", "speaker", "ada@example.org", ada!.id],
      ["Dana W.", "speaker", "dana@example.org", ids.dana],
      ["R. Adeyemi", "speaker", "ruth@example.org", ids.ruth],
    ]);
    expect(missingEmail).toEqual([]);
  });

  it("leaves out an erased member", async () => {
    const eventId = await arrange();
    await db.update(schema.members).set({ deletedAt: new Date() }).where(drizzle.eq(schema.members.id, ids.sam));
    const { recipients } = await svc.listSpeakerNoteRecipients(admin, eventId);
    expect(recipients.map((p) => p.name)).not.toContain("Sam Host");
  });

  // Every guest speaker on an upcoming event has an email.
  it("refuses the send on an upcoming event while a guest speaker has no email, and names her", async () => {
    const eventId = await arrange({ guests: [...GUESTS, OLD_GUEST] });
    const { recipients, missingEmail } = await svc.listSpeakerNoteRecipients(admin, eventId);
    expect(missingEmail).toEqual(["Old Guest"]);
    // She is not a recipient; the four who are, are still listed.
    expect(recipients.map((p) => p.name)).toEqual(["Sam Host", "Ada Nkemelu", "Dana W.", "R. Adeyemi"]);

    await expect(svc.sendSpeakerNote(admin, eventId, "Programme timings", "Please arrive by 9:30.")).rejects.toMatchObject({
      code: "invalid",
      message: "Add an email address for Old Guest.",
    });
    const viaRoute = (await route.POST(ctx({ id: eventId }, admin, { subject: "Programme timings", body: "Please arrive by 9:30." }))) as Response;
    expect(viaRoute.status).toBe(400);
    const listed = (await (await route.GET(ctx({ id: eventId }, admin))).json()) as { missingEmail: string[] };
    expect(listed.missingEmail).toEqual(["Old Guest"]);
    expect(sent).toEqual([]);
    expect(await svc.listEventMessages(admin, eventId)).toEqual([]);

    // Given her address, the note goes, to her as well.
    await saveGuests(eventId, [...GUESTS, { ...OLD_GUEST, email: "old.guest@example.org" }]);
    expect((await svc.sendSpeakerNote(admin, eventId, "Programme timings", "Please arrive by 9:30.")).sent).toBe(5);
  });

  it("sends one email per address, logs the note as a speakers note, and records it on each member reached", async () => {
    const eventId = await arrange();
    const res = await svc.sendSpeakerNote(admin, eventId, "  Programme timings  ", "Please arrive by 9:30.");
    expect(res).toMatchObject({ sent: 4, addressed: 4 });

    expect(sent.map((s) => s.to).sort()).toEqual(["ada@example.org", "dana@example.org", "ruth@example.org", "sam@example.org"]);
    expect(new Set(sent.map((s) => s.subject))).toEqual(new Set(["Programme timings"]));
    expect(sent[0]!.text).toContain("Please arrive by 9:30.");
    expect(sent[0]!.text).toContain("Society Annual Conference 2027");

    // The same log as the attendee note, told apart by its audience.
    const log = await svc.listEventMessages(admin, eventId);
    expect(log).toEqual([expect.objectContaining({ id: res.id, subject: "Programme timings", recipientCount: 4, audience: "speakers" })]);

    // A comms row per person reached, the guest Ada's contact record included.
    const [ada] = await db.select({ id: schema.members.id }).from(schema.members).where(drizzle.eq(schema.members.email, "ada@example.org"));
    const comms = await db
      .select({ memberId: schema.memberCommunications.memberId, kind: schema.memberCommunications.kind })
      .from(schema.memberCommunications)
      .where(drizzle.eq(schema.memberCommunications.subject, "Programme timings"));
    expect(comms.map((c) => c.memberId).sort()).toEqual([ids.dana, ids.sam, ids.ruth, ada!.id].sort());
    expect(new Set(comms.map((c) => c.kind))).toEqual(new Set(["event-speaker-note"]));
  });

  it("lets exactly the staff roles with Events write reach the speaker list", async () => {
    const eventId = await arrange();
    for (const role of caps.STAFF_ROLES) {
      const allowed = caps.roleCan(role, "events", "write");
      const res = (await route.GET(ctx({ id: eventId }, { id: admin.id, role }))) as Response;
      expect(res.status, role).toBe(allowed ? 200 : 403);
    }
  });
});
