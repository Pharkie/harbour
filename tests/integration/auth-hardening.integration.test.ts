import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * Sign-in and password links, hardened against a stranger who knows only an
 * address: they must not learn from the timing whether it is on file, must not
 * kill a member's welcome link or fill their inbox, and must not get unlimited
 * guesses at one account by rotating IPs.
 */

const counts = vi.hoisted(() => ({ scrypt: 0 }));
const sent: { to: string | string[] }[] = [];
const queued: unknown[] = [];

vi.mock("node:crypto", async (importActual) => {
  const actual = await importActual<typeof import("node:crypto")>();
  return {
    ...actual,
    scryptSync: (...args: Parameters<typeof actual.scryptSync>) => {
      counts.scrypt += 1;
      return actual.scryptSync(...args);
    },
  };
});

// Only the boundary is replaced: the catalogue and the links run for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: { to: string | string[] }) => {
      sent.push(msg);
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueAddressRequest: async (request: unknown) => void queued.push(request) };
});

describe.skipIf(!hasDb)("sign-in and password-link hardening (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let auth: typeof import("../../src/services/auth.js");
  let resets: typeof import("../../src/services/password-reset.js");
  let login: typeof import("../../src/pages/api/auth/login.js");
  let forgot: typeof import("../../src/pages/api/auth/forgot-password.js");
  let welcomeRequest: typeof import("../../src/pages/api/welcome/request.js");
  let subscribe: typeof import("../../src/pages/api/subscribe.js");
  let drizzle: typeof import("drizzle-orm");

  const RIGHT_ONE = "a long and unguessable sentence";
  const EMAIL = "ada.harrow@example.org";
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    auth = await import("../../src/services/auth.js");
    resets = await import("../../src/services/password-reset.js");
    login = await import("../../src/pages/api/auth/login.js");
    forgot = await import("../../src/pages/api/auth/forgot-password.js");
    welcomeRequest = await import("../../src/pages/api/welcome/request.js");
    subscribe = await import("../../src/pages/api/subscribe.js");
    drizzle = await import("drizzle-orm");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    queued.length = 0;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning();
    const [m] = await db.insert(schema.members).values({ email: EMAIL, firstName: "Ada", lastName: "Harrow" }).returning();
    memberId = m!.id;
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "active" });
    await db.insert(schema.authCredentials).values({ memberId, type: "password", hashedPassword: auth.hashPassword(RIGHT_ONE) });
  });

  const form = (fields: Record<string, string>) =>
    new Request("http://localhost/x", { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } });

  /** One POST of the sign-in form from `ip`; answers where it sends the browser. */
  const signIn = async (email: string, password: string, ip: string): Promise<string> => {
    const res = await login.POST({
      request: form({ email, password }),
      url: new URL("http://localhost/api/auth/login"),
      clientAddress: ip,
      cookies: { set: () => {}, get: () => undefined, delete: () => {}, has: () => false },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
    return res.headers.get("location") ?? "";
  };

  /** An address from the documentation range. */
  const doc = (n: number): string => `192.0.2.${n}`;

  const tokens = async () => db.select().from(schema.passwordResetTokens).where(drizzle.eq(schema.passwordResetTokens.memberId, memberId));

  describe("finding 5: the answer does not say whether an address is on file", () => {
    it("runs the password hash for an unknown address as it does for a known one", async () => {
      counts.scrypt = 0;
      expect(await auth.findLoginMember("nobody.here@example.org", RIGHT_ONE)).toBeNull();
      const unknown = counts.scrypt;
      counts.scrypt = 0;
      expect(await auth.findLoginMember(EMAIL, "the wrong password entirely")).toBeNull();
      expect(counts.scrypt).toBe(1);
      // The first miss in a process also makes the dummy hash: at least one, never none.
      expect(unknown).toBeGreaterThanOrEqual(1);
      counts.scrypt = 0;
      await auth.findLoginMember("nobody.else@example.org", RIGHT_ONE);
      expect(counts.scrypt).toBe(1);
    });

    it("runs the hash for a person on file with no password yet", async () => {
      await db.insert(schema.members).values({ email: "no.password@example.org", firstName: "No", lastName: "Password" });
      await auth.findLoginMember("x@example.org", "warm the dummy");
      counts.scrypt = 0;
      expect(await auth.findLoginMember("no.password@example.org", RIGHT_ONE)).toBeNull();
      expect(counts.scrypt).toBe(1);
    });

    it("forgot password, the welcome link and the mailing list queue the same job for a member and a stranger, and send nothing in the request", async () => {
      const call = (route: { POST: (ctx: never) => unknown }, fields: Record<string, string>, path: string) =>
        route.POST({
          request: form(fields),
          url: new URL(`http://localhost${path}`),
          clientAddress: "203.0.113.9",
          locals: {},
          redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
        } as never) as Promise<Response>;

      for (const email of [EMAIL, "stranger@example.org"]) {
        const a = await call(forgot, { email }, "/api/auth/forgot-password");
        const b = await call(welcomeRequest, { email }, "/api/welcome/request");
        const c = await call(subscribe, { email, first_name: "A", last_name: "B", next: "/" }, "/api/subscribe");
        expect(a.headers.get("location")).toBe("/forgot-password?sent=1");
        expect(b.headers.get("location")).toBe("/welcome?sent=1");
        expect(c.headers.get("location")).toContain("subscribed=1");
      }
      expect(queued.map((q) => (q as { kind: string }).kind)).toEqual(["password-reset", "welcome-link", "mailing-list", "password-reset", "welcome-link", "mailing-list"]);
      expect(sent).toHaveLength(0);
      expect(await tokens()).toHaveLength(0);
    });
  });

  describe("finding 6: a stranger cannot kill a welcome link or fill an inbox", () => {
    it("leaves a live welcome link working when somebody asks for a reset, and the first one used ends the other", async () => {
      const welcomePath = (await resets.issueWelcomeToken(memberId)).path;
      await resets.requestPasswordReset(EMAIL, { baseUrl: "https://example.test" });
      const welcomeToken = welcomePath.split("/").pop()!;
      expect((await resets.lookupResetToken(welcomeToken, ["welcome"])).state).toBe("live");
      expect((await tokens()).map((t) => t.purpose).sort()).toEqual(["reset", "welcome"]);

      // The member uses the welcome link; the reset beside it no longer opens anything.
      expect((await resets.resetPassword(welcomeToken, "another long and unguessable sentence")).result).toBe("ok");
      const left = await tokens();
      expect(left).toHaveLength(1);
      expect(left[0]!.purpose).toBe("welcome");
    });

    it("adds a reset link beside an expired welcome link, which no longer opens anything", async () => {
      await resets.issueWelcomeToken(memberId);
      await db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) });
      await resets.requestPasswordReset(EMAIL, { baseUrl: "https://example.test" });
      const rows = await tokens();
      expect(rows.filter((t) => t.expiresAt.getTime() > Date.now()).map((t) => t.purpose)).toEqual(["reset"]);
    });

    it("sends one person at most three reset emails a day, whatever the IPs", async () => {
      for (let i = 0; i < 5; i++) await resets.requestPasswordReset(EMAIL, { baseUrl: "https://example.test" });
      expect(sent.filter((m) => m.to === EMAIL)).toHaveLength(3);
    });

    it("sends one member at most three welcome links a day, counted with the expired page's resend", async () => {
      // Only somebody still owing their first password is due a welcome.
      await db.delete(schema.authCredentials);
      for (let i = 0; i < 5; i++) await resets.requestWelcomeLink(EMAIL, { baseUrl: "https://example.test" });
      expect(sent.filter((m) => m.to === EMAIL)).toHaveLength(3);
    });
  });

  describe("finding 7: guessing at one account from many IPs is slowed, and the member still gets in", () => {
    const FAILS = 10;
    const fail = async (n: number, from = 0) => {
      for (let i = from; i < from + n; i++) expect(await signIn(EMAIL, `guess ${i}`, `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`)).toContain("error=1");
    };
    /** The hour's failures already counted against the account, as `fail(FAILS)`
     *  leaves them, without real password hashes. The first test drives real
     *  sign-ins to the limit. */
    const arrangeFailures = () =>
      db.insert(schema.rateLimits).values({ key: `login-acct:${EMAIL}`, count: FAILS });
    const rewindSlowLane = () =>
      db.execute(drizzle.sql`UPDATE rate_limits SET window_start = now() - interval '61 seconds' WHERE key = ${`login-acct:${EMAIL}:slow`}`);

    it("past ten failures in an hour the account takes one attempt a minute, from anywhere", async () => {
      await fail(FAILS);
      // The slow lane's one attempt is checked; the next, even the right password, waits.
      expect(await signIn(EMAIL, "one more guess", doc(1))).toContain("error=1");
      expect(await signIn(EMAIL, RIGHT_ONE, doc(2))).toMatch(/error=rate&wait=\d+/);
      // A minute on, the member gets in, and the count starts again.
      await rewindSlowLane();
      expect(await signIn(EMAIL, RIGHT_ONE, doc(2))).toBe("/account");
      expect(await signIn(EMAIL, "fresh guess", doc(3))).toContain("error=1");
      expect(await signIn(EMAIL, RIGHT_ONE, doc(4))).toBe("/account");
    });

    it("is per account: another address is untouched", async () => {
      await arrangeFailures();
      // The arranged count holds this account to the slow lane...
      expect(await signIn(EMAIL, "one more guess", doc(1))).toContain("error=1");
      expect(await signIn(EMAIL, RIGHT_ONE, doc(2))).toContain("error=rate");
      // ...and another address is not held.
      expect(await signIn("someone.else@example.org", "anything", doc(5))).toContain("error=1");
      expect(await signIn("someone.else@example.org", "anything", doc(5))).toContain("error=1");
    });

    it("a completed password reset clears the count", async () => {
      await arrangeFailures();
      const path = await resets.issueSetPasswordToken(memberId);
      expect((await resets.resetPassword(path.split("/").pop()!, "a brand new long sentence")).result).toBe("ok");
      expect(await signIn(EMAIL, "a typo", doc(6))).toContain("error=1");
      expect(await signIn(EMAIL, "a brand new long sentence", doc(7))).toBe("/account");
    });
  });
});

