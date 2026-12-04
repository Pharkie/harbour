import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// GUEST SPEAKERS ARE PEOPLE: People records people of every kind. A guest
// speaker with an email is matched to the person with that address, or made a
// contact, on every save of the event, and is a row on the event's people list;
// People's Spoke at counts them and their record lists the event. A guest
// without an email stays free text.
describe.skipIf(!hasDb)("guest speakers as people (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let members: typeof import("../../src/services/members.js");
  let activity: typeof import("../../src/services/member-activity.js");
  let merge: typeof import("../../src/services/member-merge.js");
  let facets: typeof import("../../src/services/people-facets.js");
  let erase: typeof import("../../src/services/member-erase.js");

  const adminId = "00000000-0000-0000-0000-0000000000a7";
  const admin = { id: adminId, role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    members = await import("../../src/services/members.js");
    activity = await import("../../src/services/member-activity.js");
    merge = await import("../../src/services/member-merge.js");
    facets = await import("../../src/services/people-facets.js");
    erase = await import("../../src/services/member-erase.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: adminId, email: "office@example.com", firstName: "Of", lastName: "Fice" });
  });

  const anEvent = async (title = "Annual Conference") => (await events.createEvent(admin, { title, startsAtLocal: "2027-11-07T09:30" })).id;
  const pastEvent = async (title = "Autumn Seminar") => {
    const id = await anEvent(title);
    await db.update(schema.events).set({ startsAt: new Date(Date.now() - 30 * 86_400_000), endsAt: null }).where(eq(schema.events.id, id));
    return id;
  };
  const person = async (email: string, extra: Partial<typeof schema.members.$inferInsert> = {}) =>
    (await db.insert(schema.members).values({ email, firstName: "Ruth", lastName: "Adebayo", ...extra }).returning({ id: schema.members.id }))[0]!.id;
  const byEmail = async (email: string) => db.select().from(schema.members).where(eq(schema.members.email, email));
  const guest = (name: string, email?: string, personId?: string) => ({ name, bio: "", imageId: null, ...(email ? { email } : {}), ...(personId ? { personId } : {}) });
  const storedSpeakers = async (id: string) => (await db.select({ speakers: schema.events.speakers }).from(schema.events).where(eq(schema.events.id, id)))[0]!.speakers;

  // A hold card says who made a record from its "Person added" row
  // (`madeBy`): a guest speaker staff save is staff-made, not "from the site".
  it("files the person a guest speaker makes as added by whoever saved the event, and nobody it only matched", async () => {
    const { madeBy, madeLine } = await import("../../src/services/agent-events-changes.js");
    const member = await person("ruth@example.org");
    const id = await anEvent();
    await events.updateEvent(admin, id, { speakers: [guest("Dr Ruth Adebayo", "ruth@example.org"), guest("Tomás Iriarte", "tomas@example.org")] });
    const [made] = await byEmail("tomas@example.org");

    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.created"));
    expect(rows.map((r) => [r.subjectId, r.actorId, r.subjectLabel])).toEqual([[made!.id, adminId, "Tomás Iriarte"]]);
    const by = await madeBy([made!.id, member]);
    expect(by.get(made!.id)!.by).toBeTruthy();
    expect(madeLine(by.get(made!.id))).not.toContain("not by staff");
    expect(madeLine(by.get(member))).toContain("from the site or an import, not by staff");

    // Saved again, the person is matched, not made: no second row.
    await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org")] });
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.created"))).toHaveLength(1);
  });

  it("matches a guest to the person with their address, makes a contact for an address nobody has, and never shows the link publicly", async () => {
    const member = await person("ruth@example.org");
    const id = await anEvent();

    const saved = await events.updateEvent(admin, id, { speakers: [guest("Dr Ruth Adebayo", " Ruth@Example.org "), guest("Tomás Iriarte", "tomas@example.org")] });

    expect(saved!.speakers[0]!.personId).toBe(member);
    const [made] = await byEmail("tomas@example.org");
    expect(made).toMatchObject({ firstName: "Tomás", lastName: "Iriarte", filingState: "contact", marketingOptIn: false, deletedAt: null });
    expect(saved!.speakers[1]!.personId).toBe(made!.id);
    // Each is their row on the people list; the event's own list holds neither.
    expect(await storedSpeakers(id)).toEqual([]);

    // The same address on another event is the same person, not a second one.
    const other = await anEvent("Spring Workshop");
    const again = await events.updateEvent(admin, other, { speakers: [guest("T. Iriarte", "tomas@example.org")] });
    expect(again!.speakers[0]!.personId).toBe(made!.id);
    expect(await byEmail("tomas@example.org")).toHaveLength(1);

    const [ev] = await db.select({ slug: schema.events.slug }).from(schema.events).where(eq(schema.events.id, id));
    const pub = JSON.stringify(await events.getEventBySlug(ev!.slug));
    expect(pub).not.toContain(made!.id);
    expect(pub).not.toContain(member);
  });

  it("names a new contact as billed, and never files a title as the first name", async () => {
    const id = await anEvent();
    await events.updateEvent(admin, id, { speakers: [guest("Dr  Ada Nkemelu", "ada@example.org"), guest("Prof. Tomás de la Cruz", "tomas@example.org"), guest("Madonna", "madonna@example.org")] });

    const pick = async (email: string) => {
      const [m] = await byEmail(email);
      return { fullName: m!.fullName, firstName: m!.firstName, lastName: m!.lastName };
    };
    // What the Society calls her keeps the title; "Dear Ada," and AN.
    expect(await pick("ada@example.org")).toEqual({ fullName: "Dr Ada Nkemelu", firstName: "Ada", lastName: "Nkemelu" });
    expect(await pick("tomas@example.org")).toEqual({ fullName: "Prof. Tomás de la Cruz", firstName: "Tomás", lastName: "de la Cruz" });
    expect(await pick("madonna@example.org")).toEqual({ fullName: "Madonna", firstName: "Madonna", lastName: "" });
  });

  it("🛑 a guest with no email gets no person and is never matched by name", async () => {
    await person("ruth@example.org");
    const id = await pastEvent();
    await db.update(schema.events).set({ speakers: [guest("Ruth Adebayo")] }).where(eq(schema.events.id, id));
    const before = await db.select({ id: schema.members.id }).from(schema.members);

    const saved = await events.updateEvent(admin, id, { title: "Autumn Seminar 2026", speakers: [guest("Ruth Adebayo")] });

    expect(saved!.speakers).toEqual([guest("Ruth Adebayo")]);
    expect(await db.select({ id: schema.members.id }).from(schema.members)).toHaveLength(before.length);
  });

  it("keeps a guest's person when their record's address changes, and follows the entry when its address changes", async () => {
    const id = await anEvent();
    const first = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org")] });
    const tomas = first!.speakers[0]!.personId!;

    // The office corrects the address on his record; the editor shows the new
    // one, and saving it keeps him.
    await db.update(schema.members).set({ email: "t.iriarte@example.org" }).where(eq(schema.members.id, tomas));
    const shown = (await events.getEventForAdmin(admin, id))!.speakers;
    expect(shown.map((s) => s.email)).toEqual(["t.iriarte@example.org"]);
    const resaved = await events.updateEvent(admin, id, { speakers: shown });
    expect(resaved!.speakers[0]!.personId).toBe(tomas);

    // The entry given somebody else's address is somebody else.
    const ruth = await person("ruth@example.org");
    const changed = await events.updateEvent(admin, id, { speakers: [{ ...resaved!.speakers[0]!, name: "Ruth Adebayo", email: "ruth@example.org" }] });
    expect(changed!.speakers[0]!.personId).toBe(ruth);
  });

  it("🛑 takes no link from the request: the person is the address's", async () => {
    const stranger = await person("stranger@example.org");
    const id = await anEvent();
    const saved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org", stranger)] });
    const [tomas] = await byEmail("tomas@example.org");
    expect(saved!.speakers[0]!.personId).toBe(tomas!.id);
  });

  it("🛑 never makes again somebody who was erased, and takes them off the event as an erased member is", async () => {
    const id = await anEvent();
    const saved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org")] });
    const tomas = saved!.speakers[0]!.personId!;

    // What an erasure does to the record: a hard delete and a tombstone of the
    // address (services/member-erase.ts). Their row goes with the record.
    await db.delete(schema.members).where(eq(schema.members.id, tomas));
    await db.insert(schema.erasedPeople).values({ emailSha256: createHash("sha256").update("tomas@example.org").digest("hex") });

    expect((await events.getEventForAdmin(admin, id))!.speakers).toEqual([]);
    // Typed in again, the address makes nobody.
    const resaved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org")] });
    expect(resaved!.speakers[0]!.personId).toBeUndefined();
    expect(await byEmail("tomas@example.org")).toHaveLength(0);
  });

  it("🛑 an erasure leaves nothing of a guest speaker on the event", async () => {
    const id = await anEvent();
    const saved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org"), guest("Ruth Adebayo", "ruth@example.org")] });
    const tomas = saved!.speakers[0]!.personId!;

    expect(await erase.eraseMember(admin, tomas, "Tomás Iriarte")).toEqual({ ok: true });

    // Neither his address nor his id is anywhere on the event; Ruth is untouched.
    expect(JSON.stringify(await storedSpeakers(id))).not.toMatch(/tomas@example\.org|Tomás/);
    expect(JSON.stringify(await storedSpeakers(id))).not.toContain(tomas);
    expect(await db.select().from(schema.eventPeople).where(eq(schema.eventPeople.memberId, tomas))).toEqual([]);
    expect((await events.getEventForAdmin(admin, id))!.speakers.map((s) => s.name)).toEqual(["Ruth Adebayo"]);
  });

  it("Spoke at and the person's own record count a guest speaker", async () => {
    const id = await anEvent();
    const saved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org")] });
    const tomas = saved!.speakers[0]!.personId!;

    const row = (await members.queryPeople()).find((p) => p.id === tomas);
    expect(row?.spokeAt).toEqual([id]);
    expect((await facets.listSpokeAtEvents(admin)).map((e) => e.id)).toEqual([id]);

    const done = await activity.memberEventActivity(tomas);
    expect(done.map((a) => [a.eventId, a.kind])).toEqual([[id, "speaker"]]);
  });

  it("a merge moves the guest speaker's link to the record that stays", async () => {
    const id = await anEvent();
    const saved = await events.updateEvent(admin, id, { speakers: [guest("Tomás Iriarte", "tomas@example.org"), guest("Ruth Adebayo", "ruth@example.org")] });
    const [tomas, ruth] = saved!.speakers.map((s) => s.personId!);
    const survivor = await person("t.iriarte@example.org", { firstName: "Tomás", lastName: "Iriarte" });

    await merge.mergeMembers(admin, survivor, tomas!);

    expect(await storedSpeakers(id)).toEqual([]);
    expect((await events.getEventForAdmin(admin, id))!.speakers.map((s) => [s.name, s.personId])).toEqual([
      ["Tomás Iriarte", survivor],
      ["Ruth Adebayo", ruth],
    ]);
  });

  it("Add to speakers makes an accepted guest proposal's speaker a person too", async () => {
    const id = await anEvent();
    const [form] = await db.insert(schema.forms).values({ title: "Proposals", section: "events" }).returning({ id: schema.forms.id });
    const [sub] = await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning({ id: schema.formSubmissions.id });
    const [proposal] = await db
      .insert(schema.eventProposals)
      .values({ eventId: id, submissionId: sub!.id, guestName: "Ruth Adebayo", guestEmail: "ruth@example.org", title: "A talk", summary: "About being", sessionKind: "talk", decision: "accepted" })
      .returning({ id: schema.eventProposals.id });
    const proposals = await import("../../src/services/event-proposals.js");

    await proposals.addProposalToSpeakers(admin, id, proposal!.id);

    const [ruth] = await byEmail("ruth@example.org");
    expect(await storedSpeakers(id)).toEqual([]);
    expect((await events.getEventForAdmin(admin, id))!.speakers).toEqual([{ name: "Ruth Adebayo", bio: "", imageId: null, email: "ruth@example.org", personId: ruth!.id }]);
  });
});
