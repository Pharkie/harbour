import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { can, conferencesOnly, figuresOnly, holdsRole, opensRecord, reaches, roleCan, rolesOf, STAFF_ROLES, type AccessLevel, type Capability, type Level, type StaffRole } from "../../src/lib/capabilities.js";
import { FOUND, homeOf, needOf, NOTHING, SERVICES, TABLE, type Need, type Needs } from "../unit/staff-actions-table.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * EVERY STAFF ACTION, AS EVERY ROLE (docs/staff-permissions.md §2.5, "Test it
 * so it cannot drift", item 4).
 *
 * ACTIONS names what each exported function in src/services that takes an
 * actor needs, in the agreed matrix's words: a capability and a level from
 * ACCESS (lib/capabilities.ts). The first test fails when a function is
 * missing from it, so a new action cannot arrive without somebody deciding
 * who may do it. The second runs every action as every role, through the
 * service, and asserts it is refused (`forbidden`) exactly where ACCESS says
 * so; the third does the same through the API route that calls it. Adding a
 * role to STAFF_ROLES adds a column to all three, not a test.
 *
 * "Not refused" is weaker than "succeeds": most calls here end in `not_found`
 * or `invalid` on a thin world, and what is asserted is the gate, not the
 * feature. The Conference organiser's events are decided by the event, not the
 * role: conference-organiser.integration.test.ts runs those on a conference
 * and a workshop.
 *
 * The table and the first test are in tests/unit (staff-actions-table.ts and
 * staff-actions-classified.test.ts): they need no database, so `--fast` runs them.
 */

type Verdict = "allow" | "refuse" | "scoped";
type Who = StaffRole | "member" | null;
const WHO: Who[] = [...STAFF_ROLES, "member", null];

/** What ACCESS says `who` gets from an action needing `needs`: refused by
 *  any gate, else decided by the event where one is scoped, else allowed. */
function verdict(who: Who, needs: Needs): Verdict {
  if (needs.includes(" or ")) {
    const either = needs.split(" or ").map((n) => verdictOf(who, n as Need));
    return either.includes("allow") ? "allow" : either.includes("scoped") ? "scoped" : "refuse";
  }
  const all = needs.split(" + ").map((n) => verdictOf(who, n as Need));
  return all.includes("refuse") ? "refuse" : all.includes("scoped") ? "scoped" : "allow";
}

function verdictOf(who: Who, need: Need): Verdict {
  const yes = (b: boolean): Verdict => (b ? "allow" : "refuse");
  const role = who === "member" ? null : who;
  // No committee appointments in this fixture. Only the superadmin fallback
  // can act. Notifications tests cover appointments and changes of holder.
  if (need === "notification holder") return yes(holdsRole(role, "superadmin"));
  if (need === "superadmin") return yes(holdsRole(role, "superadmin"));
  if (need === "staff") return yes(rolesOf(role).length > 0 && !figuresOnly(role));
  if (need === "record") return yes(opensRecord(role));
  const [cap, level] = need.split(" ") as [string, string];
  if (cap === "People") return yes(roleCan(role, "people", level as Level));
  if (cap === "event") return conferencesOnly(role) ? "scoped" : yes(can(role, "events", level as AccessLevel));
  if (level === "part") return yes(reaches(role, cap as Capability));
  return yes(can(role, cap as Capability, level as AccessLevel));
}

/** An old section gate's need: People by its covers, any other section as
 *  its one capability (SECTION_COVERS). */
const sectionNeed = (section: string, level: string): Need =>
  section === "people" ? `People ${level as Level}` : (`${section === "donations" ? "money" : section} ${level === "write" ? "edit" : "read"}` as Need);

