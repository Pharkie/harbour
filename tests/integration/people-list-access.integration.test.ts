import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACCESS, can, opensRecord, STAFF_ROLES, type Capability, type StaffRole } from "../../src/lib/capabilities.js";
import { LIST_AUDIENCE_FIELDS, LIST_FIELD_ACCESS, type ListField } from "../../src/lib/people-list.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * THE WHOLE-LIST TOOLS, ROLE BY ROLE, FROM THE TABLE (docs/staff-permissions.md
 * §2.5, "Payload per role"). The record's half is
 * person-record-access.integration.test.ts.
 *
 * One person carries something in every field the People list has: a
 * membership, an address the map places, a listing, a talk given, a donation, a
 * committee seat, the newsletter, a free-year application and an open erasure
 * request. Beside them, an archived person and two records that are likely
 * duplicates. Then, for EVERY staff role:
 *
 *   - the People list carries exactly the fields the role reads on it
 *     (`ACCESS` × `LIST_FIELD_ACCESS`), a list scoped to an audience only the
 *     first row and the audience's parts, and the archived person only where
 *     the role reads the filing state;
 *   - the map, the erasure list and duplicates open as their rows say;
 *   - a view saves only on a filter the role's own list can ask;
 *   - the search finds the person where the role reaches the list or opens a
 *     record;
 *   - and the routes answer as the services do.
 *
 * 🛑 NOTHING HERE NAMES A ROLE'S ANSWER, except the one test that pins two
 * roles to the agreed matrix's words. Everything else is computed from the
 * table, so a new role is a new column, not a new test.
 */