describe.skipIf(!hasDb)("two-factor reset and single-use links (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let tf: typeof import("../../src/services/two-factor.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let reset: typeof import("../../src/services/password-reset.js");
  let freeYear: typeof import("../../src/services/free-year.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    tf = await import("../../src/services/two-factor.js");
    keys = await import("../../src/services/api-keys.js");
    reset = await import("../../src/services/password-reset.js");
    freeYear = await import("../../src/services/free-year.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  const mkMember = async (email: string) => (await db.insert(schema.members).values({ email, firstName: "A", lastName: "B" }).returning({ id: schema.members.id }))[0]!.id;
  const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");
  const addToken = (memberId: string, token: string, purpose: "reset" | "verify") =>
    db.insert(schema.passwordResetTokens).values({ id: hashOf(token), memberId, expiresAt: new Date(Date.now() + 3_600_000), purpose });

  describe("a superadmin's two-factor reset", () => {
    const earlier = new Date("2026-01-01T00:00:00Z");
    let owner: string;
    let boss: string;
    let superadmin: { id: string; role: "superadmin" };
    const key = (name: string, extra: Record<string, unknown> = {}) => ({ memberId: owner, name, prefix: `hbk_${name}`, secretHash: hashOf(`hbk_${name}-secret`), ...extra });
    const byName = async () => Object.fromEntries((await db.select().from(schema.apiKeys).where(drizzle.eq(schema.apiKeys.memberId, owner))).map((r) => [r.name, r]));

    beforeEach(async () => {
      owner = await mkMember("owner@example.org");
      boss = await mkMember("boss@example.org");
      superadmin = { id: boss, role: "superadmin" };
      await db.insert(schema.apiKeys).values([
        key("live"),
        key("revoked", { revokedAt: earlier }),
        key("paused", { pausedAt: earlier, pausedBy: owner }),
        key("expired", { expiresAt: earlier }),
      ]);
    });

    it("pauses live keys in the superadmin's name, re-stamps an owner-paused one, and leaves revoked and expired ones alone", async () => {
      await tf.adminResetTwoFactor(superadmin, owner);
      const rows = await byName();
      expect(rows.live!.pausedAt).not.toBeNull();
      expect(rows.live!.pausedBy).toBe(boss);
      expect(rows.live!.revokedAt).toBeNull();
      expect(rows.revoked!.pausedAt).toBeNull();
      expect(rows.expired!.pausedAt).toBeNull();
      expect(rows.paused!.pausedAt!.getTime()).toBe(earlier.getTime());
      // An owner-paused key keeps its pause time but is now the superadmin's to resume.
      expect(rows.paused!.pausedBy).toBe(boss);
      await expect(keys.setApiKeyPaused({ id: owner, role: "member" }, rows.paused!.id, false)).rejects.toMatchObject({ code: "forbidden" });
    });

    it("refuses the paused key at authenticateKey, and the owner cannot lift the pause but a superadmin can", async () => {
      await tf.adminResetTwoFactor(superadmin, owner);
      expect(await keys.authenticateKey("hbk_live-secret")).toEqual({ ok: false, error: "This API key is paused." });
      const id = (await byName()).live!.id;
      await expect(keys.setApiKeyPaused({ id: owner, role: "member" }, id, false)).rejects.toMatchObject({ code: "forbidden" });
      const resumed = await keys.setApiKeyPaused(superadmin, id, false);
      expect(resumed.paused).toBe(false);
    });

    it("halts a send a key started", async () => {
      const keyId = (await byName()).live!.id;
      const [c] = await db.insert(schema.emailCampaigns).values({ subject: "Going out", status: "sending", scheduledByKey: keyId }).returning();
      await tf.adminResetTwoFactor(superadmin, owner);
      const [after] = await db.select().from(schema.emailCampaigns).where(drizzle.eq(schema.emailCampaigns.id, c!.id));
      expect(after!.status).toBe("paused");
    });

    it("writes the audit lines: the reset with the count, and one api_key.paused for the one live key", async () => {
      await tf.adminResetTwoFactor(superadmin, owner);
      const rows = await db.select().from(schema.auditLog);
      const resetLine = rows.find((r) => r.action === "member.2fa_reset");
      expect(resetLine?.detail).toMatchObject({ apiKeysPaused: 1, apiKeysRestamped: 1 });
      expect(rows.filter((r) => r.action === "api_key.paused")).toHaveLength(1);
    });

    it("ends the person's sessions and Outline tokens", async () => {
      await db.insert(schema.sessions).values({ id: "s1", memberId: owner, expiresAt: new Date(Date.now() + 3_600_000) });
      await db.insert(schema.oauthTokens).values({ id: "t1", memberId: owner, clientId: "outline", expiresAt: new Date(Date.now() + 3_600_000) });
      await tf.adminResetTwoFactor(superadmin, owner);
      expect(await db.select().from(schema.sessions).where(drizzle.eq(schema.sessions.memberId, owner))).toHaveLength(0);
      expect(await db.select().from(schema.oauthTokens).where(drizzle.eq(schema.oauthTokens.memberId, owner))).toHaveLength(0);
    });
  });

  describe("a reset link", () => {
    it("two racing resets with one link give one success, one credential and a used token", async () => {
      const id = await mkMember("racer@example.org");
      await addToken(id, "race-token", "reset");
      const results = await Promise.all([reset.resetPassword("race-token", "Correct-horse-battery-9"), reset.resetPassword("race-token", "Another-staple-battery-7")]);
      expect(results.map((r) => r.result).sort()).toEqual(["invalid", "ok"]);
      expect(await db.select().from(schema.authCredentials).where(drizzle.eq(schema.authCredentials.memberId, id))).toHaveLength(1);
      const [t] = await db.select().from(schema.passwordResetTokens).where(drizzle.eq(schema.passwordResetTokens.id, hashOf("race-token")));
      expect(t!.usedAt).not.toBeNull();
    });

    it("a failed credential write rolls the claim back, so the link still works", async () => {
      const id = await mkMember("unlucky@example.org");
      await addToken(id, "retry-token", "reset");
      await db.execute(drizzle.sql`CREATE FUNCTION ah_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$ LANGUAGE plpgsql`);
      await db.execute(drizzle.sql`CREATE TRIGGER ah_fail BEFORE INSERT ON auth_credentials FOR EACH ROW EXECUTE FUNCTION ah_fail()`);
      try {
        await expect(reset.resetPassword("retry-token", "Correct-horse-battery-9")).rejects.toThrow();
      } finally {
        await db.execute(drizzle.sql`DROP TRIGGER ah_fail ON auth_credentials`);
        await db.execute(drizzle.sql`DROP FUNCTION ah_fail()`);
      }
      const [t] = await db.select().from(schema.passwordResetTokens).where(drizzle.eq(schema.passwordResetTokens.id, hashOf("retry-token")));
      expect(t!.usedAt).toBeNull();
      expect((await reset.resetPassword("retry-token", "Correct-horse-battery-9")).result).toBe("ok");
    });
  });

  it("two racing clicks on one email-confirmation link confirm once", async () => {
    const id = await mkMember("confirm@example.org");
    await addToken(id, "verify-token", "verify");
    const outcomes = await Promise.all([freeYear.verifyEmailToken("verify-token"), freeYear.verifyEmailToken("verify-token")]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toEqual([{ ok: false, reason: "used" }]);
  });
});
