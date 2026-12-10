import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const hasDb = await testDbAvailable();

// EVENTS' ORDINARY WRITES (services/mcp-events.ts, phase 2), through the real
// middleware as an agent reaches them: each one's effect read back, refused
// without the permission, a dry run that writes nothing, and the audit row
// naming the key and the person's ask.
describe.skipIf(!hasDb)("MCP events: ordinary writes (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  const JANE = "00000000-0000-0000-0000-00000000aa01";
  type Staff = typeof boss | typeof ed | typeof web;
  const ASK = "Sam asked me to tidy the seminar";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: boss.id, email: "boss@example.com", firstName: "Bo", lastName: "Ss" },
      { id: boss2.id, email: "boss2@example.com", firstName: "Bo", lastName: "Two" },
      { id: ed.id, email: "ed@example.com", firstName: "Ed", lastName: "Events" },
      { id: web.id, email: "web@example.com", firstName: "Wen", lastName: "Web" },
      { id: JANE, email: "jane@example.com", firstName: "Jane", lastName: "Member" },
    ]);
    await db.insert(schema.memberRoles).values([
      { memberId: boss.id, role: "superadmin" },
      { memberId: boss2.id, role: "superadmin" },
      { memberId: ed.id, role: "events_admin" },
      { memberId: web.id, role: "website_editor" },
    ]);
    await db.insert(schema.memberTwoFactor).values([boss, ed, web].map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  /** A key named "Claude", given everything the owner's role allows, with `grants` over it. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(boss2, who.id, true);
    const all: Record<string, string> = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: { ...all, ...grants } });
  };
  /** Everything the role allows, but Events at View only. */
  const READ_ONLY_GRANTS = { events: "read" };

  const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
  type ToolAnswer = { isError: boolean; text: string; json: () => Record<string, unknown> };
  async function call(secret: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text, json: () => JSON.parse(text) as Record<string, unknown> };
  }

  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  /** The one audit row of `action`, made with the key and carrying the ask. */
  const auditedViaKey = async (action: string) => {
    const rows = await audits(action);
    expect(rows, action).toHaveLength(1);
    expect(rows[0]!.actorLabel).toContain("via key Claude");
    expect(rows[0]!.detail).toMatchObject({ viaKey: "Claude", keyRequest: ASK });
  };
  const newEvent = async (values: Partial<typeof schema.events.$inferInsert> = {}) =>
    (
      await db
        .insert(schema.events)
        .values({ slug: `ev-${Math.random().toString(36).slice(2, 8)}`, title: "Spring Seminar", format: "online", startsAt: new Date("2020-03-13T10:00:00Z"), ...values })
        .returning()
    )[0]!;

  it("duplicates an event into a draft, never live; a dry run makes nothing", async () => {
    const made = await keyFor(ed);
    const ev = await newEvent({ published: true, startsAt: new Date("2027-03-13T10:00:00Z") });

    const dry = await call(made.secret, "duplicate_event", { event_id: ev.id, dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json()).toMatchObject({ dry_run: true, written: false, would_make_draft_titled: { untrusted_member_text: "Spring Seminar (copy)" } });
    expect(await db.select().from(schema.events)).toHaveLength(1);

    const out = await call(made.secret, "duplicate_event", { event_id: ev.id, request: ASK });
    expect(out.isError, out.text).toBe(false);
    const copyId = out.json().id as string;
    const [copy] = await db.select().from(schema.events).where(eq(schema.events.id, copyId));
    expect(copy).toMatchObject({ title: "Spring Seminar (copy)", published: false });
    await auditedViaKey("event.draft_created");
  });

  it("marks attendance on places of a past event, refused without Events at Edit or for another event's place", async () => {
    const made = await keyFor(ed);
    const ev = await newEvent();
    const other = await newEvent();
    const [a, b] = await db
      .insert(schema.eventTickets)
      .values([
        { eventId: ev.id, memberId: JANE, attendeeName: "Jane Member", attendeeEmail: "jane@example.com" },
        { eventId: ev.id, attendeeName: "Guest One", attendeeEmail: "guest@example.com" },
      ])
      .returning();
    const [elsewhere] = await db.insert(schema.eventTickets).values({ eventId: other.id, attendeeName: "Other", attendeeEmail: "o@example.com" }).returning();
    // Marked as not there, so the default for a past event (attended) is not in play.
    await db.update(schema.eventTickets).set({ attended: false, attendedAt: new Date() });

    const listed = await call(made.secret, "event_attendees", { event_id: ev.id, fields: ["ticket"] });
    expect((listed.json().attendees as { id: string }[]).map((r) => r.id).sort()).toEqual([a!.id, b!.id].sort());

    const dry = await call(made.secret, "mark_attendance", { event_id: ev.id, ticket_ids: [a!.id], attended: true, dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json().changes).toEqual([{ id: a!.id, from: false, to: true }]);
    expect((await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, a!.id)))[0]!.attended).toBe(false);

    expect((await call(made.secret, "mark_attendance", { event_id: ev.id, ticket_ids: [elsewhere!.id], attended: true })).isError).toBe(true);

    const out = await call(made.secret, "mark_attendance", { event_id: ev.id, ticket_ids: [a!.id, b!.id], attended: true, request: ASK });
    expect(out.isError, out.text).toBe(false);
    expect(out.json()).toMatchObject({ marked: 2, changed: 2 });
    expect((await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id))).every((t) => t.attended)).toBe(true);
    await auditedViaKey("event.attendance_marked");

    const viewer = await keyFor(ed, READ_ONLY_GRANTS);
    expect((await call(viewer.secret, "mark_attendance", { event_id: ev.id, ticket_ids: [a!.id], attended: false })).isError).toBe(true);
    const webKey = await keyFor(web);
    expect((await call(webKey.secret, "mark_attendance", { event_id: ev.id, ticket_ids: [a!.id], attended: false })).isError).toBe(true);
    expect((await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, a!.id)))[0]!.attended).toBe(true);
  });

  it("marks a programme person's attendance by member_ids, lists them in event_attendees, and refuses others", async () => {
    const made = await keyFor(ed);
    const ev = await newEvent({ published: true, cpdHours: 2 });
    const other = await newEvent();
    const host = "00000000-0000-0000-0000-00000000aa02";
    const booked = "00000000-0000-0000-0000-00000000aa03";
    await db.insert(schema.members).values([
      { id: host, email: "host@example.com", firstName: "Hazel", lastName: "Host" },
      { id: booked, email: "booked@example.com", firstName: "Bea", lastName: "Booked" },
    ]);
    await db.insert(schema.eventPeople).values([
      { eventId: ev.id, memberId: host, role: "host", isHost: true },
      { eventId: ev.id, memberId: booked, role: "host", isHost: true },
    ]);
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: booked, attendeeEmail: "booked@example.com", attended: false, attendedAt: new Date() });

    const listed = await call(made.secret, "event_attendees", { event_id: ev.id, fields: ["name"] });
    // Text a person could have typed comes back wrapped as data.
    const plain = (v: unknown): unknown => (v && typeof v === "object" && "untrusted_member_text" in v ? (v as { untrusted_member_text: unknown }).untrusted_member_text : v);
    const programme = (listed.json().programme as Record<string, unknown>[]).map((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, plain(v)]))) as { member_id: string; role: string; attended: boolean; certificate: string | null }[];
    expect(programme.find((p) => p.member_id === host)).toMatchObject({ role: "Host", attended: true, certificate: "due" });
    expect(programme.find((p) => p.member_id === booked)).toMatchObject({ attended: false, certificate: null });

    const off = await call(made.secret, "mark_attendance", { event_id: ev.id, member_ids: [host], attended: false, request: ASK });
    expect(off.isError, off.text).toBe(false);
    expect(off.json()).toMatchObject({ marked: 1, changed: 1 });
    expect((await db.select().from(schema.eventPeople).where(eq(schema.eventPeople.memberId, host)))[0]!.attended).toBe(false);

    expect((await call(made.secret, "mark_attendance", { event_id: other.id, member_ids: [host], attended: true })).isError).toBe(true);
    // Their own booked place decides: said so, not a silent no-op.
    const decided = await call(made.secret, "mark_attendance", { event_id: ev.id, member_ids: [booked], attended: true });
    expect(decided.isError).toBe(true);
    expect(decided.text).toMatch(/booked place decides/);
  });

  it("links a guest's proposal to the member with its address", async () => {
    const made = await keyFor(ed);
    const ev = await newEvent({ category: "conference", published: true, startsAt: new Date("2027-03-13T10:00:00Z") });
    const [form] = await db.insert(schema.forms).values({ title: "Call", section: "events" }).returning();
    const [sub] = await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning();
    const [p] = await db
      .insert(schema.eventProposals)
      .values({ eventId: ev.id, submissionId: sub!.id, guestName: "Jane", guestEmail: "jane@example.com", title: "A talk", summary: "About it", sessionKind: "talk" })
      .returning();

    const dry = await call(made.secret, "triage_proposal", { event_id: ev.id, proposal_id: p!.id, action: "link_to_member", dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json()).toMatchObject({ already_a_members: false, a_member_has_its_address: true });
    expect((await db.select().from(schema.eventProposals))[0]!.memberId).toBeNull();

    const viewer = await keyFor(ed, READ_ONLY_GRANTS);
    expect((await call(viewer.secret, "triage_proposal", { event_id: ev.id, proposal_id: p!.id, action: "link_to_member" })).isError).toBe(true);

    const out = await call(made.secret, "triage_proposal", { event_id: ev.id, proposal_id: p!.id, action: "link_to_member", request: ASK });
    expect(out.isError, out.text).toBe(false);
    expect((await db.select().from(schema.eventProposals))[0]!.memberId).toBe(JANE);
    await auditedViaKey("event.proposal_linked");
    // The guest's name and address the link clears stay on the trail.
    expect((await audits("event.proposal_linked"))[0]!.detail).toMatchObject({ guestName: "Jane", guestEmail: "jane@example.com" });
  });

  it("changes a draft event's proposal form, and refuses a live event's", async () => {
    const made = await keyFor(ed);
    const draft = await newEvent({ category: "conference", startsAt: new Date("2027-03-13T10:00:00Z") });
    const live = await newEvent({ category: "conference", published: true, startsAt: new Date("2027-03-13T10:00:00Z") });

    const dry = await call(made.secret, "proposal_form", { event_id: draft.id, action: "add", question: { kind: "short_text", label: "Your institution" }, dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json().form_now).toBeNull();
    expect(await db.select().from(schema.formQuestions)).toHaveLength(0);

    const add = (label: string) => call(made.secret, "proposal_form", { event_id: draft.id, action: "add", question: { kind: "short_text", label, required: true }, request: ASK });
    expect((await add("Your institution")).isError).toBe(false);
    const second = await add("Your field");
    expect(second.isError, second.text).toBe(false);
    const questions = (second.json().form as { questions: { id: string }[] }).questions;
    expect(questions).toHaveLength(2);

    const reordered = await call(made.secret, "proposal_form", { event_id: draft.id, action: "reorder", order: [questions[1]!.id, questions[0]!.id] });
    expect(reordered.isError, reordered.text).toBe(false);
    const changed = await call(made.secret, "proposal_form", { event_id: draft.id, action: "change", question_id: questions[0]!.id, question: { kind: "long_text", label: "Your institution, in full" } });
    expect(changed.isError, changed.text).toBe(false);
    const removed = await call(made.secret, "proposal_form", { event_id: draft.id, action: "remove", question_id: questions[1]!.id });
    expect(removed.isError, removed.text).toBe(false);
    const left = await db.select().from(schema.formQuestions);
    expect(left.map((q) => [q.label, q.kind])).toEqual([["Your institution, in full", "long_text"]]);

    const read = await call(made.secret, "get_event", { event_id: draft.id, sections: ["proposal_form"] });
    expect((read.json().proposal_form as { questions: unknown[] }).questions).toHaveLength(1);

    expect((await call(made.secret, "proposal_form", { event_id: live.id, action: "add", question: { kind: "short_text", label: "x" } })).isError).toBe(true);
    const viewer = await keyFor(ed, READ_ONLY_GRANTS);
    expect((await call(viewer.secret, "proposal_form", { event_id: draft.id, action: "add", question: { kind: "short_text", label: "x" } })).isError).toBe(true);
    const rows = await audits("event.proposal_form_changed");
    expect(rows).toHaveLength(5);
    expect(rows.filter((r) => (r.detail as { keyRequest?: string }).keyRequest === ASK)).toHaveLength(2);
  });
});
