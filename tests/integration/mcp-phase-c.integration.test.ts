import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import type { EmailBlock } from "../../src/services/email-templates.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Nothing is queued or sent here.
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueScheduledEmail: async () => undefined, enqueueScheduledSend: async () => undefined, enqueueCampaignDrain: async () => undefined };
});

// The superadmins' alerts and the members' emails, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

// Whether Stripe is connected, as a test sets it; as configured otherwise.
const stripeOn = vi.hoisted(() => ({ value: null as boolean | null }));
vi.mock("../../src/services/stripe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/stripe.js")>();
  return { ...actual, isStripeConfigured: () => stripeOn.value ?? actual.isStripeConfigured() };
});

const hasDb = await testDbAvailable();

/** The hold's facts carry each of these: the domains, amounts, names and dates,
 *  not the sentence around them, which is copy. */
const carries = (facts: string | null | undefined, ...parts: string[]) => {
  for (const p of parts) expect(facts, p).toContain(p);
};

// PHASE C OF THE AGENT TOOLS (services/agent-wide-changes.ts), through the
// real middleware as an agent reaches them. Each change: refused where the
// role or the key lacks it; held, showing its facts, and made only once the
// owner allows it and the same call comes back, once; voided by a change in
// between; audited via the key.
describe.skipIf(!hasDb)("MCP phase C tools (integration)", () => {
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
  const sec = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const officer = { id: "00000000-0000-0000-0000-0000000000c2", role: "registration_officer" as const, roles: ["registration_officer"] as const };
  const mail = { id: "00000000-0000-0000-0000-0000000000c3", role: "emails_admin" as const, roles: ["emails_admin"] as const };
  const money = { id: "00000000-0000-0000-0000-0000000000c4", role: "treasurer" as const, roles: ["treasurer"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  const PAT = "00000000-0000-0000-0000-00000000aa01";
  const ANN = "00000000-0000-0000-0000-00000000aa02";
  type Staff = typeof boss | typeof sec | typeof officer | typeof mail | typeof money | typeof ed | typeof jed;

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
    stripeOn.value = null;
    await resetDb();
    const staff = [boss, boss2, sec, officer, mail, money, ed, jed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: PAT, email: "pat@example.com", firstName: "Patrick", lastName: "Doyle", marketingOptIn: true },
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee", marketingOptIn: true },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  /** A key named "Claude", given everything the owner's role allows, or `grants`. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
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

  const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);
  const sentTo = (key: string) => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === key).map((c) => (c as unknown[])[1] as string);
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));

  describe("starting an erasure request (#3)", () => {
    const ASK = { person_id: PAT, received_on: "2026-10-27", arrived_via: "email" };
    const pat = async () => (await db.select().from(schema.members).where(eq(schema.members.id, PAT)))[0]!;

    it("checks the day and the way before the person, so the answer is the same for anyone", async () => {
      const made = await keyFor(sec);
      for (const bad of [{ received_on: "2099-01-01" }, { received_on: "2026-13-45" }]) {
        const answers = [];
        for (const person_id of [PAT, ed.id, "00000000-0000-0000-0000-00000000ffff"]) answers.push((await call(made.secret, "request_erasure", { ...ASK, ...bad, person_id })).text);
        expect(new Set(answers).size).toBe(1);
      }
      expect(await db.select().from(schema.apiKeyPersonReads)).toHaveLength(0);
    });
  });

});
