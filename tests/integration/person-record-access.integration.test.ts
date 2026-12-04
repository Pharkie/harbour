import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACCESS, can, opensRecord, roleCan, STAFF_ROLES, type Capability, type StaffRole } from "../../src/lib/capabilities.js";
import { AUDIENCE_FIELDS, MEMBER_FIELD_ACCESS, type AdminMemberFull, type MemberField } from "../../src/lib/member-admin.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A PERSON'S RECORD, ROLE BY ROLE, FROM THE TABLE (docs/staff-permissions.md
 * §2.5, "Payload per role").
 *
 * One person carries something in every kind of information: an address, a
 * legal name and access needs, a listing, a membership with a declined free
 * first year, payments, a UKCP registration fee and submission, an email sent
 * to them, an erasure request, a record change, a booking, an
 * attended workshop, a talk given, an event organised and an article
 * published. Then, for EVERY staff role:
 *
 *   - the record carries exactly the fields whose row of the matrix the role
 *     reads (`ACCESS` × `MEMBER_FIELD_ACCESS`), so exactly those groups, and
 *     the value behind every other field is nowhere in the JSON;
 *   - History carries exactly the sources whose row it reads
 *     (`ACCESS` × `HISTORY_ACCESS`), the events cut to attendance where the
 *     grant is scoped to an audience;
 *   - the record's own reads (email preferences, erasure requests, work
 *     locations, the free-year application, a photo, the payments) answer as
 *     the table says;
 *   - the routes say the same as the services;
 *   - and a role without People-write sets "UKCP registered" where its row
 *     says Edit (the Registration officer) and nothing else.
 *
 * 🛑 NOTHING HERE NAMES A ROLE'S ANSWER. Every expectation is computed from the
 * table, so changing a cell of ACCESS changes what this file expects, and
 * adding a role adds a column, not a test.
 */
