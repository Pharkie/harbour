import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * MEMBERS LINKED TO AN EVENT BY ROLE: a member giving a talk is linked to
 * their profile, a non-member stays free
 * text, and the link is explicit on both sides.
 *
 * What these tests hold down is the pair of claims that make it worth being a
 * table: the event page names the person and gets their profile right, and the
 * person's own record names the event. A test of only one half would pass
 * against a design that stored the names twice.
 */
describe.skipIf(!hasDb)("event people (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let eventPeople: typeof import("../../src/services/event-people.js");
  let members: typeof import("../../src/services/members.js");

  const adminId = "00000000-0000-0000-0000-0000000000f1";
  const admin = { id: adminId, role: "superadmin" as const };

  /** A tier whose members get a Find a therapist listing, and one that does not. */
  let listingTierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    eventPeople = await import("../../src/services/event-people.js");
    members = await import("../../src/services/members.js");
  });

  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: adminId, email: "people-admin@example.com", firstName: "Pat", lastName: "Eople" });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", directoryListingIncluded: true })
      .returning({ id: schema.membershipTiers.id });
    listingTierId = tier!.id;
  });

  /**
   * A member who is listed in the directory on every count — opted in, placeable,
   * holding a live membership on a tier that includes a listing. `listed: false`
   * withholds the opt-in only, so the two differ in one thing.
   */
  async function member(email: string, first: string, last: string, listed: boolean): Promise<string> {
    const [m] = await db
      .insert(schema.members)
      .values({
        email,
        firstName: first,
        lastName: last,
        slug: `${first}-${last}`.toLowerCase(),
        postcode: "N5 1AA",
        town: "London",
        directoryOptIn: listed,
        directoryUseHomeAddress: true,
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: listingTierId, status: "active" });
    return m!.id;
  }

  const anEvent = async (title = "Annual Conference") => (await events.createEvent(admin, { title })).id;

  it("links members in the order they were picked, and keeps the role", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const tomas = await member("tomas@example.com", "Tomas", "Iriarte", true);

    await events.updateEvent(admin, id, {
      people: [
        { memberId: tomas, role: "speaker" },
        { memberId: ada, role: "speaker" },
      ],
    });

    const editor = await events.getEventForAdmin(admin, id);
    expect(editor?.people).toEqual([
      { memberId: tomas, name: "Tomas Iriarte", role: "speaker" },
      { memberId: ada, name: "Ada Nkemelu", role: "speaker" },
    ]);
  });

  it("names a member as their record does, title and all, on the page and in the editor", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    // A name saved with a title keeps it in `full_name`; the pair holds the name
    // without it (lib/member-name.ts, `splitLegacyName`).
    await db.update(schema.members).set({ fullName: "Prof Ada Nkemelu" }).where(eq(schema.members.id, ada));
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }] });

    expect((await eventPeople.eventPeopleFor(id)).map((p) => p.name)).toEqual(["Prof Ada Nkemelu"]);
    expect((await events.getEventForAdmin(admin, id))?.people.map((p) => p.name)).toEqual(["Prof Ada Nkemelu"]);
  });

  it("replaces the whole list, so removing somebody removes them", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const tomas = await member("tomas@example.com", "Tomas", "Iriarte", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }, { memberId: tomas, role: "speaker" }] });

    await events.updateEvent(admin, id, { people: [{ memberId: tomas, role: "chair" as never }] });

    const editor = await events.getEventForAdmin(admin, id);
    // Ada is gone, and an unknown role fell back to speaker rather than being
    // written — the enum would have refused it and taken the save with it.
    expect(editor?.people).toEqual([{ memberId: tomas, name: "Tomas Iriarte", role: "speaker" }]);
  });

  it("leaves the links alone when a save does not mention them", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }] });

    await events.updateEvent(admin, id, { title: "Annual Conference 2027" });

    expect((await events.getEventForAdmin(admin, id))?.people).toHaveLength(1);
  });

  it("gives the public page a profile link only where the directory would show one", async () => {
    const id = await anEvent();
    const listed = await member("listed@example.com", "Ada", "Nkemelu", true);
    const unlisted = await member("unlisted@example.com", "Tomas", "Iriarte", false);
    await events.updateEvent(admin, id, {
      people: [
        { memberId: listed, role: "speaker" },
        { memberId: unlisted, role: "speaker" },
      ],
      // The guest stays where guests go: free text, with their own biography.
      speakers: [{ name: "Ruth Marchant", bio: "Not a member of the Society.", imageId: null, email: "ruth.marchant@example.org" }],
      published: true,
    });

    const page = await events.getEventBySlug((await events.getEventForAdmin(admin, id))!.slug);
    expect(page?.people).toEqual([
      { memberId: listed, name: "Ada Nkemelu", role: "speaker", speaks: true, hosts: false, hostPosition: 0, href: "/find-a-therapist/ada-nkemelu", bio: "", photoUrl: null, initials: "AN" },
      { memberId: unlisted, name: "Tomas Iriarte", role: "speaker", speaks: true, hosts: false, hostPosition: 0, href: null, bio: "", photoUrl: null, initials: "TI" },
    ]);
    // The free text is untouched by any of this — that is the whole contract.
    expect(page?.speakers.map((s) => s.name)).toEqual(["Ruth Marchant"]);
  });

  it("bills a speaker or host by the name, paragraph and speaker photo this event gives them", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const matt = await member("matt@example.com", "Matthew", "Hale", false);
    const plain = await member("plain@example.com", "Ruth", "Marchant", true);
    // Ada has a speaker photo AND a profile photo: only the first is ever billed.
    await db.update(schema.members).set({ speakerPhotoPath: `members/${ada}/speaker.jpg`, avatarPath: `members/${ada}/avatar.jpg` }).where(eq(schema.members.id, ada));
    await events.updateEvent(admin, id, {
      people: [ada, plain].map((memberId) => ({ memberId, role: "speaker" as const })),
      organisers: [matt],
      personCards: [
        { memberId: ada, shownName: "  Dr  Ada Nkemelu ", bio: "Ada keynotes." },
        { memberId: matt, shownName: "Matt", bio: "" },
      ],
      published: true,
    });

    const page = await events.getEventBySlug((await events.getEventForAdmin(admin, id))!.slug);
    const by = (m: string) => page!.people.find((p) => p.memberId === m)!;
    expect(by(ada)).toMatchObject({ name: "Dr Ada Nkemelu", bio: "Ada keynotes.", photoUrl: `/api/members/${ada}/speaker-photo` });
    expect(by(matt)).toMatchObject({ name: "Matt", bio: "", photoUrl: null, hosts: true, speaks: false });
    expect(by(plain)).toMatchObject({ name: "Ruth Marchant", bio: "", photoUrl: null });
    // The editor sees the record's name beside what is shown.
    const cards = (await events.getEventForAdmin(admin, id))!.personCards;
    expect(cards.find((c) => c.memberId === matt)).toMatchObject({ recordName: "Matthew Hale", shownName: "Matt" });
  });

  it("🛑 carries the shown names and paragraphs to a copy of the event", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const matt = await member("matt@example.com", "Matthew", "Hale", false);
    await events.updateEvent(admin, id, {
      people: [{ memberId: ada, role: "speaker" }],
      organisers: [matt],
      personCards: [
        { memberId: ada, shownName: "Dr Ada Nkemelu", bio: "Ada keynotes." },
        { memberId: matt, shownName: "Matt", bio: "Matt hosts." },
      ],
    });
    const copy = await events.duplicateEvent(admin, id);
    const cards = (await events.getEventForAdmin(admin, copy!.id))!.personCards;
    // The name is this event's, so it carries; the paragraph is the person's, so it is already there.
    expect(cards.find((c) => c.memberId === ada)).toMatchObject({ shownName: "Dr Ada Nkemelu", bio: "Ada keynotes." });
    expect(cards.find((c) => c.memberId === matt)).toMatchObject({ shownName: "Matt", bio: "Matt hosts." });
  });

  it("🛑 keeps one speaker bio per person: an edit at one event shows at every event", async () => {
    const one = await anEvent("First");
    const two = await anEvent("Second");
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const stranger = await member("stranger@example.com", "Sam", "Stranger", true);
    await events.updateEvent(admin, one, { people: [{ memberId: ada, role: "speaker" }], personCards: [{ memberId: ada, shownName: "", bio: "Ada keynotes." }], published: true });
    await events.updateEvent(admin, two, { people: [{ memberId: ada, role: "speaker" }], published: true });
    // The second event's editor opens with it already filled in.
    expect((await events.getEventForAdmin(admin, two))!.personCards[0]).toMatchObject({ bio: "Ada keynotes." });
    await events.updateEvent(admin, two, { personCards: [{ memberId: ada, shownName: "", bio: "Ada, revised." }] });
    for (const id of [one, two]) {
      const page = await events.getEventBySlug((await events.getEventForAdmin(admin, id))!.slug);
      expect(page!.people[0]).toMatchObject({ bio: "Ada, revised." });
    }
    // A card without a paragraph leaves it alone; a card for somebody the event does not bill changes nothing.
    await events.updateEvent(admin, one, { personCards: [{ memberId: ada, shownName: "Dr Ada" }] });
    await events.updateEvent(admin, one, { personCards: [{ memberId: stranger, shownName: "", bio: "Not theirs to set." }] });
    const [a] = await db.select({ b: schema.members.speakerBio }).from(schema.members).where(eq(schema.members.id, ada));
    const [s] = await db.select({ b: schema.members.speakerBio }).from(schema.members).where(eq(schema.members.id, stranger));
    expect(a!.b).toBe("Ada, revised.");
    expect(s!.b).toBeNull();
  });

  it("puts their speaker bio in the person's own data export", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }], personCards: [{ memberId: ada, shownName: "Dr Ada Nkemelu", bio: "Ada keynotes." }] });
    const { memberRecord } = await import("../../src/services/member-export.js");
    const rec = await memberRecord(ada);
    expect(rec?.eventsSpokenAt[0]).toMatchObject({ shownName: "Dr Ada Nkemelu" });
    expect(rec?.person).toMatchObject({ speakerBio: "Ada keynotes." });
  });

  it("names the event on the member's own record, with the role", async () => {
    const id = await anEvent("Wonder, dread, attunement");
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, { organisers: [ada] });

    const history = await members.getMemberHistory(admin, ada);
    const line = history.find((h) => h.detail.startsWith("Wonder, dread, attunement"));
    expect(line?.group).toBe("events");
    expect(line?.detail).toBe("Wonder, dread, attunement · host");
  });

  it("drops the link when the event goes, and when the member does", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    const tomas = await member("tomas@example.com", "Tomas", "Iriarte", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }, { memberId: tomas, role: "speaker" }] });

    const { eq } = await import("drizzle-orm");
    await db.delete(schema.members).where(eq(schema.members.id, ada));
    expect((await eventPeople.eventPeopleForEditor(id)).map((p) => p.memberId)).toEqual([tomas]);

    await db.delete(schema.events).where(eq(schema.events.id, id));
    const activity = await import("../../src/services/member-activity.js");
    expect(await activity.memberEventActivity(tomas)).toEqual([]);
  });

  it("carries the links into a duplicated event", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }] });

    const copy = await events.duplicateEvent(admin, id);
    expect((await events.getEventForAdmin(admin, copy!.id))?.people).toEqual([{ memberId: ada, name: "Ada Nkemelu", role: "speaker" }]);
  });

  it("puts the names on the cards block", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, {
      people: [{ memberId: ada, role: "speaker" }],
      startsAtLocal: "2099-06-01T10:00",
      published: true,
    });

    const cards = await events.upcomingEventCards(5);
    expect(cards.find((c) => c.title === "Annual Conference")?.people.map((p) => p.name)).toEqual(["Ada Nkemelu"]);
  });

  it("puts a guest speaker with an email on the people list, read once wherever the programme is", async () => {
    const { eq } = await import("drizzle-orm");
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, {
      people: [{ memberId: ada, role: "speaker" }],
      speakers: [{ name: "Dr Ruth Marchant", bio: "Writes on Heidegger.", imageId: null, email: "ruth.marchant@example.org" }],
      startsAtLocal: "2099-06-01T10:00",
      published: true,
    });
    const [ruth] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, "ruth.marchant@example.org"));

    // The row, with the billing.
    const rows = await db.select({ memberId: schema.eventPeople.memberId, name: schema.eventPeople.name, bio: schema.eventPeople.bio }).from(schema.eventPeople).where(eq(schema.eventPeople.eventId, id));
    expect(rows).toContainEqual({ memberId: ruth!.id, name: "Dr Ruth Marchant", bio: "Writes on Heidegger." });

    // The page and the editor: the member as a name, the guest with their billing, once each.
    const page = await events.getEventBySlug((await events.getEventForAdmin(admin, id))!.slug);
    expect(page?.people.map((p) => p.memberId)).toEqual([ada]);
    expect(page?.speakers.map((s) => s.name)).toEqual(["Dr Ruth Marchant"]);
    const editor = await events.getEventForAdmin(admin, id);
    expect(editor?.people.map((p) => p.memberId)).toEqual([ada]);
    expect(editor?.speakers).toEqual([{ name: "Dr Ruth Marchant", bio: "Writes on Heidegger.", imageId: null, email: "ruth.marchant@example.org", personId: ruth!.id }]);
    // The cards name the members only.
    expect((await events.upcomingEventCards(5)).find((c) => c.title === "Annual Conference")?.people.map((p) => p.name)).toEqual(["Ada Nkemelu"]);

    // Everything that asks who is on the event finds the guest, once.
    const ev = (await db.select().from(schema.events).where(eq(schema.events.id, id)))[0]!;
    const { eventProgramme } = await import("../../src/services/event-messages.js");
    expect((await eventProgramme(ev)).recipients.map((r) => [r.name, r.memberId])).toEqual([
      ["Ada Nkemelu", ada],
      ["Dr Ruth Marchant", ruth!.id],
    ]);
    const { memberEventActivity } = await import("../../src/services/member-activity.js");
    expect((await memberEventActivity(ruth!.id)).map((a) => [a.eventId, a.kind])).toEqual([[id, "speaker"]]);
    const { memberRecord } = await import("../../src/services/member-export.js");
    expect((await memberRecord(ruth!.id))?.eventsSpokenAt.map((e) => e.event)).toEqual(["Annual Conference"]);
    const { spokeAtByPerson } = await import("../../src/services/people-facets.js");
    expect((await spokeAtByPerson()).get(ruth!.id)).toEqual([id]);

    // Saving the members leaves the guest as they were.
    await events.updateEvent(admin, id, { people: [] });
    expect((await events.getEventForAdmin(admin, id))?.speakers.map((s) => s.personId)).toEqual([ruth!.id]);
  });

  it("makes a member who is also a guest entry one row, billed as the guest", async () => {
    const id = await anEvent();
    const ada = await member("ada@example.com", "Ada", "Nkemelu", true);
    await events.updateEvent(admin, id, { people: [{ memberId: ada, role: "speaker" }] });

    await events.updateEvent(admin, id, {
      people: [{ memberId: ada, role: "speaker" }],
      speakers: [{ name: "Dr Ada Nkemelu", bio: "Keynote.", imageId: null, email: "ada@example.com" }],
    });

    const editor = await events.getEventForAdmin(admin, id);
    expect(editor?.people).toEqual([]);
    expect(editor?.speakers.map((s) => [s.name, s.personId])).toEqual([["Dr Ada Nkemelu", ada]]);
  });

  it("keeps a second guest with the same address as free text", async () => {
    const id = await anEvent();
    await events.updateEvent(admin, id, {
      speakers: [
        { name: "Ruth Marchant", bio: "", imageId: null, email: "ruth.marchant@example.org" },
        { name: "R. Marchant", bio: "", imageId: null, email: "ruth.marchant@example.org" },
      ],
    });

    const editor = await events.getEventForAdmin(admin, id);
    expect(editor?.speakers.map((s) => [s.name, !!s.personId])).toEqual([
      ["Ruth Marchant", true],
      ["R. Marchant", false],
    ]);
  });
});
