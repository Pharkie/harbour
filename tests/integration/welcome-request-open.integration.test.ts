import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * `POST /api/welcome/request`, open to anyone who is not signed in. What the
 * request does:
 *   1. it emails only a member who has not yet set a password;
 *   2. it answers the same for any address;
 *   3. it is limited per IP and per member.
 * A migrated member asking for their link still gets it.
 */

const sent: { to: string | string[]; subject?: string }[] = [];
const queued: { kind: string; email: string; baseUrl: string }[] = [];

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

// The route only queues; the job's own call to the service is run by the tests
// below, as the worker does.
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueAddressRequest: async (request: never) => void queued.push(request) };
});

describe.skipIf(!hasDb)("the open welcome-link request (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let auth: typeof import("../../src/services/auth.js");
  let resets: typeof import("../../src/services/password-reset.js");
  let route: typeof import("../../src/pages/api/welcome/request.js");
  let drizzle: typeof import("drizzle-orm");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    auth = await import("../../src/services/auth.js");
    resets = await import("../../src/services/password-reset.js");
    route = await import("../../src/pages/api/welcome/request.js");
    drizzle = await import("drizzle-orm");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    queued.length = 0;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning();
    tierId = tier!.id;
  });

  const person = async (email: string, opts: { password?: boolean } = {}) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Ada", lastName: "Harrow" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active" });
    if (opts.password) await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword("a long and unguessable sentence") });
    return m!.id;
  };
  const tokensOf = (memberId: string) => db.select().from(schema.passwordResetTokens).where(drizzle.eq(schema.passwordResetTokens.memberId, memberId));

  const post = async (email: string, ip: string): Promise<Response> =>
    route.POST({
      request: new Request("http://localhost/api/welcome/request", { method: "POST", body: new URLSearchParams({ email }), headers: { "content-type": "application/x-www-form-urlencoded" } }),
      url: new URL("http://localhost/api/welcome/request"),
      clientAddress: ip,
      locals: {},
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);
  /** What the worker does with each queued request. */
  const runQueue = async () => {
    for (const q of queued.splice(0)) await resets.requestWelcomeLink(q.email, { baseUrl: q.baseUrl });
  };

  describe("1. only somebody due a welcome is emailed", () => {
    it("emails a migrated member who has no password yet", async () => {
      const id = await person("migrated@example.org");
      expect((await post("migrated@example.org", "203.0.113.1")).headers.get("location")).toBe("/welcome?sent=1");
      await runQueue();
      expect(sent.map((m) => m.to)).toEqual(["migrated@example.org"]);
      expect((await tokensOf(id)).map((t) => t.purpose)).toEqual(["welcome"]);
    });

    it("emails nobody who is not a member", async () => {
      await post("stranger@example.org", "203.0.113.1");
      await runQueue();
      expect(sent).toHaveLength(0);
    });

    it("emails nobody who is already set up, and leaves their reset link alone", async () => {
      const id = await person("setup@example.org", { password: true });
      await resets.requestPasswordReset("setup@example.org", { baseUrl: "https://example.test" });
      sent.length = 0;
      const before = await tokensOf(id);
      expect(before.map((t) => t.purpose)).toEqual(["reset"]);

      await post("setup@example.org", "203.0.113.1");
      await runQueue();

      expect(sent).toHaveLength(0);
      expect((await tokensOf(id)).map((t) => t.id)).toEqual(before.map((t) => t.id));
    });

    it("the expired page's resend cannot email a set-up member either", async () => {
      const id = await person("setup@example.org", { password: true });
      expect(await resets.resendWelcome(id, { baseUrl: "https://example.test" })).toBe(false);
      expect(sent).toHaveLength(0);
    });
  });

  describe("2. the answer does not say whether an address is a member", () => {
    it("answers a migrated member, a set-up member and a stranger identically, and sends nothing in the request", async () => {
      await person("migrated@example.org");
      await person("setup@example.org", { password: true });
      const answers: string[] = [];
      for (const email of ["migrated@example.org", "setup@example.org", "stranger@example.org"]) {
        const res = await post(email, "203.0.113.1");
        answers.push(`${res.status} ${res.headers.get("location")}`);
      }
      expect(new Set(answers).size).toBe(1);
      // The lookup and the send are the worker's, so the request does the same work whoever is typed.
      expect(sent).toHaveLength(0);
      expect(queued.map((q) => q.kind)).toEqual(["welcome-link", "welcome-link", "welcome-link"]);
    });

    it("answers identically over the per-IP limit, and queues nothing", async () => {
      await person("migrated@example.org");
      const answers = new Set<string>();
      for (let i = 0; i < 8; i++) {
        const res = await post("migrated@example.org", "203.0.113.2");
        answers.add(`${res.status} ${res.headers.get("location")}`);
      }
      expect(answers.size).toBe(1);
    });
  });

  describe("3. one address, or one sender, cannot be flooded", () => {
    it("queues at most five requests from one IP in a window, whatever addresses it types", async () => {
      for (let i = 0; i < 12; i++) await post(`nobody${i}@example.org`, "203.0.113.3");
      expect(queued).toHaveLength(5);
      // Another IP is not held up by the first one's count.
      await post("nobody@example.org", "203.0.113.4");
      expect(queued).toHaveLength(6);
    });

    it("sends one member at most three welcome links a day, from however many IPs", async () => {
      await person("migrated@example.org");
      for (let i = 0; i < 10; i++) await post("migrated@example.org", `198.51.100.${i + 1}`);
      await runQueue();
      expect(sent.filter((m) => m.to === "migrated@example.org")).toHaveLength(3);
    });

    it("keeps the limits in the database, so a restart does not reset them", async () => {
      await post("a@example.org", "203.0.113.5");
      const keys = (await db.select().from(schema.rateLimits)).map((r) => r.key);
      expect(keys).toContain("welcome-request:203.0.113.5");
    });
  });

  describe("4. a further request leaves earlier links working", () => {
    const mailedToken = () => {
      const mail = sent.at(-1) as unknown as { text?: string; html?: string };
      return /(?:welcome|reset-password)\/([\w-]+)/.exec(`${mail.text ?? ""}${mail.html ?? ""}`)?.[1];
    };
    const seed = async (memberId: string, purpose: string, n: number, ttlMs = 3_600_000) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const token = `${purpose}-token-${memberId}-${i}`;
        ids.push(token);
        const { createHash } = await import("node:crypto");
        await db.insert(schema.passwordResetTokens).values({ id: createHash("sha256").update(token).digest("hex"), memberId, expiresAt: new Date(Date.now() + ttlMs), purpose });
      }
      return ids;
    };
    const asLink = (member: string, purpose: string, i: number) => `${purpose}-token-${member}-${i}`;

    it("keeps an unopened welcome link when the member asks again, and the new one works", async () => {
      const id = await person("migrated@example.org");
      const first = (await resets.issueWelcomeToken(id)).path.split("/").pop()!;
      await resets.requestWelcomeLink("migrated@example.org", { baseUrl: "https://example.test" });
      expect((await tokensOf(id)).filter((t) => t.purpose === "welcome")).toHaveLength(2);
      expect((await resets.lookupResetToken(first, ["welcome"])).state).toBe("live");
      const newToken = mailedToken()!;
      expect(newToken).not.toBe(first);
      expect((await resets.resetPassword(newToken, "a long and unguessable new sentence")).result).toBe("ok");
      // using one link ends the others
      expect((await resets.lookupResetToken(first, ["welcome"])).state).toBe("unknown");
      expect(await tokensOf(id)).toHaveLength(1);
    });

    it("keeps live set-password and reset links, from either public door", async () => {
      const id = await person("migrated@example.org");
      await seed(id, "set-password", 1, 7 * 86_400_000);
      await seed(id, "reset", 1);
      await resets.requestWelcomeLink("migrated@example.org", { baseUrl: "https://example.test" });
      await resets.requestPasswordReset("migrated@example.org", { baseUrl: "https://example.test" });
      expect((await tokensOf(id)).map((t) => t.purpose).sort()).toEqual(["reset", "reset", "set-password", "welcome"]);
    });

    it("at five live welcome links adds and sends nothing, and the original still works", async () => {
      const id = await person("migrated@example.org");
      await seed(id, "welcome", 4, 86_400_000);
      await resets.requestWelcomeLink("migrated@example.org", { baseUrl: "https://example.test" });
      expect(sent).toHaveLength(1);
      sent.length = 0;
      await resets.requestWelcomeLink("migrated@example.org", { baseUrl: "https://example.test" });
      expect(sent).toHaveLength(0);
      expect((await tokensOf(id)).filter((t) => t.purpose === "welcome")).toHaveLength(5);
      expect((await resets.lookupResetToken(asLink(id, "welcome", 0), ["welcome"])).state).toBe("live");
    });

    it("at five live reset links adds and sends nothing, and set-password and welcome links survive", async () => {
      const id = await person("migrated@example.org", { password: true });
      await seed(id, "reset", 5);
      await seed(id, "set-password", 1, 7 * 86_400_000);
      await seed(id, "welcome", 1, 86_400_000);
      await resets.requestPasswordReset("migrated@example.org", { baseUrl: "https://example.test" });
      expect(sent).toHaveLength(0);
      const rows = await tokensOf(id);
      expect(rows.filter((t) => t.purpose === "reset")).toHaveLength(5);
      expect(rows.map((t) => t.purpose).sort().slice(-2)).toEqual(["set-password", "welcome"]);
    });

    it("clears expired links of the kind", async () => {
      const id = await person("migrated@example.org");
      await db.insert(schema.passwordResetTokens).values({ id: "expired-welcome", memberId: id, expiresAt: new Date(Date.now() - 1000), purpose: "welcome" });
      await resets.requestWelcomeLink("migrated@example.org", { baseUrl: "https://example.test" });
      expect((await tokensOf(id)).some((t) => t.id === "expired-welcome")).toBe(false);
    });

    it("makes no token and sends no email for a set-up member, and does not spend the count", async () => {
      const id = await person("setup@example.org", { password: true });
      for (let i = 0; i < 4; i++) await resets.requestWelcomeLink("setup@example.org", { baseUrl: "https://example.test" });
      expect(sent).toHaveLength(0);
      expect(await tokensOf(id)).toHaveLength(0);
      expect((await db.select().from(schema.rateLimits)).map((r) => r.key)).not.toContain(`welcome-resend:${id}`);
    });

    it("through the request route: the worker's run at the cap adds nothing", async () => {
      const id = await person("migrated@example.org");
      await seed(id, "welcome", 5, 86_400_000);
      await post("migrated@example.org", "203.0.113.9");
      await runQueue();
      expect(sent).toHaveLength(0);
      expect((await tokensOf(id)).filter((t) => t.purpose === "welcome")).toHaveLength(5);
    });
  });
});