describe.skipIf(!hasDb)("a person's record, role by role, from the table (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members.js");
  let emailPrefs: typeof import("../../src/services/email-prefs.js");
  let erasure: typeof import("../../src/services/erasure-requests.js");
  let freeYear: typeof import("../../src/services/free-year.js");

  let personId: string;
  const actorId = "00000000-0000-0000-0000-00000000d1a1";
  const actor = (role: string) => ({ id: actorId, role }) as never;

  /** A value in the record that belongs to one field, and appears nowhere else. */
  const SENTINEL = {
    address: "17 Sentinel Row",
    addressLine2: "Sentinel Wing",
    town: "Sentinelford",
    postcode: "SW1A 2AA",
    phone: "07700 900471",
    legalName: "Legalia Sentineller",
    accessNeeds: "SENTINEL-ACCESS-NEEDS",
    bio: "SENTINEL-LISTING-BIO",
    workEmail: "work-sentinel@example.org",
    tradingName: "SENTINEL-PRACTICE",
    freeYearDeclinedReason: "SENTINEL-DECLINE-REASON",
    freeYearCourse: "SENTINEL-COURSE",
    tierSlug: "sentinel-tier",
    country: "Sentinelia",
  } as const satisfies Partial<Record<keyof AdminMemberFull, string>>;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members.js");
    emailPrefs = await import("../../src/services/email-prefs.js");
    erasure = await import("../../src/services/erasure-requests.js");
    freeYear = await import("../../src/services/free-year.js");

    await resetDb();
    await db.insert(schema.members).values({ id: actorId, email: "staff@example.org", firstName: "Staff", lastName: "Member" });
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: SENTINEL.tierSlug, name: "Sentinel Fellowship", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [p] = await db
      .insert(schema.members)
      .values({
        email: "sam.sentinel@example.org",
        firstName: "Sam",
        lastName: "Sentinel",
        fullName: "Sam Sentinel",
        pronouns: "they/them",
        legalName: SENTINEL.legalName,
        accessNeeds: SENTINEL.accessNeeds,
        address: SENTINEL.address,
        addressLine2: SENTINEL.addressLine2,
        town: SENTINEL.town,
        postcode: SENTINEL.postcode,
        phone: SENTINEL.phone,
        country: SENTINEL.country,
        bio: SENTINEL.bio,
        workEmail: SENTINEL.workEmail,
        tradingName: SENTINEL.tradingName,
        ukcpRegistered: true,
        avatarPath: "members/sentinel/avatar.jpg",
        directoryOptIn: false,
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
      introductoryDeclinedAt: new Date("2019-03-10T00:00:00Z"),
      introductoryCourse: SENTINEL.freeYearCourse,
      introductoryDeclinedReason: SENTINEL.freeYearDeclinedReason,
    } as never);
    await db.insert(schema.contributions).values({ memberId: personId, type: "subscription", amountPennies: 38291, status: "succeeded" } as never);
    await db.insert(schema.contributions).values({ memberId: personId, type: "registration_fee", amountPennies: 5500, status: "succeeded" } as never);
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: personId, year: 2026, status: "approved" } as never);
    await db.insert(schema.memberCommunications).values({ memberId: personId, subject: "SENTINEL-EMAIL-SUBJECT", kind: "transactional", sentAt: new Date() } as never);
    await db.insert(schema.erasureRequests).values({ memberId: personId, personLabel: "Sam Sentinel", receivedAt: new Date(), dueAt: new Date(Date.now() + 30 * 86_400_000), arrivedVia: "email", loggedByLabel: "Office" } as never);
    await db.insert(schema.auditLog).values({ actorLabel: "A. Knowles", action: "member.profile_updated", subjectId: personId, subjectLabel: "Sam Sentinel" });

    // What they have done with the Society's events, one of each kind.
    const [conf, shop, talk, run] = await db
      .insert(schema.events)
      .values([
        { slug: "d1-conf", title: "Annual Conference", category: "conference", startsAt: new Date(Date.now() + 60 * 86_400_000) },
        { slug: "d1-shop", title: "Spring Workshop", category: "workshop", startsAt: new Date("2025-03-01T09:00:00Z") },
        { slug: "d1-talk", title: "Autumn Lecture", category: "workshop", startsAt: new Date("2025-10-01T09:00:00Z") },
        { slug: "d1-run", title: "Summer School", category: "workshop", startsAt: new Date("2025-07-01T09:00:00Z") },
      ] as never)
      .returning({ id: schema.events.id });
    await db.insert(schema.eventTickets).values([
      { eventId: conf!.id, memberId: personId },
      { eventId: shop!.id, memberId: personId, attended: true, attendedAt: new Date("2025-03-01T17:00:00Z") },
    ] as never);
    await db.insert(schema.eventPeople).values({ eventId: talk!.id, memberId: personId, role: "speaker" } as never);
    // Organised: the organisers list, which is what History reads.
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: run!.id, memberId: personId, position: 0 } as never);

    // And an article published.
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 37, number: 2, title: "Autumn", slug: "ea-37-2", publishedAt: new Date("2026-01-01T00:00:00Z") } as never).returning({ id: schema.journalIssues.id });
    const [article] = await db
      .insert(schema.journalArticles)
      .values({ title: "On sentinels", slug: "on-sentinels", access: "open", issueId: issue!.id, publishedAt: new Date("2026-01-01T00:00:00Z") } as never)
      .returning({ id: schema.journalArticles.id });
    const [author] = await db.insert(schema.journalAuthors).values({ name: "Sam Sentinel", memberId: personId } as never).returning({ id: schema.journalAuthors.id });
    await db.insert(schema.articleAuthors).values({ articleId: article!.id, authorId: author!.id, position: 0 } as never);
  });
  afterAll(async () => resetDb());

  // ── What the table says, computed from the table ──────────────────────────

  const grant = (role: string, cap: Capability) => (role in ACCESS ? ACCESS[role as StaffRole][cap] : "none");
  const readsWhole = (role: string, cap: Capability) => {
    const g = grant(role, cap);
    return typeof g === "string" && g !== "none";
  };

  /** Every field of the record whose row the role reads: all of the row's
   *  fields for a whole grant, the audience's fields for an audience grant. */
  function expectedFields(role: string): string[] {
    return (Object.entries(MEMBER_FIELD_ACCESS) as [MemberField, Capability][])
      .filter(([field, cap]) => {
        const g = grant(role, cap);
        if (typeof g === "string") return g !== "none";
        return g.scope === "audience" && AUDIENCE_FIELDS.has(field);
      })
      .map(([field]) => field)
      .sort();
  }
  /** The rows of the matrix the role reads, whole or in part, of those the
   *  record holds. A part a scope does not reach in this record is no group. */
  function expectedGroups(role: string): string[] {
    const fields = expectedFields(role);
    return [...new Set(Object.values(MEMBER_FIELD_ACCESS))].filter((cap) => grant(role, cap) !== "none" && fields.some((f) => MEMBER_FIELD_ACCESS[f as MemberField] === cap)).sort();
  }

  /** Which source a History row came from, by its id and chip. */
  function sourceOf(row: { id: string; group: string }): string {
    const prefix = row.id.split(":")[0]!;
    if (prefix === "contrib") return row.group === "cpd" ? "registration-fee" : "subscription";
    return ({ joined: "joined", event: "events", cpd: "ukcp-submissions", email: "emails", article: "journal", edited: "journal", audit: "changes" } as Record<string, string>)[prefix] ?? `unknown:${prefix}`;
  }
  /** The fixture's event rows, by kind: one booking, one attended, one talk,
   *  one organised. */
  const EVENT_KINDS = ["booked", "attended", "speaker", "host"];
  function expectedEventKinds(role: string): string[] {
    const g = grant(role, members.HISTORY_ACCESS.events);
    if (typeof g === "string") return g === "none" ? [] : EVENT_KINDS;
    if (g.scope === "audience") return EVENT_KINDS.filter((k) => members.ATTENDANCE_KINDS.has(k as never));
    return [];
  }
  function expectedSources(role: string): string[] {
    return (Object.keys(members.HISTORY_ACCESS) as (keyof typeof members.HISTORY_ACCESS)[])
      .filter((s) => (s === "events" ? expectedEventKinds(role).length > 0 : readsWhole(role, members.HISTORY_ACCESS[s])))
      .sort();
  }

  /** Every staff role and a member: a new role is a new column here. */
  const ROLES: string[] = [...STAFF_ROLES, "member"];
  const OPENS = ROLES.filter((r) => opensRecord({ role: r }));
  const CLOSED = ROLES.filter((r) => !opensRecord({ role: r }));

  it("has roles on both sides, or it proves nothing", () => {
    expect(OPENS.length).toBeGreaterThan(1);
    expect(CLOSED.length).toBeGreaterThan(1);
    // Every field and every source is read by somebody and withheld from somebody.
    expect(OPENS.some((r) => expectedFields(r).length < Object.keys(MEMBER_FIELD_ACCESS).length)).toBe(true);
  });

  // ── The record ────────────────────────────────────────────────────────────

  it("classifies every field: a superadmin's record is every field there is", async () => {
    const rec = (await members.getMemberForAdmin(actor("superadmin"), personId))!;
    expect(Object.keys(rec).sort()).toEqual(Object.keys(MEMBER_FIELD_ACCESS).sort());
  });

  it.each(OPENS)("%s: the record carries exactly the fields, and so the groups, its row of the table reads", async (role) => {
    const rec = (await members.getMemberForAdmin(actor(role), personId))!;
    expect(Object.keys(rec).sort()).toEqual(expectedFields(role));
    const groups = [...new Set(Object.keys(rec).map((f) => MEMBER_FIELD_ACCESS[f as MemberField]))].sort();
    expect(groups).toEqual(expectedGroups(role));
    // And a value behind a field it may not read is nowhere in what it is sent.
    const json = JSON.stringify(rec);
    for (const [field, value] of Object.entries(SENTINEL)) expect(json.includes(value), `${role}: ${field}`).toBe(expectedFields(role).includes(field));
    // Member or not is the first row's, for everyone who opens a record.
    expect(rec.member).toBe(true);
  });

  it.each(CLOSED)("%s: no record and no History", async (role) => {
    await expect(members.getMemberForAdmin(actor(role), personId)).rejects.toThrow(/access/i);
    await expect(members.getMemberHistory(actor(role), personId)).rejects.toThrow(/access/i);
  });

  // ── History ───────────────────────────────────────────────────────────────

  it.each(OPENS)("%s: History carries exactly the sources its row of the table reads", async (role) => {
    const rows = await members.getMemberHistory(actor(role), personId);
    expect([...new Set(rows.map(sourceOf))].sort()).toEqual(expectedSources(role));
    const kinds = rows.filter((r) => r.id.startsWith("event:")).map((r) => r.id.split(":")[1]!);
    expect(kinds.sort()).toEqual(expectedEventKinds(role).sort());
  });

  // ── The record's own reads ────────────────────────────────────────────────

  const allowed = async (p: Promise<unknown>) => p.then(() => true, (e: Error) => (/access/i.test(e.message) ? false : Promise.reject(e)));

  it.each(ROLES)("%s: email preferences, erasure requests and the free-year application follow their rows", async (role) => {
    expect(await allowed(emailPrefs.getMemberMarketing(actor(role), personId)), "email preferences").toBe(can({ role }, "person.comms", "read"));
    expect(await allowed(erasure.erasureRequestsFor(actor(role), personId)), "erasure requests").toBe(can({ role }, "person.records", "read"));
    expect(await allowed(freeYear.reviewApplication(actor(role), personId)), "free-year application").toBe(can({ role }, "person.membership", "read"));
    // An unpublished photo: the first row's.
    expect((await members.getMemberPhoto(actor(role), personId)) !== null, "photo").toBe(can({ role }, "person.basic", "read"));
    // Every kind of money, gifts and Gift Aid included, so both rows (the
    // Treasurer's, as well as People-write's).
    expect(await allowed(members.paymentsByMemberForAdmin(actor(role), personId)), "payments").toBe(can({ role }, "person.payments", "read") && can({ role }, "person.donations", "read"));
  });

  // ── The routes say the same ───────────────────────────────────────────────

  type Get = (ctx: unknown) => Promise<Response>;
  const ROUTES = {
    record: () => import("../../src/pages/api/members/[id].ts"),
    history: () => import("../../src/pages/api/members/[id]/history.ts"),
    "email-prefs": () => import("../../src/pages/api/members/[id]/email-prefs.ts"),
    "work-locations": () => import("../../src/pages/api/members/[id]/work-locations.ts"),
    "erasure-request": () => import("../../src/pages/api/members/[id]/erasure-request.ts"),
    payments: () => import("../../src/pages/api/members/[id]/payments.ts"),
  };
  const ask = async (path: keyof typeof ROUTES, role: string) => {
    const route = (await ROUTES[path]()) as unknown as { GET: Get };
    return route.GET({ params: { id: personId }, locals: { actor: actor(role) }, url: new URL("http://localhost/"), request: new Request("http://localhost/") });
  };

  it.each(ROLES)("%s: the routes answer as the services do", async (role) => {
    const record = await ask("record", role);
    expect(record.status, "record").toBe(opensRecord({ role }) ? 200 : 403);
    if (record.status === 200) expect(Object.keys(((await record.json()) as { member: object }).member).sort()).toEqual(expectedFields(role));
    expect((await ask("history", role)).status, "history").toBe(opensRecord({ role }) ? 200 : 403);
    expect((await ask("email-prefs", role)).status, "email preferences").toBe(can({ role }, "person.comms", "read") ? 200 : 403);
    expect((await ask("work-locations", role)).status, "work locations").toBe(can({ role }, "person.listing", "read") ? 200 : 403);
    expect((await ask("erasure-request", role)).status, "erasure requests").toBe(can({ role }, "person.records", "read") ? 200 : 403);
    expect((await ask("payments", role)).status, "payments").toBe(can({ role }, "person.payments", "read") && can({ role }, "person.donations", "read") ? 200 : 403);
  });

  // ── Writing: last, because it writes ──────────────────────────────────────

  it.each(ROLES)("%s: sets UKCP registered where its row says Edit, and the rest of the record only with People-write", async (role) => {
    const writes = roleCan({ role }, "people", "write");
    // `true` is what the person already holds, so the answers do not depend on
    // the order the roles run in.
    expect(await allowed(members.updateMember(actor(role), personId, { ukcpRegistered: true })), "UKCP registered").toBe(writes || can({ role }, "person.ukcp-status", "edit"));
    expect(await allowed(members.updateMember(actor(role), personId, { ukcpRegistered: true, phone: SENTINEL.phone })), "with another field").toBe(writes);
    expect(await allowed(members.updateMember(actor(role), personId, {})), "nothing named").toBe(writes);
  });

  it.each(ROLES)("%s: sets the UKCP register only with the UKCP file, People-write or not", async (role) => {
    // The Membership secretary writes the rest of a person and not this: the
    // register is the UKCP file's. Values the person already holds, so the
    // answers do not depend on the order the roles run in.
    const file = can({ role }, "person.ukcp-file", "edit");
    expect(await allowed(members.updateMember(actor(role), personId, { ukcpRound: "june" })), "round").toBe(file);
    expect(await allowed(members.updateMember(actor(role), personId, { ukcpFirstRegistered: null })), "first registered").toBe(file);
    expect(await allowed(members.updateMember(actor(role), personId, { ukcpRound: "june", phone: SENTINEL.phone })), "with another field").toBe(file && roleCan({ role }, "people", "write"));
  });

  it("the UKCP register takes a real day that has happened, and clears", async () => {
    const officer = actor("registration_officer");
    await expect(members.updateMember(officer, personId, { ukcpFirstRegistered: "2019-02-30" })).rejects.toThrow(/date/i);
    await expect(members.updateMember(officer, personId, { ukcpFirstRegistered: "2999-01-01" })).rejects.toThrow(/future/i);
    await expect(members.updateMember(officer, personId, { ukcpRound: "may" as never })).rejects.toThrow(/June or October/);
    const rec = await members.updateMember(officer, personId, { ukcpFirstRegistered: "2015-10-03", ukcpRound: "october" });
    expect([rec?.ukcpFirstRegistered, rec?.ukcpRound]).toEqual(["2015-10-03", "october"]);
    const cleared = await members.updateMember(officer, personId, { ukcpFirstRegistered: null, ukcpRound: "june" });
    expect([cleared?.ukcpFirstRegistered, cleared?.ukcpRound]).toEqual([null, "june"]);
  });

  it("the Registration officer's save changes the registration and nothing else", async () => {
    const officer = actor("registration_officer");
    const rec = await members.updateMember(officer, personId, { ukcpRegistered: false });
    expect(rec?.ukcpRegistered).toBe(false);
    expect(rec && "phone" in rec).toBe(false);
    const full = (await members.getMemberForAdmin(actor("superadmin"), personId))!;
    expect(full.ukcpRegistered).toBe(false);
    expect(full.phone).toBe(SENTINEL.phone);
    await members.updateMember(officer, personId, { ukcpRegistered: true });
  });
});
