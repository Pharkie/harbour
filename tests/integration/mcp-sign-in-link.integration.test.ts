import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The superadmins' notice of a key or a staff change goes through the same
// mock; it is covered by staff-change-notice.integration.test.ts, and here it
// would be counted among the emails this file reads.
vi.mock("../../src/services/staff-change-notice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/staff-change-notice.js")>()),
  noticeAuditEntry: () => undefined,
}));

const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async (..._args: unknown[]) => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

const hasDb = await testDbAvailable();

// `send_sign_in_link` (services/agent-sign-in-link.ts), through the real
// middleware as an agent reaches it: the link goes to the address on file and
// never to the agent, the staff control's permission and lifetime rule, the dry
// run, and the per-member and per-key limits.
describe.skipIf(!hasDb)("MCP send_sign_in_link (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let auth: typeof import("../../src/services/auth.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const reg = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  type Staff = typeof boss | typeof reg;
  /** Never set a password: an invited member still owing the welcome. */
  const NEVER = "00000000-0000-0000-0000-00000000aa03";
  /** Has a password. */
  const HAS = "00000000-0000-0000-0000-00000000aa04";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    auth = await import("../../src/services/auth.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, boss2, reg];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: NEVER, email: "nora.never@example.com", firstName: "Nora", lastName: "Never" },
      { id: HAS, email: "harry.has@example.com", firstName: "Harry", lastName: "Has" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    await db.insert(schema.authCredentials).values({ memberId: HAS, type: "password", hashedPassword: auth.hashPassword("already-have-one-1") });
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    const end = new Date("2027-03-01T00:00:00Z");
    await db.insert(schema.memberships).values([
      { memberId: NEVER, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: end },
      { memberId: HAS, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: end },
    ]);
  });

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
  async function call(secret: string, args: Record<string, unknown>) {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_sign_in_link", arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text };
  }

  const tokensOf = async (id: string) => db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, id));
  /** The token in the link the email carried. */
  const emailedToken = (): string => {
    const opts = sendSystemEmail.mock.calls.at(-1)![2] as { ctaUrl: string };
    return opts.ctaUrl.split("/").pop()!;
  };

  it("emails the never-set member a seven-day link and answers only where it went and when it expires", async () => {
    const made = await keyFor(boss);
    const r = await call(made.secret, { person_id: NEVER, request: "Nora's welcome went to junk" });
    expect(r.isError, r.text).toBe(false);
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(sendSystemEmail.mock.calls[0]![0]).toBe("set-password-link");
    expect(sendSystemEmail.mock.calls[0]![1]).toBe("nora.never@example.com");
    const [row] = await tokensOf(NEVER);
    expect(row!.purpose).toBe("set-password");
    expect(Math.abs(row!.expiresAt.getTime() - Date.now() - 7 * 24 * 3600_000)).toBeLessThan(60_000);

    const answer = JSON.parse(r.text) as Record<string, unknown>;
    expect(Object.keys(answer).sort()).toEqual(["harbour_link", "id", "link_expires", "name", "sent", "sent_to"]);
    expect(answer.sent).toBe(true);
    expect(answer.sent_to).toEqual({ untrusted_member_text: "n***@example.com" });
    expect(answer.link_expires).toBe(row!.expiresAt.toISOString());

    // 🛑 Neither the link nor its token is anywhere the agent, the owner or the log can read.
    const token = emailedToken();
    expect(r.text).not.toContain(token);
    expect(r.text).not.toContain("reset-password");
    const everything = JSON.stringify([await db.select().from(schema.auditLog), await db.select().from(schema.agentChanges)]);
    expect(everything).not.toContain(token);
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.password_reset_link"));
    expect(audit!.actorLabel).toContain("via key Claude");
    expect(audit!.detail).toMatchObject({ route: "send", emailed: true, purpose: "set-password", keyRequest: "Nora's welcome went to junk" });
  });

  it("stamps the welcome's password step when an invited member uses the link, and nobody else's", async () => {
    const reset = await import("../../src/services/password-reset.js");
    await db.insert(schema.memberOnboarding).values({ memberId: NEVER, invitedAt: new Date(), emailSentAt: new Date() });
    const made = await keyFor(boss);
    expect((await call(made.secret, { person_id: NEVER })).isError).toBe(false);
    expect((await reset.resetPassword(emailedToken(), "chosen-by-nora-1")).result).toBe("ok");
    const [row] = await db.select().from(schema.memberOnboarding).where(eq(schema.memberOnboarding.memberId, NEVER));
    expect(row!.passwordSetAt).not.toBeNull();
    // The wizard is the welcome link's to start.
    expect(row!.step).not.toBe("welcome");
    // A bare row (a wizard page opened, never invited) is not stamped either.
    await db.insert(schema.memberOnboarding).values({ memberId: HAS });
    expect((await call(made.secret, { person_id: HAS })).isError).toBe(false);
    expect((await reset.resetPassword(emailedToken(), "chosen-by-harry-1")).result).toBe("ok");
    expect((await db.select().from(schema.memberOnboarding).where(eq(schema.memberOnboarding.memberId, HAS)))[0]!.passwordSetAt).toBeNull();
    await db.delete(schema.memberOnboarding).where(eq(schema.memberOnboarding.memberId, HAS));
    await db.delete(schema.rateLimits);
    // Somebody never invited gets no onboarding row from a reset.
    expect((await call(made.secret, { person_id: HAS })).isError).toBe(false);
    expect((await reset.resetPassword(emailedToken(), "chosen-by-harry-1")).result).toBe("ok");
    expect(await db.select().from(schema.memberOnboarding).where(eq(schema.memberOnboarding.memberId, HAS))).toEqual([]);
  });

  it("gives a member who has a password the ordinary hour", async () => {
    const made = await keyFor(boss);
    const r = await call(made.secret, { person_id: HAS });
    expect(r.isError, r.text).toBe(false);
    expect(sendSystemEmail.mock.calls[0]![0]).toBe("password-reset");
    const [row] = await tokensOf(HAS);
    expect(row!.purpose).toBe("reset");
    expect(Math.abs(row!.expiresAt.getTime() - Date.now() - 3600_000)).toBeLessThan(60_000);
  });

  it("makes the same permission checks as the staff control: People at Edit, and a superadmin's key", async () => {
    const narrow = await keyFor(boss, { "person.basic": "read" });
    const a = await call(narrow.secret, { person_id: NEVER });
    expect(a.isError).toBe(true);
    expect(a.text).toContain("This key doesn't have");
    const other = await keyFor(reg);
    const b = await call(other.secret, { person_id: NEVER });
    expect(b.isError).toBe(true);
    expect(b.text).toContain("superadmin");
    expect(sendSystemEmail).not.toHaveBeenCalled();
    expect(await tokensOf(NEVER)).toEqual([]);
  });

  it("sends and writes nothing on a dry run, saying who would get it, where and for how long", async () => {
    const made = await keyFor(boss);
    const r = await call(made.secret, { person_id: NEVER, dry_run: true });
    expect(r.isError, r.text).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ dry_run: true, written: false, would_send_to: { untrusted_member_text: "n***@example.com" }, link_lasts: "seven days" });
    expect(sendSystemEmail).not.toHaveBeenCalled();
    expect(await tokensOf(NEVER)).toEqual([]);
    // A dry run uses none of the allowance.
    expect((await call(made.secret, { person_id: NEVER })).isError).toBe(false);
  });

  it("refuses a second link to the same member within ten minutes, and counts nothing for the refusal", async () => {
    const made = await keyFor(boss);
    expect((await call(made.secret, { person_id: NEVER })).isError).toBe(false);
    const again = await call(made.secret, { person_id: NEVER });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("last ten minutes");
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    // Another member is not held up.
    expect((await call(made.secret, { person_id: HAS })).isError).toBe(false);
  });

  it("refuses past the key's daily cap", async () => {
    const made = await keyFor(boss);
    const { KEY_LINKS_PER_DAY } = await import("../../src/services/agent-sign-in-link.js");
    await db.insert(schema.rateLimits).values({ key: `agent-sign-in-link:key:${made.key.id}`, count: KEY_LINKS_PER_DAY });
    const r = await call(made.secret, { person_id: NEVER });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${KEY_LINKS_PER_DAY} sign-in links`);
    expect(sendSystemEmail).not.toHaveBeenCalled();
    expect(await tokensOf(NEVER)).toEqual([]);
  });

  it("takes no address and no copy route", async () => {
    const made = await keyFor(boss);
    for (const extra of [{ email: "me@evil.example" }, { route: "copy" }, { address: "me@evil.example" }]) {
      const r = await call(made.secret, { person_id: NEVER, ...extra });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Unknown argument");
    }
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

  it("refuses an archived record and a bouncing address", async () => {
    const made = await keyFor(boss);
    await db.insert(schema.emailSuppressions).values({ email: "nora.never@example.com", reason: "bounce" });
    expect((await call(made.secret, { person_id: NEVER })).text).toContain("bouncing");
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, HAS));
    expect((await call(made.secret, { person_id: HAS })).text).toContain("archived");
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

  const welcomeToken = async (id: string) => db.insert(schema.passwordResetTokens).values({ id: "welcome-hash", memberId: id, purpose: "welcome", expiresAt: new Date(Date.now() + 90 * 86_400_000) });
  const withheldOnce = () => sendSystemEmail.mockResolvedValueOnce({ result: { ok: true as const, id: "x", withheld: true as const } as never, subject: "s", text: "t", html: "<p>t</p>" });

  it("says plainly that a withheld send was not sent, keeps the live welcome link, and spends no allowance", async () => {
    await welcomeToken(NEVER);
    const made = await keyFor(boss);
    withheldOnce();
    const r = await call(made.secret, { person_id: NEVER });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nothing was sent");
    expect((await tokensOf(NEVER)).map((t) => t.id)).toEqual(["welcome-hash"]);
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.password_reset_link"));
    expect(audit!.detail).toMatchObject({ emailed: false, withheld: true });
    // The same member and key may try again at once.
    expect((await call(made.secret, { person_id: NEVER })).isError).toBe(false);
    // A real send replaces the older link.
    expect((await tokensOf(NEVER)).map((t) => t.purpose)).toEqual(["set-password"]);
  });

  it("reports a withheld send from the staff button as not emailed", async () => {
    const reset = await import("../../src/services/password-reset.js");
    await welcomeToken(NEVER);
    withheldOnce();
    const out = await reset.issueAdminResetLink(boss as never, NEVER, { baseUrl: "https://harbour.test", route: "send" });
    expect(out).toMatchObject({ emailed: false, withheld: true });
    expect((await tokensOf(NEVER)).map((t) => t.id)).toEqual(["welcome-hash"]);
  });

  it("refuses to send if the address on file moved after it was checked", async () => {
    const reset = await import("../../src/services/password-reset.js");
    await expect(reset.emailSignInLink(boss as never, NEVER, { baseUrl: "https://harbour.test", expectedEmail: "old@example.com" })).rejects.toThrow(/changed/);
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

  it("ends outstanding password links when the sign-in email changes", async () => {
    const { updateMember } = await import("../../src/services/members.js");
    await welcomeToken(NEVER);
    await db.insert(schema.passwordResetTokens).values({ id: "reset-hash", memberId: NEVER, purpose: "reset", expiresAt: new Date(Date.now() + 3600_000) });
    await updateMember(boss as never, NEVER, { email: "nora.new@example.com" });
    // All that is left confirms the new address and opens no password.
    await vi.waitFor(async () => expect((await tokensOf(NEVER)).map((t) => t.purpose)).toEqual(["confirm-address"]));
  });
});
