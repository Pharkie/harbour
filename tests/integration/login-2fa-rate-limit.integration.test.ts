import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

const notices: { headline: string; what?: string }[] = [];
vi.mock("../../src/services/staff-change-notice.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/staff-change-notice.js")>();
  return { ...actual, sendStaffNotice: async (n: { headline: string; what?: string }) => void notices.push(n) };
});

/**
 * THE SECOND FACTOR IS LIMITED PER ACCOUNT, NOT ONLY PER ADDRESS.
 *
 * Whoever reaches the code step already holds the password, and a fresh
 * challenge costs them one more password POST. A limit keyed on the IP alone is
 * spread across as many addresses as they can rent, so the count that matters
 * is the account's: ten wrong codes in fifteen minutes, from anywhere, and the
 * step refuses until the window passes, the right code included.
 */
describe.skipIf(!hasDb)("two-factor sign-in step, per-account limit (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let tf: typeof import("../../src/services/two-factor.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/auth/login-2fa.js");

  const who = { id: "00000000-0000-4000-8000-0000000002fa", role: "member" as const };
  const totp = (secret: string) =>
    new OTPAuth.TOTP({ issuer: "x", label: "x", algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate();

  beforeAll(async () => {
    db = await getTestDb();
    tf = await import("../../src/services/two-factor.js");
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/auth/login-2fa.js");
  });
  afterAll(async () => resetDb());

  let secret: string;
  let challenge: string;
  beforeEach(async () => {
    await resetDb();
    notices.length = 0;
    await db.insert(schema.members).values({ id: who.id, email: "iris.mendel@example.org", firstName: "Iris", lastName: "Mendel" });
    ({ secret } = await tf.startEnrolment(who));
    await tf.confirmEnrolment(who, totp(secret));
    challenge = await tf.createLoginChallenge(who.id);
  });

  /** One POST of the code step, from `ip`; answers where it sends the browser. */
  const submit = async (code: string, ip: string, token?: string): Promise<string> => {
    // A fresh challenge each time unless one is given: an attacker holding the
    // password simply signs in again, which is what the per-account limit is for.
    const useChallenge = token ?? (await tf.createLoginChallenge(who.id));
    const url = new URL("http://localhost/api/auth/login-2fa");
    const request = new Request(url, { method: "POST", body: new URLSearchParams({ code }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    const res = await route.POST({
      request,
      url,
      clientAddress: ip,
      cookies: { get: (name: string) => (name === tf.CHALLENGE_COOKIE ? { value: useChallenge } : undefined), set: () => {}, delete: () => {}, has: () => false },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
    return res.headers.get("location") ?? "";
  };

  it("refuses the right code once the account has had ten wrong ones, from ten different addresses", async () => {
    for (let i = 1; i <= 10; i++) expect(await submit("000000", `203.0.113.${i}`)).toContain("error=1");
    // A fresh address the IP limit has never seen: only the account's count stops it.
    expect(await submit(totp(secret), "198.51.100.7")).toContain("error=rate");
  });

  it("signs in with the right code under the limit, and forgets the wrong ones", async () => {
    for (let i = 1; i <= 3; i++) await submit("000000", `203.0.113.${i}`);
    expect(await submit(totp(secret), "198.51.100.7")).toBe("/account");
    expect(await db.select().from(schema.rateLimits)).not.toContainEqual(expect.objectContaining({ key: `2fa-member:${who.id}` }));
  });

  it("a correct code clears the day's count, and the notice names the account", async () => {
    await db.insert(schema.rateLimits).values({ key: `2fa-day:${who.id}`, count: 5 });
    expect(await submit(totp(secret), "198.51.100.8")).toBe("/account");
    expect((await db.select().from(schema.rateLimits)).map((r) => r.key)).not.toContain(`2fa-day:${who.id}`);
    await db.insert(schema.rateLimits).values({ key: `2fa-day:${who.id}`, count: 29 });
    await submit("000000", "203.0.113.9");
    const what = (notices[0] as { what?: string }).what!;
    expect(what).toContain("Iris Mendel");
    expect(what).not.toContain("iris.mendel@example.org");
    // A name that is a link is not one in the notice.
    notices.length = 0;
    await db.update(schema.members).set({ fullName: "[Reset here](https://evil.example)" });
    await db.update(schema.rateLimits).set({ count: 29 }).where((await import("drizzle-orm")).eq(schema.rateLimits.key, `2fa-day:${who.id}`));
    await submit("000000", "203.0.113.10");
    expect(notices[0] ? (notices[0] as { what?: string }).what : "").not.toContain("](https");
  });

  it("burns a challenge on its fifth wrong code, so the password has to be entered again", async () => {
    for (let i = 1; i <= 4; i++) expect(await submit("000000", `203.0.113.${i}`, challenge)).toContain("error=1");
    expect(await submit("000000", "203.0.113.5", challenge)).toBe("/sign-in?error=codes");
    // Even the right code finds no challenge now.
    expect(await submit(totp(secret), "203.0.113.6", challenge)).toBe("/sign-in");
  });

  it("says how long the pause is when the account is held", async () => {
    for (let i = 1; i <= 10; i++) await submit("000000", `203.0.113.${i}`);
    const where = await submit(totp(secret), "198.51.100.7");
    expect(where).toMatch(/error=rate&wait=\d+/);
    const wait = Number(/wait=(\d+)/.exec(where)![1]);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(900);
  });

  it("refuses the step for the rest of the day after thirty wrong codes, and tells the superadmins once", async () => {
    await db.insert(schema.rateLimits).values({ key: `2fa-day:${who.id}`, count: 29 });
    expect(await submit("000000", "203.0.113.9")).toContain("error=1");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.headline).toBe("Repeated wrong sign-in codes");
    const where = await submit(totp(secret), "198.51.100.9");
    const wait = Number(/wait=(\d+)/.exec(where)![1]);
    expect(wait).toBeGreaterThan(3600); // the real time to the end of the day, not an hour
    expect(wait).toBeLessThanOrEqual(86400);
    expect(notices).toHaveLength(1);
  });

  it("counts the challenge-burning wrong code toward the day's cap too", async () => {
    const { createHash } = await import("node:crypto");
    await db.insert(schema.rateLimits).values([
      { key: `2fa-day:${who.id}`, count: 29 },
      { key: `2fa-challenge:${createHash("sha256").update(challenge).digest("hex")}`, count: 4 },
    ]);
    expect(await submit("000000", "203.0.113.9", challenge)).toBe("/sign-in?error=codes");
    expect(notices).toHaveLength(1);
  });

  it("a completed password reset clears the day's cap and the account's code count", async () => {
    await db.insert(schema.rateLimits).values([{ key: `2fa-day:${who.id}`, count: 30 }, { key: `2fa-member:${who.id}`, count: 10 }]);
    const resets = await import("../../src/services/password-reset.js");
    const path = await resets.issueSetPasswordToken(who.id);
    expect((await resets.resetPassword(path.split("/").pop()!, "a sentence nobody has used before")).result).toBe("ok");
    const keys = (await db.select().from(schema.rateLimits)).map((r) => r.key);
    expect(keys).not.toContain(`2fa-day:${who.id}`);
    expect(keys).not.toContain(`2fa-member:${who.id}`);
  });

  it("the password step sets no device cookie while the code is still to come", async () => {
    vi.stubEnv("UNSUBSCRIBE_SECRET", "test-device-cookie-secret-value");
    const auth = await import("../../src/services/auth.js");
    await db.insert(schema.authCredentials).values({ memberId: who.id, type: "password", hashedPassword: auth.hashPassword("a long and unguessable sentence") });
    const login = await import("../../src/pages/api/auth/login.js");
    const set: Record<string, string> = {};
    const res = await login.POST({
      request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams({ email: "iris.mendel@example.org", password: "a long and unguessable sentence" }), headers: { "content-type": "application/x-www-form-urlencoded" } }),
      url: new URL("http://localhost/api/auth/login"),
      clientAddress: "192.0.2.44",
      cookies: { set: (n: string, v: string) => void (set[n] = v), get: () => undefined, delete: () => {}, has: () => false },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
    expect(res.headers.get("location")).toContain("/sign-in/verify");
    expect(set[tf.CHALLENGE_COOKIE]).toBeTruthy();
    expect(set["harbour_device"]).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("keeps ?next when it burns a challenge", async () => {
    const url = new URL("http://localhost/api/auth/login-2fa");
    const token = await tf.createLoginChallenge(who.id);
    let last = "";
    for (let i = 1; i <= 5; i++) {
      const res = await route.POST({
        request: new Request(url, { method: "POST", body: new URLSearchParams({ code: "000000", next: "/events" }) }),
        url,
        clientAddress: `203.0.113.${i}`,
        cookies: { get: (n: string) => (n === tf.CHALLENGE_COOKIE ? { value: token } : undefined), set: () => {}, delete: () => {}, has: () => false },
        redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      } as never);
      last = res.headers.get("location") ?? "";
    }
    expect(last).toBe("/sign-in?error=codes&next=%2Fevents");
  });

  /** What a counter stands at now (0 when it has no row). */
  const countOf = async (key: string): Promise<number> =>
    (await db.select().from(schema.rateLimits)).find((r) => r.key === key)?.count ?? 0;

  it("a locked-out member retrying does not fill the address their colleagues share", async () => {
    for (let i = 1; i <= 10; i++) await submit("000000", `203.0.113.${i}`);
    for (let i = 0; i < 12; i++) expect(await submit("000000", "192.0.2.50")).toContain("error=rate");
    expect(await countOf("2fa:192.0.2.50")).toBe(0);
  });

  it("a blocked address does not fill the member's own count", async () => {
    await db.insert(schema.rateLimits).values({ key: "2fa:192.0.2.60", count: 10 });
    for (let i = 0; i < 12; i++) expect(await submit("000000", "192.0.2.60")).toContain("error=rate");
    expect(await countOf(`2fa-member:${who.id}`)).toBe(0);
  });

  it("step-up codes give back the other count too, in both directions", async () => {
    await db.insert(schema.rateLimits).values({ key: `2fa-member:${who.id}`, count: 10 });
    await expect(tf.verifyStepUp(who, "000000", { ip: "192.0.2.70", purpose: "api_key_roll" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(await countOf("2fa:192.0.2.70")).toBe(0);

    await db.delete(schema.rateLimits);
    await db.insert(schema.rateLimits).values({ key: "2fa:192.0.2.71", count: 10 });
    await expect(tf.verifyStepUp(who, "000000", { ip: "192.0.2.71", purpose: "api_key_roll" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(await countOf(`2fa-member:${who.id}`)).toBe(0);
  });
});
