import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { API_KEY_LIMITS } from "../../src/lib/api-key-limits.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { MCP_PATH, mcpToolRequest } from "../../src/lib/mcp-tools.js";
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

// A WRITE TOOL'S DRY RUN (services/mcp-shared.ts `dryRun`, the guard's `dry`):
// logged under its tool's own path as a request that writes nothing; told when
// the write limits would refuse the call, without tripping them or writing;
// and never making a hold, even when what it reads is over the people cap.
describe.skipIf(!hasDb)("MCP dry runs (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let guard: typeof import("../../src/services/api-key-guard.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const ANN = "00000000-0000-0000-0000-00000000aa03";
  const ANN_PHONE = "01632 960111";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    guard = await import("../../src/services/api-key-guard.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, boss2];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee", phone: ANN_PHONE },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  /** A key named "Claude" for the first superadmin, with everything the role allows. */
  const keyForBoss = async () => {
    await keys.setAiAccess(boss2, boss.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(boss, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(boss, { name: "Claude", code: await code(), grants: all });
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

  const requestsOf = async (keyId: string) => db.select().from(schema.apiKeyRequests).where(eq(schema.apiKeyRequests.keyId, keyId));
  const phoneOf = async (id: string) => (await db.select({ phone: schema.members.phone }).from(schema.members).where(eq(schema.members.id, id)))[0]!.phone;
  const TOOL = mcpToolRequest("update_contact_details", { person_id: ANN });

  it("logs a dry run under its tool's path, as a request that writes nothing", async () => {
    const made = await keyForBoss();
    const dry = await call(made.secret, "update_contact_details", { person_id: ANN, phone: "07700 900000", dry_run: true });
    expect(dry.json(), dry.text).toMatchObject({ dry_run: true, written: false });
    expect(await phoneOf(ANN)).toBe(ANN_PHONE);
    const logged = await requestsOf(made.key.id);
    expect(logged.filter((r) => r.path === MCP_PATH), "nothing logged as a GET of /api/mcp").toEqual([]);
    expect(logged.filter((r) => r.path === TOOL.path)).toEqual([expect.objectContaining({ method: TOOL.method, write: false, sensitive: false, record: null, items: null })]);
  });

  it("says the per-hour write limit would refuse the call, without tripping it or writing", async () => {
    const made = await keyForBoss();
    const L = API_KEY_LIMITS.writesPerHour;
    // Ten minutes ago, so the per-minute limit is clear.
    const at = new Date(Date.now() - 10 * 60_000);
    await db.insert(schema.apiKeyRequests).values(
      Array.from({ length: L }, (_, i) => ({ keyId: made.key.id, at, method: "PATCH", path: `/api/members/x${i}`, write: true, record: `/api/members/x${i}` })),
    );
    const dry = await call(made.secret, "update_contact_details", { person_id: ANN, phone: "07700 900000", dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.json()).toMatchObject({ dry_run: true, written: false, would_be_refused: `More than ${L} changes in an hour. Sent now, it would be refused.` });
    expect(await phoneOf(ANN)).toBe(ANN_PHONE);
    expect((await requestsOf(made.key.id)).filter((r) => r.write)).toHaveLength(L);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped")), "a dry run trips nothing").toEqual([]);

    // Sent for real, the limit refuses it, as the dry run said.
    const real = await call(made.secret, "update_contact_details", { person_id: ANN, phone: "07700 900000" });
    expect(real.isError).toBe(true);
    expect(real.text).toContain(`More than ${L} changes in an hour`);
    expect(await phoneOf(ANN)).toBe(ANN_PHONE);
  });

  it("refuses the people a dry run reads over the cap, as it refuses a real call's", async () => {
    const made = await keyForBoss();
    const key = { id: made.key.id, name: "Claude", memberId: boss.id, ownerName: "Staff superadmin" };
    const people = Array.from({ length: API_KEY_LIMITS.personReadsPerHour + 1 }, (_, i) => `ticket:${i}`);

    const dryActor = { ...boss, viaKey: { id: made.key.id, name: "Claude", grants: made.key.grants } };
    const args = { person_id: ANN, phone: "07700 900000" };
    expect(await guard.screenKeyRequest(key, dryActor, TOOL.method, TOOL.path, args, JSON.stringify(args), undefined, true)).toEqual({ ok: true });
    const dry = await guard.countPeopleRead(dryActor, people);
    expect(dry).toMatchObject({ ok: false, status: 429 });
    expect((await db.select().from(schema.apiKeyPersonReads)).map((r) => r.person), "and counts none of the list").not.toContain("ticket:0");

    // The same list read by a call that is not a dry run is refused too.
    const realActor = { ...boss, viaKey: { id: made.key.id, name: "Claude", grants: made.key.grants } };
    expect(await guard.screenKeyRequest(key, realActor, "GET", MCP_PATH, {}, "")).toEqual({ ok: true });
    expect(await guard.countPeopleRead(realActor, people)).toMatchObject({ ok: false, status: 429 });
  });
});
