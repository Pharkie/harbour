import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The superadmins' alerts, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

const hasDb = await testDbAvailable();

// THE COMMITTEE'S CHANGES THROUGH A KEY (services/agent-committee.ts), through
// the real middleware as an agent reaches it: People at Edit as on the
// screen, each change run at once and recorded for the key's owner, and
// deleting a post Harbour's alone.
describe.skipIf(!hasDb)("MCP committee writes (integration)", () => {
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
  const sec = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const CHAIR = "00000000-0000-0000-0000-00000000c4a1";
  const AISHA = "00000000-0000-0000-0000-00000000a15a";
  type Staff = typeof boss | typeof sec | typeof ed;
  let chairPost: string;
  let journalPost: string;
  let chairAppt: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, sec, ed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: CHAIR, email: "chair@example.com", firstName: "Malcolm", lastName: "Hendry" },
      { id: AISHA, email: "aisha@example.com", firstName: "Aisha", lastName: "Khan" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const [chair, journal] = await db
      .insert(schema.committeePositions)
      .values([
        { title: "Chair", grouping: "exec", mailbox: "chair@example.org", position: 0 },
        { title: "Journal", grouping: "subcommittee", position: 1 },
      ])
      .returning({ id: schema.committeePositions.id });
    chairPost = chair!.id;
    journalPost = journal!.id;
    const [appt] = await db.insert(schema.committeeAppointments).values({ positionId: chairPost, memberId: CHAIR, termStart: "2023-01-01", termEnd: "2026-12-31" }).returning();
    chairAppt = appt!.id;
  });

  /** A key named "Claude", given everything the owner's role allows, or `grants`. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(who.id === boss.id ? sec : boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: grants ?? all });
  };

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
  const appointments = async () => db.select().from(schema.committeeAppointments);
  const recorded = async (tool: string) => db.select().from(schema.agentChanges).where(eq(schema.agentChanges.tool, tool));

  it("appoints at once, audited via the key and recorded for its owner with the request", async () => {
    const made = await keyFor(sec);
    const done = await call(made.secret, "appoint_to_committee", { post_id: chairPost, person_id: AISHA, term_start: "2026-11-01", request: "Make Aisha chair from November" });
    expect(done.isError, done.text).toBe(false);
    expect(done.json()).toMatchObject({ appointed: true });
    expect((await appointments()).find((a) => a.memberId === AISHA)).toMatchObject({ positionId: chairPost, termStart: "2026-11-01", termEnd: null });
    expect((await audits("committee.appointed"))[0]!.actorLabel).toContain("via key Claude");
    expect(await recorded("appoint_to_committee")).toMatchObject([{ kind: "change", ownerId: sec.id, request: "Make Aisha chair from November" }]);
  });

  it("dry-runs an appointment: the checks made, nothing written", async () => {
    const made = await keyFor(sec);
    const dry = await call(made.secret, "appoint_to_committee", { post_id: journalPost, person_id: AISHA, dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json()).toMatchObject({ dry_run: true, written: false });
    expect(await appointments()).toHaveLength(1);
    expect(await recorded("appoint_to_committee")).toEqual([]);
  });

  it("changes a term, ends an appointment, and adds and changes a post at once", async () => {
    const made = await keyFor(sec);
    expect((await call(made.secret, "appoint_to_committee", { appointment_id: chairAppt, term_end: "2027-12-31" })).isError).toBe(false);
    expect((await appointments())[0]!.termEnd).toBe("2027-12-31");
    const added = await call(made.secret, "committee_posts", { act: "add", title: "Treasurer", mailbox: "treasurer@example.org" });
    expect(added.isError, added.text).toBe(false);
    const [post] = await db.select().from(schema.committeePositions).where(eq(schema.committeePositions.title, "Treasurer"));
    expect(post).toMatchObject({ grouping: "exec", active: true, mailbox: "treasurer@example.org" });
    expect((await call(made.secret, "committee_posts", { act: "change", post_id: chairPost, kind: "subcommittee" })).isError).toBe(false);
    expect((await db.select().from(schema.committeePositions).where(eq(schema.committeePositions.id, chairPost)))[0]!.grouping).toBe("subcommittee");
    expect((await call(made.secret, "end_committee_appointment", { appointment_id: chairAppt })).isError).toBe(false);
    expect(await appointments()).toHaveLength(0);
    expect((await audits("committee.appointment_ended"))[0]!.actorLabel).toContain("via key Claude");
  });

  it("keeps deleting a post to Harbour, in one line naming where, and deletes nothing", async () => {
    const made = await keyFor(sec);
    const refused = await call(made.secret, "committee_posts", { act: "delete", post_id: chairPost });
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe("Harbour keeps this to itself: an agent can't delete a committee post. Do it in Harbour, signed in: People, Committee.");
    expect(await db.select().from(schema.committeePositions).where(eq(schema.committeePositions.id, chairPost))).toHaveLength(1);
    expect(await recorded("committee_posts")).toMatchObject([{ kind: "refused", line: refused.text }]);
  });

  it("refuses a key whose owner's role has no People at Edit, and a key with People at View, before it runs", async () => {
    const noRole = await keyFor(ed);
    expect((await call(noRole.secret, "appoint_to_committee", { post_id: chairPost, person_id: AISHA })).isError).toBe(true);
    const viewOnly = await keyFor(sec, { "person.basic": "read" });
    expect((await call(viewOnly.secret, "end_committee_appointment", { appointment_id: chairAppt })).isError).toBe(true);
    expect((await call(viewOnly.secret, "committee_posts", { act: "add", title: "Treasurer" })).isError).toBe(true);
    expect(await appointments()).toHaveLength(1);
  });

  it("refuses an appointment they already hold, and a person not in Harbour, before it runs", async () => {
    const made = await keyFor(sec);
    expect((await call(made.secret, "appoint_to_committee", { post_id: chairPost, person_id: CHAIR })).text).toContain("already hold");
    expect((await call(made.secret, "appoint_to_committee", { post_id: chairPost, person_id: "00000000-0000-0000-0000-00000000dead" })).isError).toBe(true);
  });

  it("refuses, before it runs, a title or mailbox with a hidden character", async () => {
    const made = await keyFor(sec);
    const bidi = await call(made.secret, "committee_posts", { act: "add", title: "Treas\u202Eurer" });
    expect(bidi.text).toContain("hidden character");
    expect((await call(made.secret, "committee_posts", { act: "change", post_id: chairPost, title: "Chair\u200B" })).text).toContain("hidden character");
  });
});