describe.skipIf(!hasDb)("every staff action, as every role (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");

  const ids = Object.fromEntries(WHO.map((w, i) => [String(w), `00000000-0000-4000-8000-0000000fa${String(i).padStart(3, "0")}`]));
  const actorFor = (w: Who) => (w === null ? null : { id: ids[w]!, role: w });

  /** One of each record a gate reads before it answers: a workshop (so the
   *  organiser is refused on it), a booking, a reminder, a recording, a call
   *  for proposals with a question, a proposal and a scheduled call email, and
   *  a person with a work address. Built as the superadmin. */
  type World = Record<"eventId" | "ticketId" | "reminderId" | "recordingId" | "formId" | "questionId" | "proposalId" | "callId" | "memberId" | "workLocationId", string>;
  let world: World | null = null;
  async function arrange(): Promise<World> {
    const events = await import("../../src/services/events.js");
    const proposals = await import("../../src/services/event-proposals.js");
    const recordings = await import("../../src/services/event-recordings.js");
    const forms = await import("../../src/services/forms.js");
    const su = actorFor("superadmin");
    await db.insert(schema.members).values(WHO.filter((w) => w !== null).map((w) => ({ id: ids[w]!, email: `${w}@example.org`, firstName: "Staff", lastName: w! })));
    const [person] = await db.insert(schema.members).values({ email: "rhea.adebanjo@example.org", firstName: "Rhea", lastName: "Adebanjo" }).returning({ id: schema.members.id });
    const [place] = await db.insert(schema.memberWorkLocations).values({ memberId: person!.id, town: "Leeds" }).returning({ id: schema.memberWorkLocations.id });
    const { id: eventId } = await events.createEvent(su, { title: "Spring Workshop", category: "workshop", startsAtLocal: "2027-05-01T10:00" } as never);
    await db.update(schema.events).set({ published: true, startsAt: new Date(Date.now() + 60 * 86_400_000) }).where(drizzle.eq(schema.events.id, eventId));
    const [ticket] = await db.insert(schema.eventTickets).values({ eventId, memberId: person!.id, ticketType: "Free" }).returning({ id: schema.eventTickets.id });
    const [reminder] = await db.select({ id: schema.eventReminders.id }).from(schema.eventReminders).where(drizzle.eq(schema.eventReminders.eventId, eventId)).limit(1);
    const recording = await recordings.addRecording(su, eventId, { label: "Keynote", url: "https://example.org/keynote", visibility: "members" });
    const { formId } = await proposals.ensureEventProposalForm(su, eventId);
    const built = await forms.addQuestion(su, formId, { kind: "short_text", label: "Your institution", required: false });
    await proposals.setProposalsCloseOn(su, eventId, new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10));
    const entries: Record<string, string[]> = { title: ["On silence"], summary: ["A summary."], sessionKind: ["talk"], name: ["Rhea Adebanjo"], email: ["rhea.adebanjo@example.org"] };
    const submitted = await proposals.submitProposal({ eventId, actor: null, getAll: (n) => entries[n] ?? [] });
    if (!submitted.ok) throw new Error(JSON.stringify(submitted));
    const [call] = await db
      .insert(schema.eventProposalCalls)
      .values({ eventId, kind: "call", offsetDays: 7, sendAt: new Date(Date.now() + 3 * 86_400_000) })
      .returning({ id: schema.eventProposalCalls.id });
    return {
      eventId,
      ticketId: ticket!.id,
      reminderId: reminder!.id,
      recordingId: recording.id,
      formId,
      questionId: built.questions[0]!.id,
      proposalId: submitted.proposalId,
      callId: call!.id,
      memberId: person!.id,
      workLocationId: place!.id,
    };
  }

  /** Whether an allowed call took a record of the world away. */
  async function damaged(w: World): Promise<boolean> {
    const t = schema;
    const rows = await Promise.all(
      (
        [
          [t.events, w.eventId],
          [t.eventTickets, w.ticketId],
          [t.eventReminders, w.reminderId],
          [t.eventRecordings, w.recordingId],
          [t.forms, w.formId],
          [t.formQuestions, w.questionId],
          [t.eventProposals, w.proposalId],
          [t.eventProposalCalls, w.callId],
          [t.members, w.memberId],
          [t.memberWorkLocations, w.workLocationId],
        ] as const
      ).map(([table, id]) => db.$count(table, drizzle.eq(table.id, id))),
    );
    return rows.some((n) => n === 0);
  }

  /** A parameter's value: the world's record where the name says which, else
   *  something of its type that names nothing. */
  const ALIAS: Record<string, keyof World> = { fromEventId: "eventId", toEventId: "eventId", fromFormId: "formId", locationId: "workLocationId" };
  const ID_IS: Record<string, keyof World> = { events: "eventId", "cpd-certificates": "eventId", "work-locations": "workLocationId" };
  const idOf = (file: string): keyof World | undefined => ID_IS[file] ?? (file.startsWith("event-") ? "eventId" : undefined);
  function argFor(file: string, param: string): unknown {
    const [name, type = ""] = param.split(/\??:\s*/, 2) as [string, string?];
    if (/\s=\s/.test(param) || /^\w+\?:/.test(param)) return undefined;
    const key = name === "id" ? idOf(file) : (ALIAS[name] ?? name);
    if (key && key in world!) return world![key as keyof World];
    if (/\[\]$|^readonly |^Array</.test(type)) return [NOTHING];
    if (/^number\b/.test(type)) return 1;
    if (/^boolean\b/.test(type)) return false;
    if (/^Date\b/.test(type)) return new Date();
    if (/^Uint8Array\b/.test(type)) return new Uint8Array([37, 80, 68, 70]);
    if (/^FormData\b/.test(type)) return new FormData();
    if (/^string\b|^"/.test(type)) return NOTHING;
    return {};
  }

  /** The outcome of one call: "ok", or the ServiceError code, or "threw". */
  async function outcome(run: () => unknown): Promise<string> {
    try {
      await run();
      return "ok";
    } catch (e) {
      return (e as { code?: string })?.code ?? "threw";
    }
  }

  /** The roles `answer` refuses first: an allowed call may change the world. */
  const inOrder = (answer: (who: Who) => Verdict | null) => [...WHO].sort((a, b) => Number(answer(a) === "allow") - Number(answer(b) === "allow"));

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
  });
  beforeEach(async () => {
    if (world && !(await damaged(world))) return;
    await resetDb();
    world = await arrange();
  });
  afterAll(async () => resetDb());

  const RUN = [...TABLE].filter(([, e]) => !["self", "none"].includes(needOf(e)));

  it.each(RUN)("%s: refused exactly where ACCESS says", async (name, entry) => {
    const [file, fn] = name.split(/\.(?=[^.]+$)/) as [string, string];
    const mod = (await import(join(SERVICES, `${file}.ts`))) as Record<string, (...a: unknown[]) => unknown>;
    const args = Array.isArray(entry) ? entry.slice(1) : FOUND.get(name)!.slice(1).map((p) => argFor(file, p));
    const needs = needOf(entry);
    const wrong: string[] = [];
    for (const who of inOrder((w) => verdict(w, needs))) {
      const expected = verdict(who, needs);
      if (expected === "scoped") continue;
      const got = await outcome(() => mod[fn]!(actorFor(who), ...args));
      if ((got === "forbidden") !== (expected === "refuse")) wrong.push(`${String(who)}: ${got}, expected ${expected}`);
    }
    expect(wrong).toEqual([]);
  });

  // ── The same, through the API route that calls it ─────────────────────────

  const API = join(import.meta.dirname, "../../src/pages/api");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
  /** Where what a route calls needs more than its action says: the picture
   *  library is opened by section. */
  const ROUTE_NEEDS: Record<string, Needs[]> = { "GET events/images": ["events part"], "POST events/images": ["events part"], "PATCH events/images": ["events part"] };
  /**
   * Every handler in src/pages/api that calls a staff action, with the needs of
   * what it calls in order: the actions it imports from src/services, and any
   * gate it asks itself. A handler calling a member's own action (`self`) acts
   * on the signed-in person and is not a staff route.
   */
  const ROUTES = files(API).flatMap((path) => {
    const src = readFileSync(path, "utf8");
    const local = new Map<string, string>();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(?:\.\.\/)+services\/([\w-]+)\.js"/g))
      for (const part of m[1]!.split(",")) {
        const [orig, as] = part.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/);
        if (orig) local.set(as ?? orig, homeOf(m[2]!, orig));
      }
    const heads = [...src.matchAll(/^export (?:const|async function) (GET|POST|PUT|PATCH|DELETE|ALL)\b/gm)];
    return heads.flatMap((h, i) => {
      const name = `${h[1]} ${path.slice(API.length + 1).replace(/\.ts$/, "")}`;
      const block = src.slice(h.index, heads[i + 1]?.index);
      const called = [...block.matchAll(/\b(\w+)\(/g)].map((c) => TABLE.get(local.get(c[1]!) ?? "")).filter((e) => e !== undefined);
      if (called.some((e) => needOf(e) === "self")) return [];
      const needs: Needs[] = called.map(needOf).filter((n) => n !== "none");
      for (const g of block.matchAll(/assertSection\([\w.]+, "(\w+)", "(\w+)"\)/g)) needs.unshift(sectionNeed(g[1]!, g[2]!));
      for (const g of block.matchAll(/assertCan\([\w.]+, "([\w.-]+)", "(\w+)"\)/g)) needs.unshift(`${g[1]} ${g[2]}` as Need);
      const all = ROUTE_NEEDS[name] ?? needs;
      return all.length ? [[name, { path, method: h[1]!, needs: all }] as const] : [];
    });
  });

  /** A path's params: the world's record where the name says which. */
  const PATH_ID: Record<string, keyof World> = { events: "eventId", forms: "formId", members: "memberId", bookings: "ticketId" };
  function paramsFor(path: string): Record<string, string> {
    const rel = path.slice(API.length + 1);
    const out: Record<string, string> = {};
    for (const [, n] of rel.matchAll(/\[(\w+)\]/g)) {
      if (n === "key") out.key = "membership-breakdown";
      else out[n!] = world![(n === "id" ? PATH_ID[rel.split("/")[0]!] : (ALIAS[n!] ?? n)) as keyof World] ?? NOTHING;
    }
    return out;
  }

  async function status(r: (typeof ROUTES)[number][1], who: Who): Promise<number> {
    const handler = ((await import(r.path)) as Record<string, (ctx: unknown) => Promise<Response>>)[r.method]!;
    const url = new URL("http://localhost/api/x");
    const body = r.method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json", origin: "http://localhost" } };
    const ctx = {
      params: paramsFor(r.path),
      url,
      request: new Request(url, { method: r.method, ...body }),
      locals: { actor: actorFor(who) },
      cookies: { get: () => undefined, has: () => false, set: () => {}, delete: () => {} },
      redirect: (to: string, s = 302) => new Response(null, { status: s, headers: { location: to } }),
      clientAddress: "127.0.0.1",
      site: url,
    };
    let code = 500;
    await outcome(async () => {
      code = (await handler(ctx)).status;
    });
    return code;
  }

  /**
   * 403 for a role any gate refuses; never 403 for one every gate allows. A
   * route may refuse an empty request (400, 404) before it asks anybody: then
   * every role gets that answer, which leaks nothing, and the service check
   * above is what covers its action.
   */
  it("finds the staff routes", () => expect(ROUTES.length).toBeGreaterThan(250));

  it.each(ROUTES)("%s: 403 exactly where what it calls is refused", async (_name, r) => {
    // Refused by the first gate it asks, or allowed by every one; a route
    // refused only further in may not get there, as with a condition.
    const answer = (who: Who): Verdict | null => {
      const all = r.needs.map((n) => verdict(who, n));
      return all[0] === "refuse" ? "refuse" : all.every((v) => v === "allow") ? "allow" : null;
    };
    const wrong: string[] = [];
    let unasked: number | undefined;
    for (const who of inOrder(answer)) {
      const expected = answer(who);
      if (!expected) continue;
      const got = await status(r, who);
      if (expected === "allow") {
        if (got === 403) wrong.push(`${String(who)}: 403, expected allow`);
        unasked ??= got;
      } else if (got !== 403) wrong.push(`${String(who)}: ${got}, expected refuse`);
    }
    // A refusal that was really the request's shape, answered the same to an
    // allowed role, is not a wrong answer.
    expect(wrong.filter((w) => !(unasked !== undefined && unasked >= 400 && w.endsWith(`: ${unasked}, expected refuse`)))).toEqual([]);
  });
});
