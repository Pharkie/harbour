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
  const NEW_PHRASE = ["a brand new", "passphrase"].join(" ");
  const MONITOR_PHRASE = ["a long monitor", "phrase", "1234"].join(" ");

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
    vi.stubEnv("UNSUBSCRIBE_SECRET", "test-device-cookie-secret-value");
    const [m] = await db.insert(schema.members).values({ email: EMAIL, firstName: "Ada", lastName: "Harrow" }).returning();
    await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword(RIGHT_ONE) });
  });

  /** Cookies the route set on its last response, by name. */
  let setCookies: Record<string, string> = {};
  const post = async (fields: Record<string, string>, ip: string, jar: Record<string, string> = {}): Promise<string> => {
    setCookies = {};
    const res = await login.POST({
      request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } }),
      url: new URL("http://localhost/api/auth/login"),
      clientAddress: ip,
      cookies: { set: (name: string, value: string) => void (setCookies[name] = value), get: (name: string) => (jar[name] ? { value: jar[name] } : undefined), delete: () => {}, has: () => false },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
    return res.headers.get("location") ?? "";
  };
  const signIn = (email: string, password: string, ip: string, extra: Record<string, string> = {}, jar: Record<string, string> = {}) => post({ email, password, ...extra }, ip, jar);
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

  it("per account: thirty tries in a day leave one try every 15 minutes", async () => {
    await setCount(`login-acct:${EMAIL}:day`, 30);
    expect(await signIn(EMAIL, "wrong", "192.0.2.40")).toContain("error=1");
    const where = await signIn(EMAIL, RIGHT_ONE, "192.0.2.41");
    expect(waitOf(where)).toBeGreaterThan(800);
    expect(waitOf(where)).toBeLessThanOrEqual(900);
    // Another account is untouched.
    expect(await signIn("someone.else@example.org", "wrong", "192.0.2.42")).toContain("error=1");
  });

  describe("a stranger cannot lock the owner out of their own browser (device cookie)", () => {
    const deviceOf = async (): Promise<string> => {
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.80")).toBe("/account");
      return setCookies["harbour_device"]!;
    };

    it("a sign-in sets the cookie, and with it the member gets in while a stranger holds the lane", async () => {
      const device = await deviceOf();
      expect(device).toBeTruthy();
      await setCount(`login-acct:${EMAIL}:day`, 30);
      // A stranger posts first and takes the lane's one try...
      expect(await signIn(EMAIL, "guess", "192.0.2.81")).toContain("error=1");
      expect(await signIn(EMAIL, "guess", "192.0.2.82")).toContain("error=rate");
      // ...and the member's own browser still signs in; a browser without the cookie waits.
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.84")).toContain("error=rate");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.83", {}, { harbour_device: device })).toBe("/account");
    });

    it("a cookie for another account, or a forged one, does nothing", async () => {
      const device = await deviceOf();
      await setCount(`login-acct:${EMAIL}:day`, 30);
      await signIn(EMAIL, "guess", "192.0.2.85");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.86", {}, { harbour_device: "1999999999.forged" })).toContain("error=rate");
      expect(await signIn("someone.else@example.org", "x", "192.0.2.87", {}, { harbour_device: device })).toContain("error=1");
    });

    it("a cookie stops working after the password changes", async () => {
      const device = await deviceOf();
      await db.update(schema.authCredentials).set({ hashedPassword: auth.hashPassword(NEW_PHRASE) });
      await setCount(`login-acct:${EMAIL}:day`, 30);
      await signIn(EMAIL, "guess", "192.0.2.89");
      expect(await signIn(EMAIL, NEW_PHRASE, "192.0.2.92", {}, { harbour_device: device })).toContain("error=rate");
    });

    it("with no signing secret on the box, no cookie is set and none is honoured", async () => {
      vi.unstubAllEnvs();
      vi.stubEnv("UNSUBSCRIBE_SECRET", "");
      vi.stubEnv("TWO_FACTOR_KEY", "");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.93")).toBe("/account");
      expect(setCookies["harbour_device"]).toBeUndefined();
    });

    it("a stranger holding the account lane does not block the owner's password change from their browser", async () => {
      const device = await deviceOf();
      await setCount(`login-acct:${EMAIL}:day`, 30);
      await signIn(EMAIL, "guess", "192.0.2.94"); // takes the lane's one try
      expect((await guard.accountAttempt(EMAIL)).wait).toBeGreaterThan(0);
      expect((await guard.accountAttempt(EMAIL, device)).wait).toBe(0);
    });

    it("a weak or breached new password gives its try back; only a wrong current password counts", async () => {
      const count = async () => (await db.select().from(schema.rateLimits)).find((r) => r.key === `login-acct:${EMAIL}`)?.count ?? 0;
      await (await guard.accountAttempt(EMAIL)).settle("other");
      expect(await count()).toBe(0);
      await (await guard.accountAttempt(EMAIL)).settle("wrong");
      expect(await count()).toBe(1);
      await (await guard.accountAttempt(EMAIL)).settle("ok");
      expect(await count()).toBe(0);
    });

    it("a correct password gives the address and network counts back", async () => {
      expect(await signIn(EMAIL, "wrong", "192.0.2.95")).toContain("error=1");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.95")).toBe("/account");
      const rows = await db.select().from(schema.rateLimits);
      expect(rows.find((r) => r.key === "login-ip:192.0.2.95")?.count ?? 0).toBe(1); // the wrong one stays, the right one is given back
      expect(rows.find((r) => r.key === "login-net:192.0.2.0/24")?.count ?? 0).toBe(1);
    });

    it("never skips the per-address limit, and its own failures are capped at ten an hour", async () => {
      const device = await deviceOf();
      await setCount("login-ip:192.0.2.88", 20);
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.88", {}, { harbour_device: device })).toContain("error=rate");
      for (let i = 0; i < 10; i++) expect(await signIn(EMAIL, "wrong " + i, "192.0.2." + (100 + i), {}, { harbour_device: device })).toContain("error=1");
      // The eleventh try from that device is no longer exempt: past ten an hour the account's own lanes apply.
      await setCount(`login-acct:${EMAIL}:day`, 30);
      await signIn(EMAIL, "wrong", "192.0.2.120");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.121", {}, { harbour_device: device })).toContain("error=rate");
    });
  });

  it("a blocked address is refused before Cloudflare is asked", async () => {
    vi.stubEnv("TURNSTILE_SITE_KEY", "1x00000000000000000000AA");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA");
    await db.insert(schema.rateLimits).values({ key: "block:login-ip:192.0.2.96", count: 1 });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await signIn(EMAIL, "x", "192.0.2.96")).toContain("error=rate");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the uptime monitor's own account signs in with no token", async () => {
    const mon = await import("../../src/services/monitor-login.js");
    vi.stubEnv("TURNSTILE_SITE_KEY", "1x00000000000000000000AA");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA");
    expect((await mon.setMonitorLogin(mon.MONITOR_LOGIN_EMAIL, MONITOR_PHRASE)).ok).toBe(true);
    expect(await signIn(mon.MONITOR_LOGIN_EMAIL, MONITOR_PHRASE, "192.0.2.97")).toBe("/account");
    // A real member still needs the check.
    expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.98")).toBe("/sign-in?error=check");
  });

  it("a completed reset and a verified address each set the device cookie", async () => {
    const { createHash } = await import("node:crypto");
    const [m] = await db.select().from(schema.members);
    const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");
    const add = (token: string, purpose: "reset" | "verify") => db.insert(schema.passwordResetTokens).values({ id: hashOf(token), memberId: m!.id, expiresAt: new Date(Date.now() + 3_600_000), purpose });
    const call = async (mod: { POST: unknown }, path: string, body: Record<string, string>) => {
      const set: Record<string, string> = {};
      await (mod.POST as (c: never) => Promise<Response>)({
        request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams(body), headers: { "content-type": "application/x-www-form-urlencoded" } }),
        url: new URL("http://localhost" + path),
        clientAddress: "192.0.2.99",
        cookies: { set: (n: string, v: string) => void (set[n] = v), get: () => undefined, delete: () => {}, has: () => false },
        redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      } as never);
      return set;
    };
    await add("reset-tok", "reset");
    const reset = await call(await import("../../src/pages/api/auth/reset-password.js"), "/api/auth/reset-password", { token: "reset-tok", next: NEW_PHRASE, confirm: NEW_PHRASE });
    expect(reset["harbour_device"]).toBeTruthy();
    await add("verify-tok", "verify");
    const verify = await call(await import("../../src/pages/api/account/verify-email.js"), "/api/account/verify-email", { token: "verify-tok" });
    expect(verify["harbour_device"]).toBeTruthy();
  });

  it("a burst of parallel posts cannot all slip under a limit", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => signIn(EMAIL, "wrong", "192.0.2.90")));
    expect(results.filter((r) => r.includes("error=1")).length).toBeLessThanOrEqual(5);
    expect(results.filter((r) => r.includes("error=rate")).length).toBeGreaterThanOrEqual(25);
  });

  it("an IPv6 address is one address across its /64", async () => {
    await setCount("login-ip:2001:db8:aa:bb::/64", 20);
    expect(await signIn(EMAIL, RIGHT_ONE, "2001:db8:aa:bb:1:2:3:4")).toContain("error=rate");
    expect(await signIn(EMAIL, RIGHT_ONE, "2001:db8:aa:cc::1")).toBe("/account");
  });

  it("a sign-in clears every count the account has, the day's included", async () => {
    await setCount(`login-acct:${EMAIL}`, 3);
    await setCount(`login-acct:${EMAIL}:day`, 29);
    expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.50")).toBe("/account");
    expect((await db.select().from(schema.rateLimits)).filter((r) => r.key.startsWith("login-acct:"))).toEqual([]);
  });

  describe("the whole site", () => {
    /** Networks that have failed in the window: one live key each. */
    const nets = async (n: number) => {
      for (let i = 0; i < n; i++) await setCount(`login-site-net:198.51.${100 + i}.0/24`, 1);
    };

    /** Thirty failures from four networks already counted; one more from a fifth. */
    const trip = async () => {
      await setCount("login-site", 30);
      await nets(4);
      await signIn("x@example.org", "wrong", "192.0.2.60");
    };

    it("thirty-one failures from fewer than five networks are not an attack", async () => {
      await setCount("login-site", 40);
      await nets(2);
      await signIn("x@example.org", "wrong", "192.0.2.61");
      expect(await guard.episodeOngoing()).toBe(false);
      expect(notices).toHaveLength(0);
    });

    it("two failures from one network count once: neither five failures nor a /24 repeated makes five networks", async () => {
      await setCount("login-site", 40);
      await nets(3);
      await signIn("x@example.org", "wrong", "192.0.2.62");
      await signIn("y@example.org", "wrong", "192.0.2.63"); // same /24
      expect(await guard.episodeOngoing()).toBe(false);
      await signIn("z@example.org", "wrong", "203.0.113.9"); // the fifth network
      expect(await guard.episodeOngoing()).toBe(true);
    });

    it("over thirty failures in 15 minutes from five networks is flagged ONCE, and changes nothing for anybody", async () => {
      expect(await guard.episodeOngoing()).toBe(false);
      await trip();
      expect(await guard.episodeOngoing()).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.headline).toBe("Sign-in is under attack");
      expect(notices[0]!.what).toContain("Nothing has been changed for members");
      await signIn("y@example.org", "wrong", "192.0.2.61");
      expect(notices).toHaveLength(1);
      // No slower lane, no check: the member signs in as on any day, and again at once.
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.62")).toBe("/account");
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.64")).toBe("/account");
    });

    it("the flag lasts an hour from the last over-limit failure", async () => {
      await trip();
      await db.execute((await import("drizzle-orm")).sql`UPDATE rate_limits SET window_start = now() - interval '61 minutes' WHERE key = 'login-attack'`);
      expect(await guard.episodeOngoing()).toBe(false);
    });

    describe("with Turnstile keys", () => {
      const siteverify = (ok: boolean) =>
        vi.fn(async () => new Response(JSON.stringify({ success: ok, action: "sign-in" }), { status: 200 }));

      beforeEach(() => {
        vi.stubEnv("TURNSTILE_SITE_KEY", "1x00000000000000000000AA");
        vi.stubEnv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA");
      });

      it("a sign-in always has to pass the check, and a failed check counts as no failed password", async () => {
        expect(await guard.turnstileRequired()).toBe(true);
        vi.stubGlobal("fetch", siteverify(false));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70")).toBe("/sign-in?error=check");
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70", { "cf-turnstile-response": "bad" })).toBe("/sign-in?error=check");
        vi.stubGlobal("fetch", siteverify(true));
        const f = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.70", { "cf-turnstile-response": "good" })).toBe("/account");
        expect(String((f.mock.calls[0] as unknown[])[0])).toContain("challenges.cloudflare.com/turnstile/v0/siteverify");
        expect((await db.select().from(schema.rateLimits)).filter((r) => r.key.startsWith("login") && r.count > 0)).toEqual([]);
      });

      it("when Cloudflare cannot be reached nobody is locked out: the account's one-a-minute lane applies", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
        expect(await signIn(EMAIL, "wrong", "192.0.2.72", { "cf-turnstile-response": "good" })).toContain("error=1");
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.73", { "cf-turnstile-response": "good" })).toContain("error=rate");
      });

      it("the check comes BEFORE the lane: a bot with no token cannot spend the owner's try", async () => {
        await setCount(`login-acct:${EMAIL}:day`, 30);
        expect(await signIn(EMAIL, "guess", "192.0.2.75")).toBe("/sign-in?error=check");
        vi.stubGlobal("fetch", siteverify(true));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.76", { "cf-turnstile-response": "good" })).toBe("/account");
      });

      it("a token minted for another action is refused", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true, action: "password-reset" }), { status: 200 })));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.78", { "cf-turnstile-response": "t" })).toBe("/sign-in?error=check");
      });

      it("a real secret that answers with no action is refused; only Cloudflare's test secrets may omit it", async () => {
        vi.stubEnv("TURNSTILE_SECRET_KEY", "0x4AAAAAAAreal-looking-secret");
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.79", { "cf-turnstile-response": "t" })).toBe("/sign-in?error=check");
      });

      it("a rejected secret is OUR fault: the one-a-minute lane applies and nobody is turned away", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-secret"] }), { status: 200 })));
        expect(await signIn(EMAIL, "wrong", "192.0.2.81", { "cf-turnstile-response": "t" })).toContain("error=1");
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.82", { "cf-turnstile-response": "t" })).toContain("error=rate");
        expect(log.mock.calls.some((c) => String(c[1] ?? c[0]).includes("REJECTED"))).toBe(true);
        // The superadmins are told once, however many are turned onto the slow lane.
        expect(notices.filter((n) => n.headline === "The sign-in security check is not working")).toHaveLength(1);
        log.mockRestore();
      });

      it("a rejected secret does not keep a member with the right password out", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-secret"] }), { status: 200 })));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.84", { "cf-turnstile-response": "t" })).toBe("/account");
        log.mockRestore();
      });

      it("Cloudflare's internal-error is its trouble, not the visitor's", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["internal-error"] }), { status: 200 })));
        expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.85", { "cf-turnstile-response": "t" })).toBe("/account");
        log.mockRestore();
      });

      it("an archived monitor record has no way through", async () => {
        const mon = await import("../../src/services/monitor-login.js");
        await mon.setMonitorLogin(mon.MONITOR_LOGIN_EMAIL, MONITOR_PHRASE);
        await mon.removeMonitorLogin(mon.MONITOR_LOGIN_EMAIL);
        expect(await signIn(mon.MONITOR_LOGIN_EMAIL, MONITOR_PHRASE, "192.0.2.83")).toBe("/sign-in?error=check");
      });

      it("a password reset request needs the check too: a token Cloudflare refuses is refused", async () => {
        vi.stubGlobal("fetch", siteverify(false));
        const res = await forgot.POST({
          request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams({ email: EMAIL, "cf-turnstile-response": "refused" }) }),
          url: new URL("http://localhost/api/auth/forgot-password"),
          clientAddress: "192.0.2.73",
          redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
        } as never);
        expect(res.headers.get("location")).toBe("/forgot-password?error=check");
      });

      it("the welcome-link request needs the check too: a token Cloudflare refuses is refused", async () => {
        vi.stubGlobal("fetch", siteverify(false));
        const welcome = await import("../../src/pages/api/welcome/request.js");
        const res = await welcome.POST({
          request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams({ email: EMAIL, "cf-turnstile-response": "refused" }) }),
          url: new URL("http://localhost/api/welcome/request"),
          clientAddress: "192.0.2.77",
          redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
        } as never);
        expect(res.headers.get("location")).toBe("/welcome?error=check");
      });
    });

    it("with no keys no check is asked for", async () => {
      expect(await guard.turnstileRequired()).toBe(false);
      expect(await signIn(EMAIL, RIGHT_ONE, "192.0.2.74")).toBe("/account");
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

    const listing = async (password: string) => {
      const crypto = await import("node:crypto");
      const suffix = crypto.createHash("sha1").update(password).digest("hex").toUpperCase().slice(5);
      vi.stubEnv("HIBP_RANGE_URL", "https://hibp.test/range/");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(`${suffix}:3\r\n`)));
    };

    it("changing your own password refuses it, and leaves the old one working", async () => {
      const account = await import("../../src/services/account.js");
      const [m] = await db.select().from(schema.members);
      const next = "another sentence nobody has used";
      await listing(next);
      expect(await account.changeOwnPassword({ id: m!.id, role: "member" } as never, RIGHT_ONE, next)).toBe("breached");
      expect(await auth.findLoginMember(EMAIL, RIGHT_ONE)).not.toBeNull();
    });

    it("joining refuses it, before anything is written", async () => {
      const membership = await import("../../src/services/membership.js");
      await db.insert(schema.membershipTiers).values({ slug: "student", name: "Student", pricePennies: 3500, billingInterval: "year", introductoryFreeMonths: 12 });
      const password = "a third sentence nobody has used";
      await listing(password);
      const res = await membership.startJoin(null, { firstName: "Bea", lastName: "Quill", email: "bea.quill@example.org", password, tierSlug: "student" }, { baseUrl: "https://x" });
      expect(res).toMatchObject({ ok: false, reason: "breached_password" });
      expect((await db.select().from(schema.members)).map((m) => m.email)).not.toContain("bea.quill@example.org");
    });
  });
});
