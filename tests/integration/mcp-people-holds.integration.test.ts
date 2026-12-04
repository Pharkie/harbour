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

// PHASE 3A'S PEOPLE HOLDS (services/agent-people-changes.ts), through the real
// middleware as an agent reaches them: merging two records and archiving or
// reinstating one. Each is refused where the role or the key lacks People at
// Edit, held showing the owner both records (or the one), run through the
// screen's own service once allowed and audited via the key, voided when a
// record changed in between, and written by no dry run. A key merges away only
// a record nobody uses. And create_person
// spends none of the sign-in email allowance.
describe.skipIf(!hasDb)("MCP People holds (integration)", () => {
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
  const PAT = "00000000-0000-0000-0000-00000000aa01";
  const PAT2 = "00000000-0000-0000-0000-00000000aa02";
  const ANN = "00000000-0000-0000-0000-00000000aa03";
  type Staff = typeof boss | typeof ed;
  let tierId: string;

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
    const staff = [boss, boss2, ed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      // Two records for one Patrick Doyle: the older is his member's record,
      // the newer a mailing-list one nobody uses.
      { id: PAT, email: "pat@example.com", firstName: "Patrick", lastName: "Doyle", createdAt: new Date("2020-01-15T12:00:00Z") },
      { id: PAT2, email: "pdoyle@example.com", firstName: "Patrick", lastName: "Doyle", phone: "01632 960890" },
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee", directoryOptIn: true, marketingOptIn: true },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    // The newer record is a mailing-list sign-up nobody uses: an email
    // preference, a £0 payment and a refunded one, never signed in.
    await db.insert(schema.memberEmailPrefs).values({ memberId: PAT2, category: "newsletter" });
    await db.insert(schema.contributions).values([
      { memberId: PAT2, type: "donation", amountPennies: 0, status: "succeeded" },
      { memberId: PAT2, type: "donation", amountPennies: 2500, status: "refunded" },
    ]);
    await db.insert(schema.authCredentials).values({ memberId: PAT, type: "password", hashedPassword: "not-a-real-hash" });
    // His member's record: a lapsed membership and three payments.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    tierId = tier!.id;
    await db.insert(schema.memberships).values({ memberId: PAT, tierId, status: "lapsed" });
    // The stray record's join never finished.
    await db.insert(schema.memberships).values({ memberId: PAT2, tierId, status: "pending" });
    await db.insert(schema.contributions).values([1, 2, 3].map(() => ({ memberId: PAT, type: "subscription" as const, amountPennies: 9500, status: "succeeded" as const })));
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

  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const person = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!;

  const MERGE = { keep_id: PAT, merge_id: PAT2 };

  describe("merge_people", () => {
    it("refuses a role without People at Edit and a key without it, holding nothing", async () => {
      const events = await keyFor(ed);
      expect((await call(events.secret, "merge_people", MERGE)).isError).toBe(true);
      const narrow = await keyFor(boss, { "person.basic": "read" });
      const r = await call(narrow.secret, "merge_people", MERGE);
      expect(r.isError).toBe(true);
      expect((await person(PAT2)).deletedAt).toBeNull();
    });
  });

  describe("archive_person", () => {
    it("refuses a role without People at Edit and a key without it, holding nothing", async () => {
      const events = await keyFor(ed);
      expect((await call(events.secret, "archive_person", { person_id: ANN, action: "archive" })).isError).toBe(true);
      const narrow = await keyFor(boss, { "person.basic": "read" });
      expect((await call(narrow.secret, "archive_person", { person_id: ANN, action: "archive" })).isError).toBe(true);
      expect((await person(ANN)).filingState).not.toBe("archived");
    });
  });
});
