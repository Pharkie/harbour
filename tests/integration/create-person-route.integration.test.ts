import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Everything the route forwards that ends up on the member row itself. Posted
// with a distinguishable value per field so a mix-up shows as a wrong value
// rather than two nulls matching.
const ON_THE_MEMBER_ROW = {
  name: "Field Roundtrip",
  email: "field.roundtrip@example.net",
  accreditation: "UKCP",
  town: "Tromso",
  country: "Norway",
  phone: "+47 12 34 56 78",
  address: "Storgata 1",
  addressLine2: "2. etasje",
  workEmail: "practice@example.net",
  settings: ["private_practice"],
  clientTypes: ["adults"],
  workTypes: ["individual"],
  bio: "Existential psychotherapist working in Tromso.",
  ukcpRegistered: true,
  postcode: "sw1a 1aa",
};

// …and the rest: the roles land on member_roles, the others on memberships.
const EVERY_FIELD = {
  ...ON_THE_MEMBER_ROW,
  roles: ["events_admin", "registration_admin"],
  tierSlug: "uk-member",
  status: "active",
  renewalDate: "2027-03-01",
};

const hasDb = await testDbAvailable();

// POST /api/members — the ROUTE, not the service beneath it.
//
// 🛑 THE SERVICE TEST CANNOT SEE THIS.
// `create-member-fields.integration.test.ts` covers the same class of bug and
// says so in its own header — "It exercises the SERVICE… It cannot see the
// route's whitelist — nothing here imports an HTTP handler". A field
// `createMember` validates and inserts can still be lost by the route's
// hand-typed whitelist never forwarding it.
//
// A hand-maintained whitelist keeps doing this, so this file imports the
// handler and posts what the form posts.
describe.skipIf(!hasDb)("POST /api/members keeps what the form sends (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/members.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const actor = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };

  /** A minimal Astro APIContext — jsonRoute only passes it through. */
  const post = (body: unknown) =>
    route.POST({
      request: new Request("http://localhost/api/members", { method: "POST", body: JSON.stringify(body) }),
      locals: { actor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  const created = async (res: Response) => {
    const body = (await res.json()) as { id?: string; error?: string };
    expect(body.error, "the route refused the create").toBeUndefined();
    return body.id!;
  };

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/members.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9000 });
  });

  it("creates a plain non-member, and a person tag posted by an old client is ignored", async () => {
    // "Not a member" on Add person posts no tier and nothing else. An old
    // client may still post `tags`; the route does not forward a field it does
    // not know, so the person is created and nothing is tagged.
    const id = await created(await post({ name: "Press Person", email: "press@example.com", tags: ["press"] }));
    const [row] = await db.select({ filingState: schema.members.filingState }).from(schema.members).where(eq(schema.members.id, id));
    expect(row!.filingState).toBe("contact");
    const memberships = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(memberships).toHaveLength(0);
  });

  it("files a person with no membership as a contact, and one with a tier as a member", async () => {
    // Migration 0115's own rule: "a contact is somebody with NO membership,
    // ever". Every other path that mints a person already obeys it (a
    // non-member booking in services/events.ts, and the seed); this one relied
    // on the column default and filed contacts as members, which is a wrong
    // number in the People headline design counts (§29, "11 other contacts").
    const contactId = await created(await post({ name: "Supplier Person", email: "supplier@example.com" }));
    const memberId = await created(await post({ name: "Member Person", email: "member@example.com", tierSlug: "uk-member", status: "active" }));
    const filingOf = async (id: string) => {
      const [row] = await db.select({ filingState: schema.members.filingState }).from(schema.members).where(eq(schema.members.id, id));
      return row!.filingState;
    };
    expect(await filingOf(contactId)).toBe("contact");
    expect(await filingOf(memberId)).toBe("member");
  });

  it("covers every field the route forwards", () => {
    // 🛑 THE COVERAGE LATCH. The route's own compile-time assertion guarantees a
    // new NewMemberInput field is FORWARDED; it cannot know whether the field
    // actually survives the trip. This asserts the roundtrip case below has an
    // opinion about every name in that list, so adding a field means adding a
    // real assertion here, not just an entry there.
    const covered = new Set<string>(Object.keys(EVERY_FIELD));
    const uncovered = route.CREATE_MEMBER_FIELDS.filter((f) => !covered.has(f));
    expect(uncovered, "fields the route forwards but no test below reads back").toEqual([]);
  });

  it("carries every field the form posts, all the way to the record", async () => {
    // The same class the service-level test guards, checked one layer up so a
    // field added to the form and to `NewMemberInput` but forgotten in the
    // route's whitelist fails here.
    const id = await created(await post(EVERY_FIELD));
    const [row] = await db.select().from(schema.members).where(eq(schema.members.id, id));
    expect({
      name: row!.fullName,
      email: row!.email,
      accreditation: row!.accreditation,
      town: row!.town,
      country: row!.country,
      phone: row!.phone,
      address: row!.address,
      addressLine2: row!.addressLine2,
      workEmail: row!.workEmail,
      settings: row!.settings,
      clientTypes: row!.clientTypes,
      workTypes: row!.workTypes,
      bio: row!.bio,
      ukcpRegistered: row!.ukcpRegistered,
      postcode: row!.postcode,
    }).toEqual({
      ...ON_THE_MEMBER_ROW,
      // normalisePostcode uppercases and collapses the space, so the stored form
      // is not the typed one. Posted lowercased on purpose to prove it.
      postcode: "SW1A 1AA",
    });

    const held = await db.select({ role: schema.memberRoles.role }).from(schema.memberRoles).where(eq(schema.memberRoles.memberId, id));
    expect(held.map((r) => r.role).sort()).toEqual(EVERY_FIELD.roles);

    // The three membership fields land on a different table.
    const [membership] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(membership!.status).toBe(EVERY_FIELD.status);
    expect(membership!.currentPeriodEnd?.toISOString()).toBe("2027-03-01T00:00:00.000Z");
    const [tier] = await db.select({ slug: schema.membershipTiers.slug }).from(schema.membershipTiers).where(eq(schema.membershipTiers.id, membership!.tierId));
    expect(tier!.slug).toBe(EVERY_FIELD.tierSlug);
  });
});
