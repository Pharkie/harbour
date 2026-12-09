import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

const notices: { headline: string; what: string }[] = [];
vi.mock("../../src/services/staff-change-notice.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/staff-change-notice.js")>();
  return { ...actual, sendStaffNotice: async (n: { headline: string; what: string }) => void notices.push(n) };
});

/**
 * The password step's limits (services/sign-in-guard.ts), each driven through
 * the real route. Counts that would take many real password hashes are written
 * to `rate_limits` first, as the account test in auth-hardening does; one real
 * failure then crosses the line.
 */
describe.skipIf(!hasDb)("sign-in limits (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let auth: typeof import("../../src/services/auth.js");
  let login: typeof import("../../src/pages/api/auth/login.js");
  let forgot: typeof import("../../src/pages/api/auth/forgot-password.js");
  let guard: typeof import("../../src/services/sign-in-guard.js");

  const RIGHT_ONE = "a long and unguessable sentence";
  const EMAIL = "ada.harrow@example.org";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    auth = await import("../../src/services/auth.js");
    login = await import("../../src/pages/api/auth/login.js");
    forgot = await import("../../src/pages/api/auth/forgot-password.js");
    guard = await import("../../src/services/sign-in-guard.js");
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    notices.length = 0;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const [m] = await db.insert(schema.members).values({ email: EMAIL, firstName: "Ada", lastName: "Harrow" }).returning();
    await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword(RIGHT_ONE) });
  });

  const post = async (fields: Record<string, string>, ip: string): Promise<string> => {
    const res = await login.POST({
      request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } }),
      url: new URL("http://localhost/api/auth/login"),
      clientAddress: ip,
      cookies: { set: () => {}, get: () => undefined, delete: () => {}, has: () => false },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
    return res.headers.get("location") ?? "";
  };
  const signIn = (email: string, password: string, ip: string, extra: Record<string, string> = {}) => post({ email, password, ...extra }, ip);
  const setCount = (key: string, count: number) => db.insert(schema.rateLimits).values({ key, count }).onConflictDoUpdate({ target: schema.rateLimits.key, set: { count } });
  const waitOf = (where: string): number => Number(/wait=(\d+)/.exec(where)?.[1] ?? NaN);

  it("per address and account: five failures, then 15 minutes", async () => {
    for (let i = 0; i < 5; i++) expect(await signIn(EMAIL, "wrong", "192.0.2.10")).toContain("error=1");
    const where = await signIn(EMAIL, RIGHT_ONE, "192.0.2.10");
    expect(where).toContain("error=rate");
    expect(waitOf(where)).toBeGreaterThan(800);
    expect(waitOf(where)).toBeLessThanOrEqual(900);
  });

  it("per address across accounts: the twentieth failure blocks it for an hour, whoever is typed", async () => {
    await setCount("login-ip:192.0.2.20", 19);
    expect(await signIn("one@example.org", "wrong", "192.0.2.20")).toContain("error=1");
    const where = await signIn("another@example.org", "wrong", "192.0.2.20");
    expect(where).toContain("error=rate");
    expect(waitOf(where)).toBeGreaterThan(3500);
    expect(waitOf(where)).toBeLessThanOrEqual(3600);
    // The member's own correct sign-in from that address waits too; another address does not.
    expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.20")).toContain("error=rate");
    expect(await signIn(EMAIL, RIGHT_ONE, "203.0.113.20")).toBe("/account");
  });

  it("per network: fifty failures from one /24 block the whole /24 for an hour", async () => {
    await setCount("login-net:198.51.100.0/24", 49);
    expect(await signIn("x@example.org", "wrong", "198.51.100.5")).toContain("error=1");
    const where = await signIn(EMAIL, RIGHT_ONE, "198.51.100.200");
    expect(waitOf(where)).toBeGreaterThan(3500);
    expect(await signIn(EMAIL, RIGHT_ONE, "203.0.113.5")).toBe("/account");
  });

  it("per network: an IPv6 /48 is one network", async () => {
    await setCount("login-net:2001:db8:1::/48", 49);
    expect(await signIn("x@example.org", "wrong", "2001:db8:1:5::7")).toContain("error=1");
    expect(waitOf(await signIn(EMAIL, RIGHT_ONE, "2001:db8:1:ffff::1"))).toBeGreaterThan(3500);
    expect(await signIn(EMAIL, RIGHT_ONE, "2001:db8:2::1")).toBe("/account");
  });

  it("per account: ten failures in an hour leave one try a minute, and the wait says a minute", async () => {
    await setCount(`login-acct:${EMAIL}`, 10);
    expect(await signIn(EMAIL, "wrong", "192.0.2.30")).toContain("error=1");
    const where = await signIn(EMAIL, RIGHT_ONE, "192.0.2.31");
    expect(where).toContain("error=rate");
    expect(waitOf(where)).toBeGreaterThan(0);
    expect(waitOf(where)).toBeLessThanOrEqual(60);
  });

  it("per account: thirty failures in a day leave one try every 15 minutes", async () => {
    await setCount(`login-acct:${EMAIL}:day`, 30);
    expect(await signIn(EMAIL, "wrong", "192.0.2.40")).toContain("error=1");
    const where = await signIn(EMAIL, RIGHT_ONE, "192.0.2.41");
    expect(waitOf(where)).toBeGreaterThan(800);
    expect(waitOf(where)).toBeLessThanOrEqual(900);
    // Another account is untouched.
    expect(await signIn("someone.else@example.org", "wrong", "192.0.2.42")).toContain("error=1");
  });

  it("a sign-in clears every count the account has, the day's included", async () => {
    await setCount(`login-acct:${EMAIL}`, 3);
    await setCount(`login-acct:${EMAIL}:day`, 29);
    expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.50")).toBe("/account");
    expect((await db.select().from(schema.rateLimits)).filter((r) => r.key.startsWith("login-acct:"))).toEqual([]);
  });

  describe("the whole site", () => {
    const trip = async () => {
      await setCount("login-site", 30);
      await signIn("x@example.org", "wrong", "192.0.2.60");
    };

    it("over thirty failures in 15 minutes is attack mode, and the superadmins are told once", async () => {
      expect(await guard.attackMode()).toBe(false);
      await trip();
      expect(await guard.attackMode()).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.headline).toBe("Sign-in is under attack");
      expect(notices[0]!.what).toContain("one sign-in try every 15 minutes");
      await signIn("y@example.org", "wrong", "192.0.2.61");
      expect(notices).toHaveLength(1);
    });

    it("with no Turnstile keys every account takes one try every 15 minutes", async () => {
      await trip();
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.62")).toBe("/account");
      // A sign-in clears the account's counts, the lane included; so the next try is a fresh lane's one.
      expect(await signIn(EMAIL, "wrong", "192.0.2.63")).toContain("error=1");
      const where = await signIn(EMAIL, RIGHT_ONE, "192.0.2.64");
      expect(where).toContain("error=rate");
      expect(waitOf(where)).toBeGreaterThan(800);
    });

    it("attack mode lasts an hour from the last over-limit failure", async () => {
      await trip();
      await db.execute((await import("drizzle-orm")).sql`UPDATE rate_limits SET window_start = now() - interval '61 minutes' WHERE key = 'login-attack'`);
      expect(await guard.attackMode()).toBe(false);
    });

    describe("with Turnstile keys", () => {
      const siteverify = (ok: boolean) =>
        vi.fn(async () => new Response(JSON.stringify({ success: ok, action: "sign-in" }), { status: 200 }));

      beforeEach(() => {
        vi.stubEnv("TURNSTILE_SITE_KEY", "1x00000000000000000000AA");
        vi.stubEnv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA");
      });

      it("a sign-in must pass the check, and a failed check counts as no failed password", async () => {
        await trip();
        expect(notices[0]!.what).toContain("Cloudflare check");
        expect(await guard.turnstileRequired()).toBe(true);
        vi.stubGlobal("fetch", siteverify(false));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70")).toBe("/sign-in?error=check");
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70", { "cf-turnstile-response": "bad" })).toBe("/sign-in?error=check");
        vi.stubGlobal("fetch", siteverify(true));
        const f = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70", { "cf-turnstile-response": "good" })).toBe("/account");
        expect(String((f.mock.calls[0] as unknown[])[0])).toContain("challenges.cloudflare.com/turnstile/v0/siteverify");
        // No slow lane on top: the keys replace it.
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.71", { "cf-turnstile-response": "good" })).toBe("/account");
      });

      it("fails closed when Cloudflare cannot be reached", async () => {
        await trip();
        vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.72", { "cf-turnstile-response": "good" })).toBe("/sign-in?error=check");
      });

      it("a password reset request needs the check too", async () => {
        await trip();
        vi.stubGlobal("fetch", siteverify(false));
        const res = await forgot.POST({
          request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams({ email: EMAIL }) }),
          url: new URL("http://localhost/api/auth/forgot-password"),
          clientAddress: "192.0.2.73",
          redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
        } as never);
        expect(res.headers.get("location")).toBe("/forgot-password?error=check");
      });

      it("outside attack mode no check is asked for", async () => {
        expect(await guard.turnstileRequired()).toBe(false);
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.74")).toBe("/account");
      });
    });
  });

  describe("a breached password is refused where one is set", () => {
    it("a reset link refuses it, and the link still works for another", async () => {
      const resets = await import("../../src/services/password-reset.js");
      const [m] = await db.select().from(schema.members);
      const path = await resets.issueSetPasswordToken(m!.id);
      const token = path.split("/").pop()!;
      const crypto = await import("node:crypto");
      const password = "a sentence nobody has used before";
      const suffix = crypto.createHash("sha1").update(password).digest("hex").toUpperCase().slice(5);
      vi.stubEnv("HIBP_RANGE_URL", "https://hibp.test/range/");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(`${suffix}:3\r\n`)));
      expect((await resets.resetPassword(token, password)).result).toBe("breached");
      vi.stubGlobal("fetch", vi.fn(async () => new Response("0000000000000000000000000000000000A:0\r\n")));
      expect((await resets.resetPassword(token, password)).result).toBe("ok");
    });

    it("the shared check (join and change password use it) says breached before anything else it finds", async () => {
      const crypto = await import("node:crypto");
      const password = "another sentence nobody has used";
      const suffix = crypto.createHash("sha1").update(password).digest("hex").toUpperCase().slice(5);
      vi.stubEnv("HIBP_RANGE_URL", "https://hibp.test/range/");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(`${suffix}:3\r\n`)));
      const { newPasswordProblem } = await import("../../src/services/account.js");
      expect(await newPasswordProblem(password)).toBe("breached");
      expect(await newPasswordProblem("short")).toBe("short");
    });
  });
});
