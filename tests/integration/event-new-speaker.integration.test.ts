import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// "Add <name> as a new speaker" (services/event-new-speaker.ts): a person made
// at once by whoever may change events, from a name and an email only; an
// address somebody has is offered instead.
describe.skipIf(!hasDb)("a new speaker from the event editor (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let speakers: typeof import("../../src/services/event-new-speaker.js");
  let events: typeof import("../../src/services/events.js");

  const adminId = "00000000-0000-0000-0000-0000000000a7";
  const admin = { id: adminId, role: "superadmin" as const };
  const organiser = { id: adminId, role: "events_admin" as const };
  const conference = { id: adminId, role: "conference_organiser" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    speakers = await import("../../src/services/event-new-speaker.js");
    events = await import("../../src/services/events.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: adminId, email: "office@example.com", firstName: "Of", lastName: "Fice" });
  });

  const byEmail = (email: string) => db.select().from(schema.members).where(eq(schema.members.email, email));

  it("makes a contact at once, found by the picker, with no membership or consent", async () => {
    const r = await speakers.addNewSpeaker(admin, { name: "Dr Ada Nkemelu", email: " Ada@Example.org " });

    const [made] = await byEmail("ada@example.org");
    expect(r).toEqual({ made: true, person: { id: made!.id, name: "Dr Ada Nkemelu", email: "ada@example.org", member: false } });
    expect(made).toMatchObject({ filingState: "contact", marketingOptIn: false, directoryOptIn: false });
    expect(await db.select().from(schema.memberships)).toEqual([]);
  });

  it("offers the person who has the address, with only the picker's facts, and makes nobody", async () => {
    const id = (await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Ruth", lastName: "Adebayo", phone: "07700 900000" }).returning({ id: schema.members.id }))[0]!.id;
    for (const actor of [admin, organiser]) {
      expect(await speakers.addNewSpeaker(actor, { name: "R. Adebayo", email: "RUTH@example.org" })).toEqual({ made: false, person: { id, name: "Ruth Adebayo", email: "ruth@example.org", member: false } });
    }
    expect(await byEmail("ruth@example.org")).toHaveLength(1);
  });

  it.each([
    ["an Events admin", organiser],
    ["a Conference organiser", conference],
  ])("makes the person at once for %s, recorded as made by them", async (_who, actor) => {
    const r = await speakers.addNewSpeaker(actor, { name: "Ada Nkemelu", email: "ada@example.org" });

    const [made] = await byEmail("ada@example.org");
    expect(r).toEqual({ made: true, person: { id: made!.id, name: "Ada Nkemelu", email: "ada@example.org", member: false } });
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.created"));
    expect(row).toMatchObject({ actorId: adminId, subjectId: made!.id });
  });

  it("records the event the person was made for, one the actor may edit", async () => {
    const eventId = (await events.createEvent(admin, { title: "Autumn Seminar", category: "workshop", startsAtLocal: "2027-11-07T09:30" })).id;
    await expect(speakers.addNewSpeaker(conference, { name: "Bo", email: "bo@example.org", eventId })).rejects.toMatchObject({ code: "forbidden" });
    expect(await byEmail("bo@example.org")).toEqual([]);

    await speakers.addNewSpeaker(organiser, { name: "Ada Nkemelu", email: "ada@example.org", eventId });
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.created"));
    expect(row!.detail).toMatchObject({ eventId });
  });

  it("🛑 takes a name and an email only, and gives no way to add people otherwise", async () => {
    const extra = { name: "Ada Nkemelu", email: "ada@example.org", phone: "07700 900000", town: "Leeds", tierSlug: "uk-member", roles: ["superadmin"], marketingOptIn: true };
    await speakers.addNewSpeaker(organiser, extra);

    const [made] = await byEmail("ada@example.org");
    expect(made).toMatchObject({ phone: null, town: null, filingState: "contact", marketingOptIn: false });
    expect(await db.select().from(schema.memberships)).toEqual([]);
    expect(await db.select().from(schema.memberRoles).where(eq(schema.memberRoles.memberId, made!.id))).toEqual([]);
    const { createMember } = await import("../../src/services/members.js");
    await expect(createMember(organiser, { name: "Bo", email: "bo@example.org" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses a role that may not change events, and nobody signed in", async () => {
    for (const actor of [{ id: adminId, role: "treasurer" as const }, { id: adminId, role: "registration_admin" as const }, { id: adminId, role: "member" as const }, null]) {
      await expect(speakers.addNewSpeaker(actor, { name: "Ada Nkemelu", email: "ada@example.org" })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await byEmail("ada@example.org")).toEqual([]);
  });

  it("makes nobody from an erased address, which stays a guest row", async () => {
    const { emailFingerprint } = await import("../../src/services/member-erase.js");
    await db.insert(schema.erasedPeople).values({ emailSha256: emailFingerprint("gone@example.org") });

    expect(await speakers.addNewSpeaker(organiser, { name: "Gone Person", email: "gone@example.org" })).toEqual({ person: null });
    expect(await byEmail("gone@example.org")).toEqual([]);
  });

  it("refuses an address longer than 254 characters", async () => {
    const email = `${"a".repeat(250)}@example.org`;
    await expect(speakers.addNewSpeaker(organiser, { name: "Ada Nkemelu", email })).rejects.toMatchObject({ code: "invalid" });
    expect(await byEmail(email)).toEqual([]);
  });

  it("counts every try, found or not, and over the limit answers a held address as an unknown one", async () => {
    const { LOOKUP_PER_HOUR } = await import("../../src/services/people-lookup.js");
    await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Ruth", lastName: "Adebayo" });
    const count = async () => (await db.select().from(schema.rateLimits).where(eq(schema.rateLimits.key, `lookup:${adminId}`)))[0]?.count;

    await speakers.addNewSpeaker(organiser, { name: "Nobody", email: "nobody@example.org" });
    expect(await count()).toBe(1);
    await speakers.addNewSpeaker(organiser, { name: "Ruth", email: "ruth@example.org" });
    expect(await count()).toBe(2);

    await db.update(schema.rateLimits).set({ count: LOOKUP_PER_HOUR }).where(eq(schema.rateLimits.key, `lookup:${adminId}`));
    const answer = (email: string) => speakers.addNewSpeaker(organiser, { name: "Ruth", email }).then(() => "answered", (e: { code: string; message: string }) => `${e.code}: ${e.message}`);
    const held = await answer("ruth@example.org");
    expect(held).toMatch(/^rate_limited:/);
    expect(await answer("nobody@example.org")).toBe(held);
  });

  it("offers the person when the same address is added twice at once", async () => {
    const add = () => speakers.addNewSpeaker(admin, { name: "Ada Nkemelu", email: "ada@example.org" });
    const both = await Promise.all([add(), add()]);

    expect(both.map((r) => "made" in r && r.made).sort()).toEqual([false, true]);
    expect(new Set(both.map((r) => r.person!.id)).size).toBe(1);
    expect(await byEmail("ada@example.org")).toHaveLength(1);
  });

  it("leaves an old free-text guest on a past event as it is when a new speaker is added beside it", async () => {
    const eventId = (await events.createEvent(admin, { title: "Autumn Seminar", startsAtLocal: "2027-11-07T09:30" })).id;
    const old = { name: "Ruth Akintola", bio: "Spoke once.", imageId: null };
    await db.update(schema.events).set({ startsAt: new Date(Date.now() - 30 * 86_400_000), endsAt: null, speakers: [old] }).where(eq(schema.events.id, eventId));
    const r = await speakers.addNewSpeaker(admin, { name: "Ada Nkemelu", email: "ada@example.org" });
    const personId = r.person!.id;

    const saved = await events.updateEvent(admin, eventId, { speakers: [old], people: [{ memberId: personId, role: "speaker" }] });

    expect(saved!.speakers).toEqual([old]);
    expect(saved!.people.map((p) => p.memberId)).toEqual([personId]);
  });
});
