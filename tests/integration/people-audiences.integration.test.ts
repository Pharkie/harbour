import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// People-wide audiences (docs/people-model.md slice 4): a saved-view audience
// resolves over consenting PEOPLE, not only members. A subscriber, a speaker or
// an event attendee who has opted in is targetable; consent (marketingOptIn +
// suppression + category subscription) does all the gating — the audience shape
// does none.
//
// 🛑 EVERY NON-DELETED PERSON IS IN PEOPLE, so "Everyone" reaches a
// consenting person with no membership or booking. The consent gate is the
// same for each kind, and these tests hold it.
describe.skipIf(!hasDb)("people-wide audiences (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  type PersonOpts = { optIn?: boolean; member?: boolean; ticket?: boolean };
  let n = 0;

  /** A person with the given relationships: optionally a membership, a ticket. */
  async function person(email: string, opts: PersonOpts = {}) {
    const [m] = await db.insert(schema.members).values({ email, firstName: "P", lastName: `${n++}`, marketingOptIn: opts.optIn ?? true }).returning({ id: schema.members.id });
    const id = m!.id;
    if (opts.member) {
      let [tier] = await db.select({ id: schema.membershipTiers.id }).from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "uk-member"));
      tier ??= (await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id }))[0]!;
      await db.insert(schema.memberships).values({ memberId: id, tierId: tier.id, status: "active", renewalType: "manual", startedAt: new Date() });
    }
    if (opts.ticket) {
      const [ev] = await db.insert(schema.events).values({ title: "Ev", slug: `ev-${n++}`, startsAt: new Date(Date.now() + 86400000), published: true }).returning({ id: schema.events.id });
      await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: id });
    }
    return id;
  }

  /** A saved view with the given filter → its resolved recipient ids.
   *
   *  SHARED scope, because these tests ask WHO a filter reaches, not whether a
   *  view may be offered. The two are separate rules: a SYSTEM view that
   *  narrows nothing is "Everyone" whatever it has been renamed to, and is
   *  refused as an audience (see notEmailableView / the audience-parity spec).
   *  A view staff create themselves is their own business. */
  async function viewAudience(filter: object) {
    const [v] = await db.insert(schema.savedViews).values({ name: `v-${n++}`, scope: "shared", filter }).returning({ id: schema.savedViews.id });
    const recips = await campaigns.audienceRecipientsFor({ viewId: v!.id }, "newsletter");
    return new Set(recips.map((r) => r.id));
  }

  it("a view still carrying a retired tag value reaches nobody", async () => {
    // Fail closed: a stored personal or shared view named for a tag keeps its
    // value, which now matches nobody. It never widens to everyone.
    const consenting = await person("press-yes@example.com");
    const member = await person("member@example.com", { member: true });

    const got = await viewAudience({ categories: ["press"] });
    expect(got.size).toBe(0);
    expect(got.has(consenting)).toBe(false);
    expect(got.has(member)).toBe(false);
  });

  it("an event-attendee view reaches consenting no-membership ticket-holders", async () => {
    const attendee = await person("attendee@example.com", { ticket: true });
    const bookedMember = await person("booked-member@example.com", { member: true, ticket: true });
    const silent = await person("silent@example.com", { ticket: true, optIn: false }); // the booking default

    const got = await viewAudience({ categories: ["event_attendee"] });
    expect(got.has(attendee)).toBe(true);
    expect(got.has(bookedMember)).toBe(false); // has a membership → member, not attendee
    expect(got.has(silent)).toBe(false); // booking isn't consent
  });

  it("a member view still excludes non-member people", async () => {
    const member = await person("m@example.com", { member: true });
    const contact = await person("t@example.com");
    const attendee = await person("a@example.com", { ticket: true });

    const got = await viewAudience({ categories: ["member"] });
    expect(got.has(member)).toBe(true);
    expect(got.has(contact)).toBe(false);
    expect(got.has(attendee)).toBe(false);
  });

  it("the empty 'Everyone' filter spans consenting people of every kind", async () => {
    const member = await person("m2@example.com", { member: true });
    // No membership, no booking: still in People.
    const bare = await person("t2@example.com");
    const bareNoConsent = await person("t3@example.com", { optIn: false });
    const optedOut = await person("out@example.com", { member: true, optIn: false });

    const got = await viewAudience({});
    expect(got.has(member)).toBe(true);
    expect(got.has(bare)).toBe(true);
    expect(got.has(bareNoConsent)).toBe(false);
    expect(got.has(optedOut)).toBe(false);
  });

  it("each person facet is an audience, and consent still gates every one", async () => {
    const [ev] = await db.insert(schema.events).values({ title: "Talk", slug: `talk-${n++}`, startsAt: new Date("2026-03-01T18:00:00Z"), published: true }).returning({ id: schema.events.id });
    const speaker = await person("speaker@example.com");
    const speakerNoConsent = await person("speaker-no@example.com", { optIn: false });
    await db.insert(schema.eventPeople).values([
      { eventId: ev!.id, memberId: speaker, role: "speaker" },
      { eventId: ev!.id, memberId: speakerNoConsent, role: "speaker" },
    ]);
    const donor = await person("donor@example.com");
    await db.insert(schema.contributions).values({ memberId: donor, type: "donation", amountPennies: 1000, status: "succeeded", source: "manual", createdAt: new Date("2025-05-01T12:00:00Z") });
    const chair = await person("chair@example.com", { member: true });
    const [post] = await db.insert(schema.committeePositions).values({ title: "Chair" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: post!.id, memberId: chair });
    const bystander = await person("bystander@example.com", { member: true });

    expect(await viewAudience({ spokeAt: [ev!.id] })).toEqual(new Set([speaker]));
    expect(await viewAudience({ donated: ["2025"] })).toEqual(new Set([donor]));
    expect(await viewAudience({ donated: ["2024"] })).toEqual(new Set());
    expect(await viewAudience({ committee: ["yes"] })).toEqual(new Set([chair]));
    // Everyone consenting is a Newsletter subscriber here (no category refused),
    // so "No" reaches nobody: a person who is not consenting cannot be mailed.
    const subscribers = await viewAudience({ newsletter: ["yes"] });
    expect(subscribers).toEqual(new Set([speaker, donor, chair, bystander]));
    expect(await viewAudience({ newsletter: ["no"] })).toEqual(new Set());
  });

  it("a filter carrying a dimension the matcher does not know is refused, never widened", async () => {
    await person("anyone@example.com");
    await expect(viewAudience({ tags: ["press"] })).rejects.toThrow();
  });
});
