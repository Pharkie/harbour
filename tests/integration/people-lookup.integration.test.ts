import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * THE PICKERS' LOOKUP (docs/staff-permissions.md §2.5): who may ask it, what it
 * searches, and what it gives back.
 *
 * 🛑 WHAT IT SEARCHES IS THE POINT OF HALF OF THIS FILE: every person record
 * that is not deleted. A staff login with no membership, like the seeded
 * Conference organiser, must be able to pick herself as her own conference's
 * organiser.
 *
 * 🛑 WHAT IT RETURNS IS THE OTHER HALF: id, name, email, member or not. The keys
 * are asserted exactly, so a field added to the hit fails here first.
 */
describe.skipIf(!hasDb)("people lookup: the pickers' name search (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let lookup: typeof import("../../src/services/people-lookup.js");
  let events: typeof import("../../src/services/events.js");
  let route: { GET: (ctx: unknown) => Promise<Response> };

  const STAFF = ["superadmin", "registration_admin", "events_admin", "emails_admin", "conference_organiser", "journal_admin", "website_editor"] as const;
  const PICKERS = STAFF.filter((r) => r !== "website_editor");
  const actor = (role: string) => ({ id: "00000000-0000-0000-0000-0000000001a0", role }) as never;

  let tierId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    lookup = await import("../../src/services/people-lookup.js");
    events = await import("../../src/services/events.js");
    route = (await import("../../src/pages/api/people/lookup.ts")) as typeof route;
  });
  afterAll(async () => resetDb());

  /** One person record; returns its id. */
  async function person(key: string, v: { email: string; firstName?: string; lastName?: string; fullName?: string | null; filingState?: "member" | "archived" | "contact"; deletedAt?: Date }) {
    const [row] = await db
      .insert(schema.members)
      .values({ firstName: "", lastName: "", ...v } as never)
      .returning({ id: schema.members.id });
    ids[key] = row!.id;
    return row!.id;
  }
  const membership = (memberId: string, status: "active" | "lapsed" | "pending" | "cancelled", extra: Record<string, unknown> = {}) =>
    db.insert(schema.memberships).values({ memberId, tierId, status, ...extra } as never);

  beforeEach(async () => {
    await resetDb();
    [{ id: tierId }] = (await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id })) as [{ id: string }];
    // A staff login with no membership, no booking and no tag: exactly who the
    // People list left out.
    await grantRoles(await person("coral", { email: "conference-organiser@example.org", fullName: "Coral Fenwick", firstName: "Coral", lastName: "Fenwick" }), ["conference_organiser"]);
    await membership(await person("ada", { email: "ada.n@example.org", fullName: "Ada Nkemelu", firstName: "Ada", lastName: "Nkemelu" }), "active");
    // Paid through: still a member.
    await membership(await person("cora", { email: "cora@example.org", fullName: "Cora Paidthrough", firstName: "Cora", lastName: "Paidthrough" }), "cancelled", { cancelAt: new Date(Date.now() + 30 * 86_400_000) });
    await membership(await person("lapsed", { email: "lapsed@example.org", fullName: "Lapsed Laurel", firstName: "Lapsed", lastName: "Laurel" }), "lapsed");
    await membership(await person("pending", { email: "pending@example.org", fullName: "Pending Petra", firstName: "Pending", lastName: "Petra" }), "pending");
    // Archived with a live membership row: filed away, so not a member.
    await membership(await person("archived", { email: "archie@example.org", fullName: "Archie Filed", firstName: "Archie", lastName: "Filed", filingState: "archived" }), "active");
    // The legacy pair only (full_name not yet backfilled).
    await person("legacy", { email: "legacy@example.org", fullName: null, firstName: "Olwen", lastName: "Oldform" });
    await person("deleted", { email: "gone@example.org", fullName: "Gone Person", firstName: "Gone", lastName: "Person", deletedAt: new Date() });
    await person("percent", { email: "pct@example.org", fullName: "Per Cent", firstName: "Per", lastName: "Cent" });
  });

  const names = (r: { people: { name: string }[] }) => r.people.map((p) => p.name);

  // ── Who may ask ───────────────────────────────────────────────────────────

  it.each(PICKERS)("%s may search and resolve", async (role) => {
    expect(names(await lookup.lookupPeople(actor(role), "coral"))).toEqual(["Coral Fenwick"]);
    expect((await lookup.peopleByIds(actor(role), [ids.ada!])).map((p) => p.name)).toEqual(["Ada Nkemelu"]);
  });

  // ── What it searches ──────────────────────────────────────────────────────

  it("finds a staff login with no membership, by name or email, in any case", async () => {
    const org = actor("conference_organiser");
    for (const q of ["Coral", "cORAL fen", "fenwick", "conference-organiser@", "example.org"]) {
      expect(names(await lookup.lookupPeople(org, q)), q).toContain("Coral Fenwick");
    }
  });

  it("leaves out a deleted record, and keeps an archived one (findable by staff)", async () => {
    const su = actor("superadmin");
    expect(names(await lookup.lookupPeople(su, "gone"))).toEqual([]);
    expect(names(await lookup.lookupPeople(su, "archie"))).toEqual(["Archie Filed"]);
    expect(await lookup.peopleByIds(su, [ids.deleted!])).toEqual([]);
  });

  it("answers nobody under two characters, and treats % and _ as characters", async () => {
    const su = actor("superadmin");
    for (const q of ["", " ", "a", " c "]) expect(await lookup.lookupPeople(su, q), JSON.stringify(q)).toEqual({ people: [], total: 0 });
    expect(names(await lookup.lookupPeople(su, "%%"))).toEqual([]);
    expect(names(await lookup.lookupPeople(su, "__"))).toEqual([]);
  });

  // ── What it returns ───────────────────────────────────────────────────────

  it("returns id, name, email and member or not, and nothing else", async () => {
    const r = await lookup.lookupPeople(actor("conference_organiser"), "@example.org", { limit: 20 });
    for (const p of r.people) expect(Object.keys(p).sort()).toEqual(["email", "id", "member", "name"]);
    const member = Object.fromEntries(r.people.map((p) => [p.email, p.member]));
    expect(member).toEqual({
      "conference-organiser@example.org": false,
      "ada.n@example.org": true,
      "cora@example.org": true,
      "lapsed@example.org": false,
      "pending@example.org": false,
      "archie@example.org": false,
      "legacy@example.org": false,
      "pct@example.org": false,
    });
  });

  it("the route answers the same, for a search and for ids (unknown and malformed ids dropped)", async () => {
    const get = async (search: string) => {
      const url = new URL(`http://localhost/api/people/lookup${search}`);
      const res = await route.GET({ locals: { actor: actor("conference_organiser") }, url, request: new Request(url) });
      expect(res.status).toBe(200);
      return (await res.json()) as { people: { id: string; name: string }[]; total?: number };
    };
    const found = await get("?q=fenwick");
    expect(found).toEqual({ people: [{ id: ids.coral, name: "Coral Fenwick", email: "conference-organiser@example.org", member: false }], total: 1 });
    const byId = await get(`?ids=${ids.ada},${ids.deleted},not-an-id,00000000-0000-0000-0000-000000000999`);
    expect(byId.people.map((p) => p.name)).toEqual(["Ada Nkemelu"]);
    expect((await get("?q=ex&limit=2")).people).toHaveLength(2);
  });

  it("stops one person's searches at the hourly limit, so a script cannot page the register out", async () => {
    const organiser = actor("conference_organiser");
    // The hour's searches already spent, without spending them one by one.
    await db.insert(schema.rateLimits).values({ key: "lookup:00000000-0000-0000-0000-0000000001a0", count: lookup.LOOKUP_PER_HOUR });
    // Under two characters is no search, so it is not counted or refused.
    expect(await lookup.lookupPeople(organiser, "a")).toEqual({ people: [], total: 0 });
    await expect(lookup.lookupPeople(organiser, "fenwick")).rejects.toMatchObject({ code: "rate_limited" });
    const url = new URL("http://localhost/api/people/lookup?q=fenwick");
    const res = await route.GET({ locals: { actor: organiser }, url, request: new Request(url) });
    expect(res.status).toBe(429);
    // Somebody else's searches are their own.
    expect(names(await lookup.lookupPeople({ id: "00000000-0000-0000-0000-0000000001a1", role: "events_admin" } as never, "fenwick"))).toEqual(["Coral Fenwick"]);
  });

  it("the event carries its organisers' names, emails and member or not, for a staff login with no membership", async () => {
    const admin = { id: ids.coral, role: "superadmin" } as never;
    const { id } = await events.createEvent(admin, { title: "Annual Conference", category: "conference", startsAtLocal: "2027-06-01T10:00" } as never);
    expect((await events.getEventForAdmin(admin, id))!.organisers).toEqual([]);
    await events.updateEvent(admin, id, { organisers: [{ memberId: ids.coral! }] });
    const seenBy = { id: ids.coral, role: "conference_organiser" } as never;
    expect((await events.getEventForAdmin(seenBy, id))!.organisers).toEqual([{ id: ids.coral, name: "Coral Fenwick", email: "conference-organiser@example.org", member: false }]);
  });
});