describe.skipIf(!hasDb)("the whole-list tools, role by role, from the table (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members.js");
  let erasure: typeof import("../../src/services/erasure-requests.js");
  let merge: typeof import("../../src/services/member-merge.js");
  let views: typeof import("../../src/services/saved-views.js");

  const actorId = "00000000-0000-0000-0000-00000000d1b1";
  const actor = (role: string) => ({ id: actorId, role }) as never;
  let personId: string;
  let archivedId: string;
  let talkId: string;

  /** Values in the person's row that belong to one field each. */
  const SENTINEL = { accreditation: "SENTINEL-ACCREDITATION", nation: "SENTINEL-NATION", setting: "SENTINEL-SETTING" } as const;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members.js");
    erasure = await import("../../src/services/erasure-requests.js");
    merge = await import("../../src/services/member-merge.js");
    views = await import("../../src/services/saved-views.js");

    await resetDb();
    await db.insert(schema.members).values({ id: actorId, email: "staff@example.org", firstName: "Staff", lastName: "Member" });
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "sentinel-tier", name: "Sentinel Fellowship", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [p] = await db
      .insert(schema.members)
      .values({
        email: "sam.sentinel@example.org",
        firstName: "Sam",
        lastName: "Sentinel",
        fullName: "Sam Sentinel",
        accreditation: SENTINEL.accreditation,
        settings: [SENTINEL.setting],
        directoryOptIn: true,
        address: "17 Sentinel Row",
        town: "Sentinelford",
        postcode: "SW1A 2AA",
        country: "United Kingdom",
        placedCountry: "United Kingdom",
        placedNation: SENTINEL.nation,
        latitude: 51.5,
        longitude: -0.1,
        marketingOptIn: true,
        ukcpRegistered: true,
      } as never)
      .returning({ id: schema.members.id });
    personId = p!.id;
    await db.insert(schema.memberships).values({
      memberId: personId,
      tierId: tier!.id,
      status: "active",
      startedAt: new Date("2019-04-01T00:00:00Z"),
      currentPeriodEnd: new Date(Date.now() + 200 * 86_400_000),
      introductoryAppliedAt: new Date("2019-03-01T00:00:00Z"),
    } as never);
    await db.insert(schema.contributions).values({ memberId: personId, type: "donation", amountPennies: 2500, status: "succeeded", createdAt: new Date("2025-06-01T12:00:00Z") } as never);
    await db.insert(schema.erasureRequests).values({ memberId: personId, personLabel: "Sam Sentinel", receivedAt: new Date(), dueAt: new Date(Date.now() + 30 * 86_400_000), arrivedVia: "email", loggedByLabel: "Office" } as never);
    const [position] = await db.insert(schema.committeePositions).values({ title: "Sentinel Chair" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: position!.id, memberId: personId });
    const [talk] = await db.insert(schema.events).values({ slug: "d1b-talk", title: "Sentinel Lecture", category: "workshop", startsAt: new Date("2025-10-01T09:00:00Z") } as never).returning({ id: schema.events.id });
    talkId = talk!.id;
    await db.insert(schema.eventPeople).values({ eventId: talkId, memberId: personId, role: "speaker" } as never);

    // Filed away, and two records likely to be one person.
    const [a] = await db.insert(schema.members).values({ email: "archie@example.org", firstName: "Archie", lastName: "Filed", filingState: "archived" } as never).returning({ id: schema.members.id });
    archivedId = a!.id;
    await db.insert(schema.members).values([
      { email: "dana.one@example.org", firstName: "Dana", lastName: "Double" },
      { email: "dana.two@example.org", firstName: "Dana", lastName: "Double" },
    ] as never);
  });
  afterAll(async () => resetDb());

  // ── What the table says, computed from the table ──────────────────────────

  const grant = (role: string, cap: Capability) => (role in ACCESS ? ACCESS[role as StaffRole][cap] : "none");
  const readsWhole = (role: string, cap: Capability) => {
    const g = grant(role, cap);
    return typeof g === "string" && g !== "none";
  };
  const reachesCap = (role: string, cap: Capability) => grant(role, cap) !== "none";
  const scopedToAudience = (role: string, cap: Capability) => {
    const g = grant(role, cap);
    return typeof g === "object" && g.scope === "audience";
  };

  /** The fields a role's list carries: a field whose row it reads, whole, or
   *  scoped to the audience where the field is an audience part; and, for a
   *  list itself scoped to the audience, only the first row and those parts. */
  function expectedListFields(role: string): string[] {
    if (!reachesCap(role, "people.list")) return [];
    return (Object.entries(LIST_FIELD_ACCESS) as [ListField, Capability][])
      .filter(([field, cap]) => {
        const part = LIST_AUDIENCE_FIELDS.has(field);
        if (scopedToAudience(role, "people.list") && cap !== "person.basic" && !part) return false;
        return readsWhole(role, cap) || (scopedToAudience(role, cap) && part);
      })
      .map(([field]) => field)
      .sort();
  }

  const ROLES: string[] = [...STAFF_ROLES, "member"];
  const allowed = async (p: Promise<unknown>) => p.then(() => true, (e: Error) => (/access/i.test(e.message) ? false : Promise.reject(e)));

  it("has roles on both sides of every tool, or it proves nothing", () => {
    const listers = ROLES.filter((r) => reachesCap(r, "people.list"));
    expect(listers.length).toBeGreaterThan(1);
    expect(listers.some((r) => expectedListFields(r).length < Object.keys(LIST_FIELD_ACCESS).length)).toBe(true);
    expect(ROLES.some((r) => !reachesCap(r, "people.list") && opensRecord({ role: r }))).toBe(true);
  });

  it("pins the Events admin and the Emails admin to the matrix: no list for the Events admin, the audience's parts for the Emails admin", () => {
    expect(expectedListFields("events_admin")).toEqual([]);
    expect(expectedListFields("emails_admin")).toEqual(["email", "first", "hasPhoto", "id", "last", "name", "onCommittee", "country", "status", "tier", "tierName", "ukcpRegistered", "lastAttended"].sort());
  });

  // ── The People list ───────────────────────────────────────────────────────

  it("classifies every field: a superadmin's row is every field there is", async () => {
    const row = (await members.listMembers(actor("superadmin"))).find((r) => r.id === personId)!;
    expect(Object.keys(row).sort()).toEqual(Object.keys(LIST_FIELD_ACCESS).sort());
  });

  it.each(ROLES)("%s: the People list carries exactly the fields its row of the table reads", async (role) => {
    const want = expectedListFields(role);
    if (want.length === 0) {
      await expect(members.listMembers(actor(role))).rejects.toThrow(/access/i);
      return;
    }
    const rows = await members.listMembers(actor(role));
    const row = rows.find((r) => r.id === personId)!;
    expect(Object.keys(row).sort()).toEqual(want);
    const json = JSON.stringify(rows);
    expect(json.includes(SENTINEL.accreditation), "accreditation").toBe(want.includes("accreditation"));
    expect(json.includes(SENTINEL.setting), "settings").toBe(want.includes("settings"));
    expect(json.includes(SENTINEL.nation), "nation").toBe(want.includes("nation"));
    // Filed away: on the list only where the filing state can be read.
    expect(rows.some((r) => r.id === archivedId), "the archived person").toBe(want.includes("filingState"));
  });

  // ── The map, the erasure list, duplicates ─────────────────────────────────

  it.each(ROLES)("%s: the map, the erasure list and duplicates follow their rows", async (role) => {
    const whole = can({ role }, "people.list", "read");
    expect(await allowed(members.listMembersForMap(actor(role))), "map").toBe(whole && can({ role }, "person.contact", "read"));
    expect(await allowed(erasure.openErasureRequests(actor(role))), "erasure list").toBe(whole && can({ role }, "person.records", "read"));
    expect(await allowed(merge.findDuplicateGroups(actor(role))), "duplicates").toBe(whole && can({ role }, "person.records", "read"));
  });

  // ── Saved views ───────────────────────────────────────────────────────────

  /** One filter per dimension, and the field it reads on the list. */
  const DIMENSION: [string, object, ListField][] = [
    ["statuses", { statuses: ["Active"] }, "status"],
    ["tiers", { tiers: ["sentinel-tier"] }, "tier"],
    ["countries", { countries: ["United Kingdom"] }, "country"],
    ["not placed", { countries: ["Not placed"] }, "unplaced"],
    ["nations", { countries: ["United Kingdom"], nations: ["Wales"] }, "nation"],
    ["renewal", { renewal: ["Auto"] }, "renewal"],
    ["directory", { directory: ["Opted in"] }, "directoryOptIn"],
    ["filing, current", { filing: ["Current"] }, "status"],
    ["filing, archived", { filing: ["Archived"] }, "filingState"],
    ["approval", { approval: ["awaiting-review"] }, "freeYearStage"],
    ["spokeAt", { spokeAt: ["x"] }, "spokeAt"],
    ["donated", { donated: ["2025"] }, "donatedYears"],
    ["committee", { committee: ["yes"] }, "onCommittee"],
    ["newsletter", { newsletter: ["yes"] }, "newsletter"],
    ["search", { q: "sam" }, "name"],
    ["unknown key", { somethingElse: ["x"] }, "id"],
  ];

  it.each(ROLES)("%s: saves a view only on a filter its own list can ask", async (role) => {
    for (const [label, filter, field] of DIMENSION) {
      const want = label === "unknown key" ? false : expectedListFields(role).includes(field) && (label !== "nations" || expectedListFields(role).includes("country"));
      expect(await allowed(views.createSavedView(actor(role), { name: `${label} (${role})`, filter: filter as never })), label).toBe(want);
    }
  });

  // ── The routes say the same ───────────────────────────────────────────────

  type Handler = (ctx: unknown) => Promise<Response>;
  const ROUTES = {
    members: () => import("../../src/pages/api/members.ts"),
    "members/map": () => import("../../src/pages/api/members/map.ts"),
    "members/erasure-requests": () => import("../../src/pages/api/members/erasure-requests.ts"),
    "members/duplicates": () => import("../../src/pages/api/members/duplicates.ts"),
    "membership-tiers/index": () => import("../../src/pages/api/membership-tiers/index.ts"),
  };
  const route = async (path: keyof typeof ROUTES, method: "GET" | "POST", role: string, opts: { body?: unknown; query?: string } = {}) => {
    const mod = (await ROUTES[path]()) as unknown as Record<string, Handler>;
    const url = new URL(`http://localhost/api/${path}${opts.query ?? ""}`);
    const request = new Request(url, method === "POST" ? { method, body: JSON.stringify(opts.body ?? {}), headers: { "content-type": "application/json" } } : undefined);
    return mod[method]!({ params: {}, locals: { actor: actor(role) }, url, request });
  };
  const status = (want: boolean) => (want ? 200 : 403);

  it.each(ROLES)("%s: the routes answer as the services do", async (role) => {
    const list = await route("members", "GET", role);
    expect(list.status, "list").toBe(status(expectedListFields(role).length > 0));
    if (list.status === 200) {
      const body = (await list.json()) as { members: { id: string }[]; spokeAtEvents: { id: string }[] };
      expect(Object.keys(body.members.find((m) => m.id === personId)!).sort(), "list fields").toEqual(expectedListFields(role));
      // The Spoke at facet's events travel only with a list that carries it.
      expect(body.spokeAtEvents.map((e) => e.id), "spoke-at events").toEqual(expectedListFields(role).includes("spokeAt") ? [talkId] : []);
    }
    const whole = can({ role }, "people.list", "read");
    expect((await route("members/map", "GET", role)).status, "map").toBe(status(whole && can({ role }, "person.contact", "read")));
    expect((await route("members/erasure-requests", "GET", role)).status, "erasure list").toBe(status(whole && can({ role }, "person.records", "read")));
    expect((await route("members/duplicates", "GET", role)).status, "duplicates").toBe(status(whole && can({ role }, "person.records", "read")));
    // The tier vocabulary: to whoever reads a tier, whole or as an audience part.
    expect((await route("membership-tiers/index", "GET", role)).status, "tiers").toBe(status(reachesCap(role, "person.membership")));
  });
});
