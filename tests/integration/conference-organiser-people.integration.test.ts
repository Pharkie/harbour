import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch first.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-conf-org-people-"));

const hasDb = await testDbAvailable();

/**
 * WHAT A CONFERENCE ORGANISER CAN READ ABOUT A PERSON (docs/staff-permissions.md,
 * the organiser's row of the agreed matrix).
 *
 * No People tab. Its people are the conference's own (attendees, speakers and
 * hosts, proposers), and a picker gives name, email and member or not.
 * 🛑 THIS FILE ASKS EVERY ROUTE, NOT A LIST OF THEM. One person is filled with
 * a value in every kind of information the organiser must not read (address,
 * phone, legal name, listing, UKCP number, staff note, an email's subject,
 * payments, a donation and its Gift Aid address, an erasure request, a booking
 * on another kind of event), and is then everywhere the organiser legitimately
 * meets people: booked on the conference, linked as its speaker, set as its
 * organiser. Then every GET under src/pages/api is called as the organiser,
 * and every answer it is given is searched for those values. A new route is in
 * the sweep the day it is written.
 *
 * Access needs are the one value allowed through, and only on the attendee
 * list of their own conference (the matrix's note 1: passed to the venue).
 */
describe.skipIf(!hasDb)("Conference organiser: nothing about a person beyond its row (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let events: typeof import("../../src/services/events.js");
  let proposals: typeof import("../../src/services/event-proposals.js");
  let reportsLib: typeof import("../../src/lib/reports.js");

  const admin = { id: "00000000-0000-0000-0000-00000000c1a1", role: "events_admin" as const };
  const org = { id: "00000000-0000-0000-0000-00000000c1a2", role: "conference_organiser" as const };

  /** Values the organiser must never be handed, by the kind of information. */
  const FORBIDDEN: Record<string, string> = {
    "home address": "17 Sentinel Row",
    "address line 2": "Sentinel Wing",
    town: "Sentinelford",
    postcode: "SE1 9ZK",
    phone: "07700 900471",
    "legal name": "Legalia Sentineller",
    "listing bio": "SENTINEL-LISTING-BIO",
    "listing work email": "work-sentinel@example.org",
    "UKCP number": "UKCP-SENTINEL-4471",
    "staff note": "SENTINEL-STAFF-NOTE",
    "an email sent to them": "SENTINEL-EMAIL-SUBJECT",
    "membership payment (pennies)": "38291",
    "membership payment (pounds)": "382.91",
    "donation (pennies)": "45671",
    "donation (pounds)": "456.71",
    "Gift Aid address": "SENTINEL-GIFTAID-ADDRESS",
    "erasure request": "SENTINEL-ERASURE-LABEL",
    "tier name": "Sentinel Fellowship",
    "another kind of event": "Sentinel Spring Workshop",
  };
  const ACCESS_NEEDS = "SENTINEL-ACCESS-NEEDS";
  /** Where access needs may reach the organiser: its conference's attendees. */
  const ACCESS_NEEDS_ALLOWED = new Set(["GET events/[id]/attendees", "POST events/[id]/attendees/export"]);
  /**
   * 🛑 THE ONE PRIVATE DETAIL AN EVENTS ROLE IS HANDED, AND WHY. A CPD
   * certificate prints the name UKCP holds, the legal name where one differs
   * (§76), and the issuing screen names it BEFORE the certificate goes out,
   * because a former name on a PDF already sent cannot be taken back
   * (services/cpd-certificates.ts). The matrix's row 3 gives the Events roles
   * no private details; this is the exception it does not yet state, and it
   * is the Events admin's today as much as the organiser's. Named here so it
   * is a decision on the page rather than a gap in the sweep.
   */
  const LEGAL_NAME_ALLOWED = new Set(["GET events/[id]/cpd-certificates"]);

  let sentinelId: string;
  let conf: { eventId: string; proposalId: string; formId: string };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    events = await import("../../src/services/events.js");
    proposals = await import("../../src/services/event-proposals.js");
    reportsLib = await import("../../src/lib/reports.js");

    await resetDb();
    await db.insert(schema.members).values([
      { id: admin.id, email: "events@example.org", firstName: "Eve", lastName: "Events" },
      { id: org.id, email: "connie@example.org", firstName: "Connie", lastName: "Farrow", fullName: "Connie Farrow" },
    ]);

    // ONE PERSON WITH EVERYTHING.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "sentinel", name: FORBIDDEN["tier name"]!, pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [sam] = await db
      .insert(schema.members)
      .values({
        email: "sam.sentinel@example.org",
        firstName: "Sam",
        lastName: "Sentinel",
        fullName: "Sam Sentinel",
        legalName: FORBIDDEN["legal name"],
        address: FORBIDDEN["home address"],
        addressLine2: FORBIDDEN["address line 2"],
        town: FORBIDDEN.town,
        postcode: FORBIDDEN.postcode,
        phone: FORBIDDEN.phone,
        bio: FORBIDDEN["listing bio"],
        workEmail: FORBIDDEN["listing work email"],
        ukcpNumber: FORBIDDEN["UKCP number"],
        accessNeeds: ACCESS_NEEDS,
      } as never)
      .returning({ id: schema.members.id });
    sentinelId = sam!.id;
    await db.insert(schema.memberships).values({ memberId: sentinelId, tierId: tier!.id, status: "active" } as never);
    await db.insert(schema.memberNotes).values({ memberId: sentinelId, author: "Office", body: FORBIDDEN["staff note"]! });
    await db.insert(schema.memberCommunications).values({ memberId: sentinelId, subject: FORBIDDEN["an email sent to them"]! } as never);
    await db.insert(schema.contributions).values({ memberId: sentinelId, type: "subscription", amountPennies: 38291, status: "succeeded" } as never);
    const [gift] = await db.insert(schema.contributions).values({ memberId: sentinelId, type: "donation", amountPennies: 45671, status: "succeeded" } as never).returning({ id: schema.contributions.id });
    await db.insert(schema.giftAidDeclarations).values({ contributionId: gift!.id, memberId: sentinelId, declarantName: "Sam Sentinel", declarantAddress: FORBIDDEN["Gift Aid address"]! } as never);
    await db.insert(schema.erasureRequests).values({ memberId: sentinelId, personLabel: FORBIDDEN["erasure request"]!, receivedAt: new Date(), dueAt: new Date(Date.now() + 30 * 86_400_000), arrivedVia: "email", loggedByLabel: "Office" } as never);

    // The conference, where the organiser meets Sam three ways.
    const { id: eventId } = await events.createEvent(admin, { title: "Annual Conference 2027", category: "conference", startsAtLocal: "2027-06-01T10:00" } as never);
    await db.update(schema.events).set({ published: true, startsAt: new Date(Date.now() + 60 * 86_400_000) }).where(drizzle.eq(schema.events.id, eventId));
    // The organiser list the record reads.
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId, memberId: sentinelId, position: 0 });
    // The booker's own seat (attendee_email set) is the one that carries the
    // record's access needs (services/event-attendees.ts).
    await db.insert(schema.eventTickets).values({ eventId, memberId: sentinelId, ticketType: "Free", attendeeEmail: "sam.sentinel@example.org" } as never);
    const { formId } = await proposals.ensureEventProposalForm(admin, eventId);
    const forms = await import("../../src/services/forms.js");
    await forms.addQuestion(admin, formId, { kind: "short_text", label: "Your institution", required: false });
    const { londonDayKey } = await import("../../src/lib/format.js");
    await proposals.setProposalsCloseOn(admin, eventId, londonDayKey(new Date(Date.now() + 7 * 86_400_000)));
    const entries: Record<string, string[]> = { title: ["On silence"], summary: ["A summary."], sessionKind: ["talk"], name: ["Sam Sentinel"], email: ["sam.sentinel@example.org"] };
    const submitted = await proposals.submitProposal({ eventId, actor: null, getAll: (n) => entries[n] ?? [] });
    if (!submitted.ok) throw new Error(JSON.stringify(submitted));
    conf = { eventId, proposalId: submitted.proposalId, formId };

    // And a workshop Sam booked, which is not the organiser's to see.
    const { id: workshopId } = await events.createEvent(admin, { title: FORBIDDEN["another kind of event"]!, category: "workshop", startsAtLocal: "2027-05-01T10:00" } as never);
    await db.insert(schema.eventTickets).values({ eventId: workshopId, memberId: sentinelId, ticketType: "Free" });
  });
  afterAll(async () => resetDb());

  // ── Every route, as the organiser ─────────────────────────────────────────

  const API = join(import.meta.dirname, "../../src/pages/api");
  function routeFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? routeFiles(p) : p.endsWith(".ts") ? [p] : [];
    });
  }
  /** Not a staff read at all: a third party's callback, the sign-in provider,
   *  an ORCID round trip. */
  const NOT_STAFF_READS = [/^ext\//, /^oidc\//, /^orcid\//];

  /** Fill a route's params: the conference where the path is an event's, Sam
   *  where it is a person's, a nonsense value otherwise (a 404 leaks nothing). */
  function paramsFor(path: string): Record<string, string>[] {
    const names = [...path.matchAll(/\[(\w+)\]/g)].map((m) => m[1]!);
    if (path.startsWith("reports/[key]")) return Object.keys(reportsLib.REPORTS).map((key) => ({ key }));
    const one: Record<string, string> = {};
    for (const n of names) {
      if (n === "id") one.id = path.startsWith("events/") ? conf.eventId : path.startsWith("forms/") ? conf.formId : sentinelId;
      else if (n === "eventId") one.eventId = conf.eventId;
      else if (n === "memberId") one.memberId = sentinelId;
      else if (n === "proposalId") one.proposalId = conf.proposalId;
      else if (n === "year") one.year = "2026";
      else one[n] = "x";
    }
    return [one];
  }

  type Answer = { route: string; status: number; body: string };
  async function call(method: "GET" | "POST", path: string, params: Record<string, string>, body?: unknown): Promise<Answer> {
    const mod = (await import(join(API, path))) as Record<string, unknown>;
    const handler = (mod[method] ?? mod.ALL) as ((ctx: unknown) => Promise<Response>) | undefined;
    // A report's key rides on its route: the organiser opens exactly one.
    const route = `${method} ${path.replace(/\.ts$/, "").replace(/\/index$/, "")}${params.key && path.startsWith("reports/[key]") ? ` ${params.key}` : ""}`;
    if (!handler) return { route, status: 405, body: "" };
    const url = new URL(`http://localhost/api/x?q=sentinel&category=event-reminders&format=csv`);
    const request = new Request(url, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json", origin: "http://localhost" } } : {}) });
    const ctx = {
      params,
      url,
      request,
      locals: { actor: org },
      cookies: { get: () => undefined, has: () => false, set: () => {}, delete: () => {} },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      clientAddress: "127.0.0.1",
      site: url,
    };
    try {
      const res = await Promise.race([handler(ctx), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 15_000))]);
      return { route, status: res.status, body: res.status === 200 ? await res.text() : "" };
    } catch {
      return { route, status: 500, body: "" };
    }
  }

  let answers: Answer[] = [];
  const reached = () => answers.filter((a) => a.status === 200).map((a) => a.route);

  it("asks every GET route as the organiser", { timeout: 180_000 }, async () => {
    const files = routeFiles(API)
      .map((f) => relative(API, f))
      .filter((p) => !NOT_STAFF_READS.some((re) => re.test(p)))
      .filter((p) => /export (const|async function) (GET|ALL)\b/.test(readFileSync(join(API, p), "utf8")));
    expect(files.length).toBeGreaterThan(100);
    answers = [];
    for (const path of files) for (const params of paramsFor(path)) answers.push(await call("GET", path, params));
    // And the POSTs that answer with people: the exports.
    const ev = { id: conf.eventId };
    answers.push(await call("POST", "exports/people.ts", {}, {}));
    answers.push(await call("POST", "exports/database.ts", {}, {}));
    answers.push(await call("POST", "events/[id]/attendees/export.ts", ev, {}));
    answers.push(await call("POST", "events/[id]/proposals/export.ts", ev, {}));
  });

  it("reaches its conference, the lookup and its own tools", () => {
    // The sweep is only as good as what it reached: if the fixture broke, the
    // organiser would be refused everywhere and every search below would pass.
    expect(reached()).toEqual(
      expect.arrayContaining([
        "GET events",
        "GET events/[id]",
        "GET events/[id]/attendees",
        "GET events/[id]/money",
        "GET events/[id]/proposals",
        "GET events/[id]/proposals/[proposalId]",
        "GET events/[id]/messages/speakers",
        "GET people/lookup",
        "POST events/[id]/attendees/export",
      ]),
    );
  });

  it("reaches nothing of People: no list, record, map, History, audiences, report or export", () => {
    // `reports/` stands outside the `\b`: a boundary after a slash needs a word
    // character next, and every report route goes on with `[key]`.
    const people = reached().filter((r) => /^(GET|POST) ((members|exports|donations|membership-tiers|communications|accreditation\/queue)\b|reports\/)/.test(r));
    // Its one report is the conference counts, which name no person.
    expect(people).toEqual(["GET reports/[key] conference-tickets"]);
    const index = answers.find((a) => a.route === "GET reports");
    expect(index?.status).toBe(200);
    const body = JSON.parse(index!.body) as { reports: { key: string }[]; external: unknown[] };
    expect([body.reports.map((r) => r.key), body.external]).toEqual([["conference-tickets"], []]);
  });

  it.each(Object.entries(FORBIDDEN))("is never handed %s", (kind, value) => {
    expect(answers.length).toBeGreaterThan(100);
    const leaks = answers.filter((a) => a.body.includes(value)).map((a) => a.route);
    expect(leaks.filter((r) => !(kind === "legal name" && LEGAL_NAME_ALLOWED.has(r)))).toEqual([]);
  });

  it("is handed access needs only on its conference's attendee list", () => {
    const where = answers.filter((a) => a.body.includes(ACCESS_NEEDS)).map((a) => a.route);
    expect(where.filter((r) => !ACCESS_NEEDS_ALLOWED.has(r))).toEqual([]);
    // And it is there: the venue needs it.
    expect(where).toContain("GET events/[id]/attendees");
  });

  it("finds Sam as a picker does: name, email, member or not", () => {
    const answer = answers.find((a) => a.route === "GET people/lookup" && a.status === 200);
    expect(JSON.parse(answer!.body)).toEqual({ people: [{ id: sentinelId, name: "Sam Sentinel", email: "sam.sentinel@example.org", member: true }], total: 1 });
  });
});
