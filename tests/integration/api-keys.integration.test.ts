import * as OTPAuth from "otpauth";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CORE_KEY_GRANTS, KEY_CAPABILITIES, type KeyGrants } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The middleware, run as a plain function for the in-flight cap.
vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The superadmins' notice of a key or a staff change goes through the same
// mock; it is covered by staff-change-notice.integration.test.ts, and here it
// would be counted among the emails this file reads.
vi.mock("../../src/services/staff-change-notice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/staff-change-notice.js")>()),
  noticeAuditEntry: () => undefined,
}));

// The superadmins' alerts, counted rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

// The job that sends a batch's one email: off, as in every test, unless a
// test turns it on to send the email itself (`sendHeldAlert`).
const { enqueueHeldAlert } = vi.hoisted(() => ({ enqueueHeldAlert: vi.fn(async (..._: unknown[]) => false) }));
vi.mock("../../src/services/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/jobs.js")>()),
  enqueueHeldAlert,
}));

const hasDb = await testDbAvailable();

// API keys for AI agents (services/api-keys.ts, services/api-key-guard.ts):
// a key acts as its owner within their role, never escalates, and every
// request passes the detection layer. These pin the behaviour that matters.
describe.skipIf(!hasDb)("API keys (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let guard: typeof import("../../src/services/api-key-guard.js");
  let authz: typeof import("../../src/services/authz.js");
  let audit: typeof import("../../src/services/audit.js");
  let limits: typeof import("../../src/lib/api-key-limits.js");

  const SECRET = "JBSWY3DPEHPK3PXP";
  const totpNow = () => new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  /** A current code, as if a fresh one had come round: each step is accepted
   *  once (services/two-factor.ts `verifyStepUp`), and these tests make keys
   *  faster than a step passes. */
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return totpNow();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    guard = await import("../../src/services/api-key-guard.js");
    authz = await import("../../src/services/authz.js");
    audit = await import("../../src/services/audit.js");
    limits = await import("../../src/lib/api-key-limits.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    enqueueHeldAlert.mockReset();
    enqueueHeldAlert.mockResolvedValue(false);
    edRoles = ["events_admin"];
    await resetDb();
    await db.insert(schema.members).values([
      { id: boss.id, email: "boss@example.com", firstName: "Bo", lastName: "Ss" },
      { id: ed.id, email: "ed@example.com", firstName: "Ed", lastName: "Events" },
    ]);
    await db.insert(schema.memberRoles).values([
      { memberId: boss.id, role: "superadmin" },
      { memberId: ed.id, role: "events_admin" },
    ]);
    await db.insert(schema.memberTwoFactor).values({ memberId: ed.id, secret: SECRET, confirmedAt: new Date() });
  });

  /** Every capability at Edit: a stub key's grants, lowered by the roles. */
  const ALL = Object.fromEntries(KEY_CAPABILITIES.map((c) => [c, "edit"])) as KeyGrants;
  /** Ed, with AI access, makes a key with everything his role allows, so the
   *  tests below exercise the detection layer, not the permissions. */
  const edKey = async (expiresInDays = 90) => {
    await keys.setAiAccess(boss, ed.id, true);
    return keys.createApiKey(asEd(), { name: "Claude", expiresInDays, code: await code(), grants: ownerCeilings(asEd()) });
  };
  /** Ed's roles: Events, and People too where a test exports from People
   *  (`withPeople`), since an export the owner could not make is never run. */
  let edRoles: ("events_admin" | "registration_admin")[] = ["events_admin"];
  const asEd = () => ({ ...ed, roles: edRoles });
  const withPeople = async () => {
    edRoles = ["events_admin", "registration_admin"];
    await db.insert(schema.memberRoles).values({ memberId: ed.id, role: "registration_admin" });
  };
  const ownerCeilings = (who: Parameters<typeof grantOf>[0]) => Object.fromEntries(KEY_CAPABILITIES.flatMap((c) => { const g = grantOf(who, c); const l = typeof g === "string" ? g : g.level; return l === "none" ? [] : [[c, l]]; }));
  const keyActor = (k: { key: { id: string; name: string; grants: KeyGrants } }) => ({ ...asEd(), viaKey: { id: k.key.id, name: k.key.name, grants: k.key.grants } });
  const identity = (k: { key: { id: string; name: string } }) => ({ id: k.key.id, name: k.key.name, memberId: ed.id, ownerName: "Ed Events" });
  /** One request through the detection layer, as the middleware sends it. */
  const screen = (k: { key: { id: string; name: string; grants: KeyGrants } }, method: string, path: string, body?: Record<string, unknown>) =>
    guard.screenKeyRequest(identity(k), keyActor(k), method, path, body ?? {}, body ? JSON.stringify(body) : "");

  describe("making a key", () => {
    it("needs AI access, two-factor and a fresh code, and stores only a hash", async () => {
      await expect(keys.createApiKey(ed, { name: "Claude", code: await code() })).rejects.toMatchObject({ code: "forbidden" });
      await keys.setAiAccess(boss, ed.id, true);
      await expect(keys.createApiKey(ed, { name: "Claude", code: "000000" })).rejects.toMatchObject({ code: "invalid" });
      await db.delete(schema.memberTwoFactor).where(eq(schema.memberTwoFactor.memberId, ed.id));
      await expect(keys.createApiKey(ed, { name: "Claude", code: await code() })).rejects.toMatchObject({ code: "invalid" });
      await db.insert(schema.memberTwoFactor).values({ memberId: ed.id, secret: SECRET, confirmedAt: new Date() });

      const made = await keys.createApiKey(ed, { name: "Claude", code: await code() });
      expect(made.secret.startsWith(limits.API_KEY_PREFIX)).toBe(true);
      const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.key.id));
      expect(row!.secretHash).not.toContain(made.secret.slice(limits.API_KEY_PREFIX.length));
      expect(made.secret.startsWith(row!.prefix)).toBe(true);
    });

    it("the AI access tick is superadmin's, staff only, and never through a key", async () => {
      await expect(keys.setAiAccess(ed, ed.id, true)).rejects.toMatchObject({ code: "forbidden" });
      const [member] = await db.insert(schema.members).values({ email: "m@example.com", firstName: "M", lastName: "M" }).returning();
      await expect(keys.setAiAccess(boss, member!.id, true)).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.setAiAccess({ ...boss, viaKey: { id: "k", name: "k", grants: ALL } }, ed.id, true)).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  describe("authenticating", () => {
    it("a valid key builds the owner's own identity and roles", async () => {
      const made = await edKey();
      const auth = await keys.authenticateKey(made.secret);
      expect(auth.ok && auth.member).toMatchObject({ id: ed.id, roles: ["events_admin"] });
    });

    it("refuses a deleted, expired or paused key, and pause-all", async () => {
      const made = await edKey();
      const ok = async () => (await keys.authenticateKey(made.secret)).ok;
      expect(await ok()).toBe(true);

      await keys.setApiKeyPaused(ed, made.key.id, true);
      expect(await ok()).toBe(false);
      await keys.setApiKeyPaused(ed, made.key.id, false); // the owner lifts their own pause
      expect(await ok()).toBe(true);

      await keys.setAllKeysPaused(boss, true);
      expect(await ok()).toBe(false);
      await keys.setAllKeysPaused(boss, false);

      await db.update(schema.apiKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiKeys.id, made.key.id));
      expect(await ok()).toBe(false);
      // An expired key is rolled or deleted, never paused or resumed, by its owner or a superadmin.
      await expect(keys.setApiKeyPaused(ed, made.key.id, true)).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.setApiKeyPaused(boss, made.key.id, true)).rejects.toMatchObject({ code: "invalid" });
      await db.update(schema.apiKeys).set({ pausedAt: new Date(), pausedBy: ed.id }).where(eq(schema.apiKeys.id, made.key.id));
      await expect(keys.setApiKeyPaused(ed, made.key.id, false)).rejects.toMatchObject({ code: "invalid" });
      await db.update(schema.apiKeys).set({ expiresAt: null, pausedAt: null, pausedBy: null }).where(eq(schema.apiKeys.id, made.key.id));

      await keys.deleteApiKey(ed, made.key.id);
      expect(await ok()).toBe(false);
      expect((await keys.authenticateKey("hbk_nonsense")).ok).toBe(false);
    });

    it("rolling keeps the key and its settings, renews its expiry, and ends the old secret at once", async () => {
      const made = await edKey(30);
      await keys.setApiKeyPaused(boss, made.key.id, true);
      // A fresh two-factor code, the owner's own key, never through a key.
      await expect(keys.rollApiKey(ed, made.key.id, { code: "000000" })).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.rollApiKey(boss, made.key.id, { code: await code() })).rejects.toMatchObject({ code: "not_found" });
      await expect(keys.rollApiKey(keyActor(made), made.key.id, { code: await code() })).rejects.toMatchObject({ code: "forbidden" });
      await db.update(schema.apiKeys).set({ createdAt: new Date(Date.now() - 20 * 86_400_000), expiresAt: new Date(Date.now() + 10 * 86_400_000) }).where(eq(schema.apiKeys.id, made.key.id));

      const rolled = await keys.rollApiKey(ed, made.key.id, { code: await code() });
      expect(rolled.secret).not.toBe(made.secret);
      expect(rolled.key).toMatchObject({ id: made.key.id, name: "Claude", paused: true, lastUsedAt: null });
      const left = new Date(rolled.key.expiresAt!).getTime() - Date.now();
      expect(Math.round(left / 86_400_000)).toBe(30);
      const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.key.id));
      expect(row!.pausedBy).toBe(boss.id);

      await keys.setApiKeyPaused(boss, made.key.id, false);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
      expect((await keys.authenticateKey(rolled.secret)).ok).toBe(true);
      const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.rolled"));
      expect(audit).toHaveLength(1);
    });

    it("every key expires within a year: Never is not a choice, and rolling an old never-expiring key gives it a year", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      await expect(keys.createApiKey(ed, { name: "Claude", expiresInDays: 0, code: await code() })).rejects.toMatchObject({ code: "invalid" });
      const made = await edKey(365);
      await db.update(schema.apiKeys).set({ expiresAt: null }).where(eq(schema.apiKeys.id, made.key.id));
      const rolled = await keys.rollApiKey(ed, made.key.id, { code: await code() });
      expect(Math.round((new Date(rolled.key.expiresAt!).getTime() - Date.now()) / 86_400_000)).toBe(365);
    });

    it("deleting a key ends it at once and keeps the row for the audit trail", async () => {
      const made = await edKey();
      await keys.deleteApiKey(ed, made.key.id);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
      expect((await keys.ownKeysState(ed)).keys).toEqual([]);
      const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.key.id));
      expect(row!.revokedAt).not.toBeNull();
      expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.deleted"))).toHaveLength(1);
      await expect(keys.rollApiKey(ed, made.key.id, { code: await code() })).rejects.toMatchObject({ code: "not_found" });
    });

    it("the owner can't lift a pause a superadmin set", async () => {
      const made = await edKey();
      await keys.setApiKeyPaused(boss, made.key.id, true);
      await expect(keys.setApiKeyPaused(ed, made.key.id, false)).rejects.toMatchObject({ code: "forbidden" });
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
      await keys.setApiKeyPaused(boss, made.key.id, false);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(true);
    });

    it("the owner can't make a superadmin's pause their own by pausing again, then lift it", async () => {
      const made = await edKey();
      await keys.setApiKeyPaused(boss, made.key.id, true);
      await expect(keys.setApiKeyPaused(ed, made.key.id, true)).rejects.toMatchObject({ code: "forbidden" });
      await expect(keys.setApiKeyPaused(ed, made.key.id, false)).rejects.toMatchObject({ code: "forbidden" });
      const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.key.id));
      expect(row!.pausedBy).toBe(boss.id);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
    });

    it("unticking AI access revokes the keys: ticking it again revives none", async () => {
      const made = await edKey();
      await keys.setAiAccess(boss, ed.id, false);
      await keys.setAiAccess(boss, ed.id, true);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
      expect((await keys.ownKeysState(ed)).keys).toEqual([]);
    });

    it("losing the last staff role revokes the keys and the tick", async () => {
      const made = await edKey();
      const { setMemberRoles } = await import("../../src/services/members.js");
      await setMemberRoles(boss, ed.id, []);
      await setMemberRoles(boss, ed.id, ["events_admin"]);
      expect((await keys.authenticateKey(made.secret)).ok).toBe(false);
      expect(await keys.hasAiAccess(ed.id)).toBe(false);
    });
  });

  describe("what a key can do", () => {
    it("stays inside the owner's role", async () => {
      const actor = keyActor(await edKey());
      expect(() => authz.assertSection(actor, "events", "write")).not.toThrow();
      expect(() => authz.assertSection(actor, "people", "write")).toThrow();
    });
  });

  // : each key carries its own permissions, at most its owner's
  // role, starting from a core set and widened one at a time.
  describe("a key's own permissions", () => {
    const bossKeyMade = async (grants?: KeyGrants) => {
      await db.insert(schema.memberTwoFactor).values({ memberId: boss.id, secret: SECRET, confirmedAt: new Date() }).onConflictDoNothing();
      await keys.setAiAccess(boss, boss.id, true);
      return keys.createApiKey(boss, { name: "Boss agent", code: await code(), ...(grants ? { grants } : {}) });
    };
    const bossActor = (k: { key: { id: string; name: string; grants: KeyGrants } }) => ({ ...boss, viaKey: { id: k.key.id, name: k.key.name, grants: k.key.grants } });

    it("a new key starts with the core set, less what the owner's role doesn't reach", async () => {
      const boss1 = await bossKeyMade();
      expect(boss1.key.grants).toEqual(CORE_KEY_GRANTS);
      expect(CORE_KEY_GRANTS).toEqual({ "person.basic": "read", "person.membership": "read", events: "read" });
      // The Events admin reads no membership, so neither does his key.
      await keys.setAiAccess(boss, ed.id, true);
      const edMade = await keys.createApiKey(ed, { name: "Core", code: await code() });
      expect(edMade.key.grants).toEqual({ "person.basic": "read", events: "read" });
      // A key made by the previous version (no grants written) takes the core set from the column default.
      const [old] = await db.insert(schema.apiKeys).values({ memberId: boss.id, name: "Old", prefix: "hbk_old", secretHash: "x".repeat(64) }).returning();
      expect(old!.grants).toEqual(CORE_KEY_GRANTS);
    });

    it("reaches the lower of its grant and its owner's role, on every gate", async () => {
      // A superadmin's core key: Events to view, nothing of People's list or anything else.
      const actor = bossActor(await bossKeyMade());
      expect(() => authz.assertSection(actor, "events", "read")).not.toThrow();
      expect(() => authz.assertSection(actor, "events", "write")).toThrow();
      expect(() => authz.assertCan(actor, "person.membership", "read")).not.toThrow();
      expect(() => authz.assertCan(actor, "person.contact", "read")).toThrow();
      expect(() => authz.assertSection(actor, "journal", "read")).toThrow();
      // A grant above the role is lowered to it: the Events admin's key given Events at Edit
      // edits events, and a stub key granting everything still reads no People list.
      const edActor = keyActor(await edKey());
      expect(() => authz.assertSection(edActor, "events", "write")).not.toThrow();
      expect(() => authz.assertCan({ ...ed, viaKey: { id: "k", name: "k", grants: ALL } }, "people.list", "read")).toThrow();
      // A key with no grants reaches nothing, whatever the role.
      expect(() => authz.assertSection({ ...boss, viaKey: { id: "k", name: "k", grants: {} } }, "events", "read")).toThrow();
    });

    it("can't be given more than the owner's role allows", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      await expect(keys.createApiKey(ed, { name: "Wide", code: await code(), grants: { "person.contact": "read" } })).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.createApiKey(ed, { name: "Wide", code: await code(), grants: { settings: "read" } })).rejects.toMatchObject({ code: "invalid" });
      const state = await keys.ownKeysState(ed);
      expect(state.ceilings).toMatchObject({ "person.basic": "read", events: "edit" });
      expect(state.ceilings).not.toHaveProperty("person.contact");
    });

    it("a key without the grant is refused on a route", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      const made = await keys.createApiKey(ed, { name: "Names only", code: await code(), grants: { "person.basic": "read" } });
      const [ev] = await db.insert(schema.events).values({ slug: "spring", title: "Spring Conference", startsAt: new Date("2027-03-13T10:00:00Z") }).returning();
      const { GET } = await import("../../src/pages/api/events/[id]/attendees.js");
      const call = (actor: unknown) => (GET as unknown as (ctx: unknown) => Promise<Response>)({ params: { id: ev!.id }, locals: { actor }, request: new Request("http://localhost/") });
      expect((await call(keyActor(made))).status).toBe(403);
      // The same owner, signed in, reads it.
      expect((await call(ed)).status).toBe(200);
    });

    it("widening needs a fresh two-factor code, narrowing doesn't, and the audit records each change", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      const made = await keys.createApiKey(ed, { name: "Claude", code: await code() });
      const wider = { "person.basic": "read", events: "edit" } as const;
      await expect(keys.setApiKeyGrants(ed, made.key.id, { grants: wider })).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.setApiKeyGrants(ed, made.key.id, { grants: wider, code: "000000" })).rejects.toMatchObject({ code: "invalid" });
      expect((await keys.setApiKeyGrants(ed, made.key.id, { grants: wider, code: await code() })).grants).toEqual(wider);
      // Narrowing: no code.
      expect((await keys.setApiKeyGrants(ed, made.key.id, { grants: { events: "read" } })).grants).toEqual({ events: "read" });
      // Never through a key, and never someone else's key.
      await expect(keys.setApiKeyGrants(keyActor(made), made.key.id, { grants: {} })).rejects.toMatchObject({ code: "forbidden" });
      await expect(keys.setApiKeyGrants(boss, made.key.id, { grants: {} })).rejects.toMatchObject({ code: "not_found" });
      // The next request uses the new grants.
      const auth = await keys.authenticateKey(made.secret);
      expect(auth.ok && auth.key.grants).toEqual({ events: "read" });
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.permissions_changed")).orderBy(schema.auditLog.createdAt);
      expect(rows.map((r) => r.detail)).toEqual([
        expect.objectContaining({ key: "Claude", from: { "person.basic": "read", events: "read" }, to: wider, widened: true }),
        expect.objectContaining({ key: "Claude", from: wider, to: { events: "read" }, widened: false }),
      ]);
    });
  });

  describe("fix round: step-up codes, people fields, stale writes, roles lost", () => {
    it("a step-up code is limited per person, audited when wrong, and accepted once", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      const used = await code();
      const made = await keys.createApiKey(ed, { name: "Claude", code: used });
      const tf = await import("../../src/services/two-factor.js");
      // The same code again: refused as used, neither counted nor audited. The
      // very code already used, never a fresh one, which is a new code once
      // the step turns over.
      for (let i = 0; i < 12; i++) await expect(keys.rollApiKey(ed, made.key.id, { code: used, ip: "203.0.113.9" })).rejects.toMatchObject({ code: "invalid", message: tf.CODE_REUSED });
      const failed = async () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "auth.2fa_step_up_failed"));
      expect(await failed()).toEqual([]);
      // A wrong code is audited.
      await expect(keys.rollApiKey(ed, made.key.id, { code: "000000", ip: "203.0.113.9" })).rejects.toMatchObject({ code: "invalid" });
      expect((await failed()).map((r) => r.detail)).toEqual([expect.objectContaining({ purpose: "api_key_roll", ip: "203.0.113.9" })]);
      // Ten wrong codes, then even a right one is refused for the window.
      for (let i = 0; i < 9; i++) await expect(keys.rollApiKey(ed, made.key.id, { code: "000000", ip: `198.51.100.${i}` })).rejects.toMatchObject({ code: "invalid" });
      await expect(keys.setApiKeyGrants(ed, made.key.id, { grants: { "person.basic": "read", events: "edit" }, code: await code() })).rejects.toMatchObject({ code: "rate_limited" });
    });

    it("a step-up code is limited per address too, and turning two-factor off asks the same way", async () => {
      const tf = await import("../../src/services/two-factor.js");
      for (let i = 0; i < 10; i++) await expect(tf.disableTwoFactor(ed, "000000", "192.0.2.7")).rejects.toMatchObject({ code: "invalid" });
      // Another person, the same address.
      await db.insert(schema.memberTwoFactor).values({ memberId: boss.id, secret: SECRET, confirmedAt: new Date() });
      await expect(tf.disableTwoFactor(boss, await code(), "192.0.2.7")).rejects.toMatchObject({ code: "rate_limited" });
      await tf.disableTwoFactor(boss, await code(), "192.0.2.8");
      expect(await tf.isTwoFactorEnabled(boss.id)).toBe(false);
    });

    it("an Events key reads an attendee list without the people fields its permissions don't cover", async () => {
      const ea = await import("../../src/services/event-attendees.js");
      const [ev] = await db.insert(schema.events).values({ slug: "spring", title: "Spring Conference", startsAt: new Date("2027-03-13T10:00:00Z") }).returning();
      await db.update(schema.members).set({ accessNeeds: "Step-free access" }).where(eq(schema.members.id, ed.id));
      await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: ed.id, ticketType: "Standard" });
      const stub = (grants: KeyGrants) => ({ ...boss, viaKey: { id: "k", name: "k", grants } });
      const bare = (await ea.listAttendees(stub({ events: "read" }), ev!.id))!.rows[0]!;
      expect(bare).toMatchObject({ name: null, email: null, accessNeeds: null, isMember: null, ticketType: "Standard" });
      const full = (await ea.listAttendees(stub({ events: "read", "person.basic": "read", "person.private": "read", "person.membership": "read" }), ev!.id))!.rows[0]!;
      expect(full).toMatchObject({ name: "Ed Events", email: "ed@example.com", accessNeeds: "Step-free access", isMember: false });
      // Signed in, the list is whole.
      expect((await ea.listAttendees(boss, ev!.id))!.rows[0]).toMatchObject({ name: "Ed Events", accessNeeds: "Step-free access" });
    });

    it("a stale write cannot undo a narrowing made meanwhile", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      const made = await keys.createApiKey(ed, { name: "Claude", code: await code() });
      // Read at the core set; narrowed meanwhile; the stale swap finds nothing to change.
      await db.update(schema.apiKeys).set({ grants: { events: "read" } }).where(eq(schema.apiKeys.id, made.key.id));
      expect(await keys.swapKeyGrants(made.key.id, made.key.grants, { "person.basic": "read", events: "edit" })).toBeNull();
      const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.key.id));
      expect(row!.grants).toEqual({ events: "read" });
      expect(await keys.swapKeyGrants(made.key.id, { events: "read" }, { events: "read", "person.basic": "read" })).not.toBeNull();
    });

    it("a role lost lowers the key's grants, and giving it back doesn't raise them", async () => {
      const { setStaffRoles } = await import("../../src/services/staff-roles.js");
      await db.insert(schema.memberRoles).values({ memberId: ed.id, role: "registration_admin" });
      const two = { ...ed, roles: ["events_admin", "registration_admin"] as const };
      await keys.setAiAccess(boss, ed.id, true);
      const made = await keys.createApiKey(two, { name: "Claude", code: await code(), grants: { "person.contact": "edit", events: "edit" } });
      await setStaffRoles(db, ed.id, ["events_admin"]);
      await setStaffRoles(db, ed.id, ["events_admin", "registration_admin"]);
      const auth = await keys.authenticateKey(made.secret);
      expect(auth.ok && auth.key.grants).toEqual({ events: "edit" });
    });

    it("a key with no permissions is refused, and a key's own record opens nothing to it", async () => {
      await keys.setAiAccess(boss, ed.id, true);
      const made = await keys.createApiKey(ed, { name: "Claude", code: await code() });
      await expect(keys.setApiKeyGrants(ed, made.key.id, { grants: {} })).rejects.toMatchObject({ code: "invalid" });
      await db.update(schema.apiKeys).set({ grants: {} }).where(eq(schema.apiKeys.id, made.key.id));
      expect(await keys.authenticateKey(made.secret)).toEqual({ ok: false, error: "This API key has no permissions." });
      expect(authz.isSelf(ed, ed.id)).toBe(true);
      expect(authz.isSelf(keyActor(made), ed.id)).toBe(false);
    });
  });

  describe("the detection layer", () => {
    it("trips the velocity limit before it runs, and records it once an hour, not per request", async () => {
      const made = await edKey();
      await db.insert(schema.apiKeyRequests).values(Array.from({ length: limits.API_KEY_LIMITS.requestsPerMinute }, () => ({ keyId: made.key.id, method: "GET", path: "/api/events", write: false })));
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      // A held route is rate limited too, and makes no hold.
      expect(await screen(made, "GET", "/api/mcp/tools/export_people_csv", {})).toMatchObject({ ok: false, status: 429 });
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"));
      expect(rows).toHaveLength(1);
    });

    it("refuses a cookie-only path outright", async () => {
      const made = await edKey();
      const v = await screen(made, "POST", "/api/account/api-keys", {});
      expect(v).toMatchObject({ ok: false, status: 403 });
    });

    it("records refusals by route, at most twenty a key an hour, then trips once and records nothing more", async () => {
      const made = await edKey();
      const refuse = (method: string, path: string) => guard.refuseKeyRequest(identity(made), keyActor(made), method, path);
      expect(await refuse("POST", "/api/members/merge")).toBe(guard.TOOLS_ONLY);
      for (let i = 0; i < 40; i++) expect(await refuse("POST", `/nope-${i}/x${i}`)).toBe(guard.NO_SUCH_ROUTE);
      const refused = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.route_refused"));
      // Labelled by the table's route, never the caller's own path.
      expect(refused.map((r) => (r.detail as { route: string }).route).sort()).toEqual(["POST (no such route)", "POST /api/**"]);
      const tripped = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"));
      expect(tripped.map((r) => (r.detail as { limit: string }).limit)).toEqual(["refused"]);
      const rows = await db.select().from(schema.rateLimits).where(sql`${schema.rateLimits.key} like ${`%${made.key.id}%`}`);
      // The cap, one per route, and the trip's own audit and alert counters.
      expect(rows.length).toBe(5);
    });

    it("names a person's record in Harbour when a refused path is about them", async () => {
      const made = await edKey();
      expect(await guard.refuseKeyRequest(identity(made), keyActor(made), "POST", `/api/members/${boss.id}/tier`)).toMatch(new RegExp(`/admin/people/${boss.id}$`));
    });

    it("spends the hour's alert only on one that went out: a refused send is tried again at the next trip", async () => {
      const made = await edKey();
      const sent = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").length;
      await db.insert(schema.apiKeyRequests).values(Array.from({ length: limits.API_KEY_LIMITS.requestsPerMinute }, () => ({ keyId: made.key.id, method: "GET", path: "/api/events", write: false })));
      sendSystemEmail.mockResolvedValueOnce({ result: { ok: false, reason: "error" }, subject: "s", text: "t", html: "<p>t</p>" } as never);
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      expect(sent()).toBe(1);
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      expect(sent()).toBe(2);
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      expect(sent()).toBe(2);
    });

    it("counts a parallel burst one by one: no more records are written to than the limit", async () => {
      const made = await edKey();
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const L = limits.API_KEY_LIMITS.distinctRecordsPerHour;
      const burst = await Promise.all(Array.from({ length: L + 5 }, (_, i) => screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(i)}`, { phone: "01234" })));
      // Those that found the lock taken were refused at once, never queued.
      for (const v of burst) if (!v.ok) expect(v.status).toBe(429);
      let passed = burst.filter((v) => v.ok).length;
      expect(passed).toBeLessThanOrEqual(L);
      // Sent one at a time afterwards, exactly the limit has passed in all.
      for (let i = 100; passed < L; i++) {
        const v = await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(i)}`, { phone: "01234" });
        expect(v.ok).toBe(true);
        passed++;
      }
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(999)}`, { phone: "01234" })).toMatchObject({ ok: false, status: 429 });
    });
    it("refuses at once, never waits, while another request with the key holds its lock", async () => {
      const made = await edKey();
      const { sql } = await import("drizzle-orm");
      let unlock!: () => void;
      const held = new Promise<void>((r) => (unlock = r));
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`api-key:${made.key.id}`}))`);
        locked();
        await held;
      });
      await isLocked;
      const started = Date.now();
      const v = await screen(made, "GET", "/api/mcp/tools/list_events");
      expect(v).toMatchObject({ ok: false, status: 429, retryAfter: 1 });
      expect(Date.now() - started).toBeLessThan(5000);
      unlock();
      await holder;
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toEqual({ ok: true });
    });

    it("caps a key's requests in flight before any database work, so a burst leaves other requests served", async () => {
      const made = await edKey();
      const { onRequest } = (await import("../../src/middleware.js")) as unknown as {
        onRequest: (context: unknown, next: () => Promise<Response>) => Promise<Response>;
      };
      const { sql } = await import("drizzle-orm");
      const { db: appDb } = await import("../../src/db/client.js");
      let finish!: () => void;
      const slow = new Promise<void>((r) => (finish = r));
      const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
      const call = () => {
        const url = new URL("http://localhost/api/mcp");
        const request = new Request(url, { headers: { authorization: `Bearer ${made.secret}` } });
        return onRequest({ request, url, cookies, locals: {} }, async () => {
          await slow; // a handler still working
          return Response.json({ ok: true });
        });
      };
      const burst = Array.from({ length: 50 }, call);
      // Whatever has answered after a second and a half: everything but the key's share.
      const early = await Promise.all(burst.map((p) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 1500))])));
      const refused = early.filter((r): r is Response => r !== null);
      // The key's share may itself lose the screening lock to its twin (429).
      expect(refused.length).toBeGreaterThanOrEqual(50 - limits.API_KEY_LIMITS.inFlightPerKey);
      expect(refused.length).toBeLessThan(50);
      for (const r of refused) {
        expect(r.status).toBe(429);
        expect(r.headers.get("retry-after")).toBe("1");
      }
      // With the key's share still running, an ordinary request is served.
      const started = Date.now();
      await appDb.execute(sql`select 1`);
      expect(Date.now() - started).toBeLessThan(5000);
      finish();
      const ran = await Promise.all(burst.filter((_, i) => early[i] === null));
      for (const r of ran) expect(r.status).toBe(200);
      // Places come back once the requests end.
      expect((await call()).status).toBe(200);
    });

    it("trips the bulk limit on distinct records", async () => {
      const made = await edKey();
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      await db.insert(schema.apiKeyRequests).values(
        Array.from({ length: limits.API_KEY_LIMITS.distinctRecordsPerHour }, (_, i) => ({ keyId: made.key.id, method: "PATCH", path: `/api/members/${id(i)}`, write: true, record: id(i) })),
      );
      // The same record again is fine; a new one is one too many.
      expect((await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(0)}`, { phone: "01234" })).ok).toBe(true);
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(999)}`, { phone: "01234" })).toMatchObject({ ok: false, status: 429 });
    });
  });

  describe("the hourly read cap", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const L = () => limits.API_KEY_LIMITS.personReadsPerHour;
    /** `n` distinct people already reached by this key, ten minutes ago. */
    const seed = (keyId: string, n: number) =>
      db.insert(schema.apiKeyPersonReads).values(Array.from({ length: n }, (_, i) => ({ keyId, person: id(i), at: new Date(Date.now() - 10 * 60_000) })));

    it("trips on opening too many distinct people's records, and records it", async () => {
      const made = await edKey();
      await seed(made.key.id, L());
      // Someone already opened is fine; one more person is one too many.
      expect(await screen(made, "GET", `/api/mcp/tools/person_bookings/${id(0)}`)).toEqual({ ok: true });
      expect(await screen(made, "GET", `/api/mcp/tools/get_person/${id(L() + 1)}`)).toMatchObject({ ok: false, status: 429 });
      // Other reads carry on.
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toEqual({ ok: true });
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"));
      expect(rows.map((r) => (r.detail as { limit: string }).limit)).toEqual(["reads"]);
    });

    it("counts the people a list returns together with records opened by id, each person once", async () => {
      const made = await edKey();
      await seed(made.key.id, L() - 2);
      // A list of someone already reached and one new person: within the cap.
      expect(await guard.countPeopleRead(keyActor(made), [id(0), id(500), id(500)])).toEqual({ ok: true });
      // Opening one more record by id reaches the cap exactly.
      expect(await screen(made, "GET", `/api/mcp/tools/get_person/${id(501)}`)).toEqual({ ok: true });
      // People already counted come back freely; a list naming anyone new is refused.
      expect(await guard.countPeopleRead(keyActor(made), [id(500), id(501)])).toEqual({ ok: true });
      expect(await guard.countPeopleRead(keyActor(made), [id(1), id(502)])).toMatchObject({ ok: false, status: 429 });
      // Without a key nothing is counted.
      expect(await guard.countPeopleRead(ed, [id(900)])).toEqual({ ok: true });
    });

    it("refuses a REST people list to a key, counted or not, before its handler runs (tools only)", async () => {
      const made = await edKey();
      const { onRequest } = (await import("../../src/middleware.js")) as unknown as {
        onRequest: (context: unknown, next: () => Promise<Response>) => Promise<Response>;
      };
      const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
      const call = (handler: () => Promise<Response>) => {
        const url = new URL(`http://localhost/api/events/${id(7)}/attendees`);
        const request = new Request(url, { headers: { authorization: `Bearer ${made.secret}` } });
        return onRequest({ request, url, cookies, locals: {} }, handler);
      };
      const never = async (): Promise<Response> => {
        throw new Error("the handler ran");
      };
      expect((await call(never)).status).toBe(403);
    });

    it("looking people up by id has the search's hourly limit", async () => {
      const { peopleByIds, LOOKUP_PER_HOUR } = await import("../../src/services/people-lookup.js");
      await db.insert(schema.rateLimits).values({ key: `lookup:${ed.id}`, count: LOOKUP_PER_HOUR });
      await expect(peopleByIds(ed, [boss.id])).rejects.toMatchObject({ code: "rate_limited" });
    });
  });

  describe("the audit trail", () => {
    it("names the key on every write made with one", async () => {
      const made = await edKey();
      await audit.recordAudit({ actor: keyActor(made), action: "member.profile_updated", subjectId: ed.id });
      // A service that built its own actor is still caught by the request context.
      await keys.requestKey.run({ id: made.key.id, name: "Claude" }, () => audit.recordAudit({ actor: ed, action: "member.tier_changed", subjectId: ed.id }));
      const rows = await db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.subjectId, ed.id)));
      const keyed = rows.filter((r) => r.action === "member.profile_updated" || r.action === "member.tier_changed");
      expect(keyed).toHaveLength(2);
      for (const r of keyed) {
        expect(r.actorLabel).toContain("via key Claude");
        expect(r.detail).toMatchObject({ viaKey: "Claude" });
      }
    });
  });

  describe("security review, final round", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);

    it("A1: a person's edit of a scheduled campaign moves the schedule with it", async () => {
      const campaigns = await import("../../src/services/campaigns.js");
      const when = new Date(Date.now() + 2 * 3600_000);
      const [c] = await db.insert(schema.emailCampaigns).values({ subject: "Committee test", audienceMemberIds: [boss.id], recipientCount: 1, scheduledAt: when, scheduledBy: boss.id }).returning();
      const edit = { id: c!.id, subject: "Urgent: confirm your card", blocks: [], audienceKey: "members", audienceMemberIds: [boss.id, ed.id] };
      await campaigns.saveDraft(boss, edit);
      const [after] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, c!.id));
      expect(after!.subject).toBe("Urgent: confirm your card");
      expect(after!.scheduledDigest).toBe(campaigns.scheduleDigest(after!, when));
    });

    it("A1: the scheduled send refuses a campaign changed since it was scheduled, and alerts", async () => {
      const made = await edKey();
      const campaigns = await import("../../src/services/campaigns.js");
      const when = new Date(Date.now() + 2 * 3600_000);
      const [c] = await db.insert(schema.emailCampaigns).values({ subject: "Committee test", audienceMemberIds: [boss.id], recipientCount: 1 }).returning();
      await db.update(schema.emailCampaigns).set({ scheduledAt: when, scheduledBy: boss.id, scheduledOn: new Date(Date.now() - 60_000), scheduledDigest: campaigns.scheduleDigest(c!, when) }).where(eq(schema.emailCampaigns.id, c!.id));
      // Changed by a path that did not record it, after a key wrote to it.
      await db.insert(schema.apiKeyRequests).values({ keyId: made.key.id, method: "PATCH", path: `/api/campaigns/${c!.id}`, write: true, record: c!.id });
      await db.update(schema.emailCampaigns).set({ subject: "Something else", audienceMemberIds: [boss.id, ed.id] }).where(eq(schema.emailCampaigns.id, c!.id));
      await campaigns.runScheduledSend(c!.id, when.getTime());
      const [after] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, c!.id));
      expect(after).toMatchObject({ status: "draft", scheduledAt: null, scheduledDigest: null });
      expect(await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, c!.id))).toHaveLength(0);
      expect(alerts()).toEqual([expect.stringContaining("Did not send the scheduled email “Something else”"), expect.stringContaining("Did not send the scheduled email “Something else”")]);
      expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "campaign.scheduled_send_refused"))).toHaveLength(1);
    });

    /** A campaign a key wrote to `keyWroteAt` (ms from its scheduling), that
     *  boss then scheduled, whose audience has since grown from 1 to 7. */
    const grownSchedule = async (keyWroteAt: number) => {
      const made = await edKey();
      const campaigns = await import("../../src/services/campaigns.js");
      const folk = await db
        .insert(schema.members)
        .values(Array.from({ length: 7 }, (_, i) => ({ email: `p${i}@folk.test`, firstName: "P", lastName: `${i}` })))
        .returning({ id: schema.members.id });
      const [c] = await db.insert(schema.emailCampaigns).values({ subject: "AGM notice", audienceMemberIds: folk.map((f) => f.id), respectOptOut: false, recipientCount: 1 }).returning();
      const scheduledOn = new Date(Date.now() - 3600_000);
      const when = new Date(Date.now() + 2 * 3600_000);
      await db.insert(schema.apiKeyRequests).values({ keyId: made.key.id, method: "PATCH", path: `/api/campaigns/${c!.id}`, write: true, record: c!.id, at: new Date(scheduledOn.getTime() + keyWroteAt) });
      await db.update(schema.emailCampaigns).set({ scheduledAt: when, scheduledBy: boss.id, scheduledOn, scheduledDigest: campaigns.scheduleDigest(c!, when), scheduledRecipients: 1 }).where(eq(schema.emailCampaigns.id, c!.id));
      await campaigns.runScheduledSend(c!.id, when.getTime());
      const [after] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, c!.id));
      expect(after).toMatchObject({ status: "draft", scheduledAt: null });
      return sendSystemEmail.mock.calls
        .filter((call) => (call as unknown[])[0] === "api-key-alert")
        .map((call) => {
          const [, to, opts] = call as unknown as [string, string, { vars: { what: string; button: string }; ctaUrl: string }];
          return { to, what: opts.vars.what, button: opts.vars.button, url: opts.ctaUrl };
        });
    };

    it("a refused scheduled send tells the person who scheduled it, not the key that only made the draft", async () => {
      const sent = await grownSchedule(-60_000);
      expect(sent).toEqual([
        { to: "boss@example.com", what: expect.stringContaining("its audience grew from 1 person to 7 people"), button: "Open the draft", url: expect.stringMatching(/\/admin\/emails\/[0-9a-f-]{36}$/) },
      ]);
    });

    it("a refused scheduled send also tells the owner of a key that wrote to it after it was scheduled", async () => {
      const sent = await grownSchedule(60_000);
      expect(sent.map((s) => [s.to, s.button])).toEqual([
        ["boss@example.com", "Open the draft"],
        ["ed@example.com", "Open AI agent access"],
      ]);
    });

    it("a key's own scheduled send that is refused tells its owner once, naming the key", async () => {
      const made = await edKey();
      await guard.scheduledSendRefused({ id: id(5), subject: "Draft", scheduledBy: ed.id, scheduledByKey: made.key.id, scheduledOn: new Date() }, "it could not be sent");
      const calls = sendSystemEmail.mock.calls.filter((call) => (call as unknown[])[0] === "api-key-alert") as unknown as [string, string, { vars: { key_name: string; button: string } }][];
      expect(calls.map(([, to, o]) => [to, o.vars.key_name, o.vars.button])).toEqual([["ed@example.com", "Claude", "Open the draft"]]);
    });

    it("A3: each id in a body's list counts toward the bulk limit, so nine at a time still trips", async () => {
      const made = await edKey();
      const batch = (from: number) => ({ ids: Array.from({ length: 9 }, (_, i) => id(from + i)) });
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(900)}`, batch(0))).toEqual({ ok: true });
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(900)}`, batch(100))).toEqual({ ok: true });
      // The same ids again are the same records.
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(900)}`, batch(100))).toEqual({ ok: true });
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(900)}`, batch(200))).toMatchObject({ ok: false, status: 429 });
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"));
      expect(rows.map((r) => (r.detail as { limit: string }).limit)).toEqual(["bulk"]);
    });
    it("A5: the owner's daily budget stops a key that stays under the hourly cap", async () => {
      const made = await edKey();
      const [other] = await db.insert(schema.apiKeys).values({ memberId: ed.id, name: "Second", prefix: "hbk_x", secretHash: "x" }).returning();
      const D = limits.API_KEY_LIMITS.personReadsPerDay;
      // Read over the day, an hour or more ago, half by each of the owner's keys.
      await db.insert(schema.apiKeyPersonReads).values(
        Array.from({ length: D }, (_, i) => ({ keyId: i % 2 ? made.key.id : other!.id, person: id(i), at: new Date(Date.now() - (2 + (i % 20)) * 3600_000) })),
      );
      expect(await screen(made, "GET", `/api/mcp/tools/get_person/${id(0)}`)).toEqual({ ok: true });
      expect(await screen(made, "GET", `/api/mcp/tools/get_person/${id(D + 1)}`)).toMatchObject({ ok: false, status: 429 });
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"));
      expect(rows.map((r) => (r.detail as { limit: string }).limit)).toEqual(["reads-day"]);
    });

    type Sent = { to: string; vars: Record<string, string>; ctaUrl: string };
    const keyAlerts = (): Sent[] => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ({ to: (c as unknown[])[1] as string, ...((c as unknown[])[2] as Omit<Sent, "to">) }));
    it("emails a limit trip to the key's owner only, with their AI agent access", async () => {
      const made = await edKey();
      await db.insert(schema.apiKeyRequests).values(Array.from({ length: limits.API_KEY_LIMITS.requestsPerMinute }, () => ({ keyId: made.key.id, method: "GET", path: "/api/events", write: false })));
      expect(await screen(made, "GET", "/api/mcp/tools/list_events")).toMatchObject({ ok: false, status: 429 });
      const sent = keyAlerts();
      expect(sent.map((m) => m.to)).toEqual(["ed@example.com"]);
      const [toEd] = sent as [Sent];
      expect(new URL(toEd.ctaUrl).pathname + new URL(toEd.ctaUrl).hash).toBe("/account#api-keys");
      expect(toEd.vars).toMatchObject({ button: "Open AI agent access", next: "If you didn’t mean it, pause the key on your account page." });
    });
  });

  describe("security review, verification round", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);
    const tripped = async () => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "api_key.limit_tripped"))).map((r) => (r.detail as { limit: string }).limit);

    it("2: writes that answer with people count them", async () => {
      expect(limits.classifyKeyRequest("POST", `/api/mcp/tools/set_directory_listing/${id(1)}`, {})).toMatchObject({ personRead: id(1) });
      expect(limits.classifyKeyRequest("GET", "/api/mcp/tools/export_attendees_csv", {})).toMatchObject({ peopleListed: true });
    });
    it("3: a person's edit of a scheduled email with words in it keeps the schedule sendable", async () => {
      const campaigns = await import("../../src/services/campaigns.js");
      const when = new Date(Date.now() + 2 * 3600_000);
      const [c] = await db.insert(schema.emailCampaigns).values({ subject: "Committee test", audienceMemberIds: [boss.id], recipientCount: 1, scheduledAt: when, scheduledBy: boss.id }).returning();
      const blocks = [{ type: "text" as const, text: "Hello" }, { type: "button" as const, label: "Book", url: "https://example.com" }];
      await campaigns.saveDraft(boss, { id: c!.id, subject: "Spring news", blocks: blocks as never, audienceKey: "members", audienceMemberIds: [boss.id] });
      // Read back: Postgres has reordered each block's keys.
      const [after] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, c!.id));
      expect(after!.scheduledDigest).toBe(campaigns.scheduleDigest(after!, when));
    });

    it("4: one owner's keys are screened one at a time, and an owner holds at most three", async () => {
      const made = await edKey();
      const blocked = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('api-key-owner:' || ${ed.id}))`);
        return screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(1)}`, { phone: "01234" });
      });
      expect(blocked).toMatchObject({ ok: false, status: 429 });
      // Revoked and expired keys aside, three is the most one person holds.
      await db.insert(schema.apiKeys).values([
        { memberId: ed.id, name: "Second", prefix: "hbk_x", secretHash: "x" },
        { memberId: ed.id, name: "Third", prefix: "hbk_w", secretHash: "w" },
        { memberId: ed.id, name: "Old", prefix: "hbk_y", secretHash: "y", revokedAt: new Date() },
        { memberId: ed.id, name: "Expired", prefix: "hbk_z", secretHash: "z", expiresAt: new Date(Date.now() - 1000) },
      ]);
      await expect(keys.createApiKey(ed, { name: "Fourth", code: await code() })).rejects.toMatchObject({ message: expect.stringContaining("already have 3 keys") });
    });

    it("5: the owner's daily budget counts distinct records written across their keys", async () => {
      const made = await edKey();
      const [other] = await db.insert(schema.apiKeys).values({ memberId: ed.id, name: "Second", prefix: "hbk_x", secretHash: "x" }).returning();
      const earlier = new Date(Date.now() - 3 * 3600_000);
      await db.insert(schema.apiKeyRequests).values(
        Array.from({ length: limits.API_KEY_LIMITS.distinctRecordsPerDay }, (_, i) => ({ keyId: other!.id, method: "PATCH", path: `/api/members/${id(i)}`, write: true, record: id(i), at: earlier })),
      );
      // A record already written to today is no new record.
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(1)}`, { phone: "01234" })).toEqual({ ok: true });
      expect(await screen(made, "POST", `/api/mcp/tools/set_directory_listing/${id(900)}`, { phone: "01234" })).toMatchObject({ ok: false, status: 429 });
      expect(await tripped()).toEqual(["bulk-day"]);
    });

    it("6: a scheduled email whose audience grew well past the number scheduled is not sent", async () => {
      const campaigns = await import("../../src/services/campaigns.js");
      expect(campaigns.audienceGrewTooMuch(100, 110)).toBe(false);
      expect(campaigns.audienceGrewTooMuch(100, 111)).toBe(true);
      expect(campaigns.audienceGrewTooMuch(10, 15)).toBe(false);
      const people = Array.from({ length: 8 }, (_, i) => ({ id: id(800 + i), email: `p${i}@example.com`, firstName: "P", lastName: String(i) }));
      await db.insert(schema.members).values(people);
      const when = new Date(Date.now() + 2 * 3600_000);
      const [c] = await db
        .insert(schema.emailCampaigns)
        .values({ subject: "Spring news", blocks: [{ type: "text", text: "Hello" }], audienceMemberIds: people.map((p) => p.id), respectOptOut: false, recipientCount: 1 })
        .returning();
      // Scheduled when its audience was one person.
      await db.update(schema.emailCampaigns).set({ scheduledAt: when, scheduledBy: boss.id, scheduledDigest: campaigns.scheduleDigest(c!, when), scheduledRecipients: 1 }).where(eq(schema.emailCampaigns.id, c!.id));
      await campaigns.runScheduledSend(c!.id, when.getTime());
      const [after] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, c!.id));
      expect(after).toMatchObject({ status: "draft", scheduledAt: null });
      expect(await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, c!.id))).toHaveLength(0);
      expect(alerts()).toEqual([expect.stringContaining("its audience grew from 1 person to 8 people")]);
    });

    it("exception lists: a key reads a journal author as published, with no member link", async () => {
      const authors = await import("../../src/services/journal-authors.js");
      const [a] = await db.insert(schema.journalAuthors).values({ name: "Bo Ss", memberId: boss.id }).returning();
      const viaKey = { ...boss, viaKey: { id: "k", name: "Claude", grants: ALL } };
      expect((await authors.listAuthorsForAdmin(boss))[0]).toMatchObject({ memberId: boss.id, memberName: "Bo Ss" });
      expect((await authors.listAuthorsForAdmin(viaKey))[0]).toMatchObject({ name: "Bo Ss", memberId: null, memberName: null });
      expect(await authors.getAuthorForAdmin(viaKey, a!.id)).toMatchObject({ memberId: null, memberName: null });
      expect(await authors.updateAuthor(viaKey, a!.id, { affiliation: "Example Society" })).toMatchObject({ affiliation: "Example Society", memberId: null, memberName: null });
    });
  });

  describe("security review, third round", () => {
    const keyedBoss = (grants: KeyGrants) => ({ ...boss, viaKey: { id: "k", name: "Claude", grants } });

    it("1: an Events key reads the catering list's names only with Name and email, and dietary notes only with Private details", async () => {
      const [ev] = await db.insert(schema.events).values({ slug: "spring", title: "Spring Conference", startsAt: new Date("2027-03-13T10:00:00Z"), cpdHours: 3 }).returning();
      await db.insert(schema.eventPeople).values({ eventId: ev!.id, memberId: ed.id, role: "speaker", position: 0, dietaryRequirements: "Vegan" });
      const bare = keyedBoss({ events: "edit" });
      const named = keyedBoss({ events: "edit", "person.basic": "read" });
      const ea = await import("../../src/services/event-attendees.js");
      expect((await ea.cateringList(bare, ev!.id))!.rows).toContainEqual(expect.objectContaining({ kind: "speaker", name: null, dietary: null }));
      expect((await ea.cateringList(named, ev!.id))!.rows).toContainEqual(expect.objectContaining({ kind: "speaker", name: "Ed Events", dietary: null }));
      expect((await ea.cateringList(keyedBoss({ events: "edit", "person.basic": "read", "person.private": "read" }), ev!.id))!.rows).toContainEqual(expect.objectContaining({ name: "Ed Events", dietary: "Vegan" }));
    });

    it("2: a parallel burst of step-up codes passes no more attempts than the limit", async () => {
      const tf = await import("../../src/services/two-factor.js");
      const tries = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => tf.verifyStepUp(ed, String(100000 + i), { ip: `198.51.100.${i}`, purpose: "api_key_roll" })));
      const judged = tries.filter((t) => t.status === "rejected" && (t.reason as { code: string }).code === "invalid");
      expect(judged.length).toBeLessThanOrEqual(10);
      expect(tries.filter((t) => t.status === "rejected" && (t.reason as { code: string }).code === "rate_limited").length).toBeGreaterThanOrEqual(20);
    });

    it("3: a member without two-factor counts nothing against the address", async () => {
      const tf = await import("../../src/services/two-factor.js");
      for (let i = 0; i < 15; i++) await expect(tf.disableTwoFactor(boss, "000000", "192.0.2.9")).rejects.toMatchObject({ code: "invalid" });
      await tf.disableTwoFactor(ed, await code(), "192.0.2.9");
      expect(await tf.isTwoFactorEnabled(ed.id)).toBe(false);
    });

    it("4: a backup code used twice at once works once", async () => {
      const tf = await import("../../src/services/two-factor.js");
      const { backupCodes } = await tf.regenerateBackupCodes(ed);
      const both = await Promise.all([tf.useCode(ed.id, backupCodes[0]!), tf.useCode(ed.id, backupCodes[0]!), tf.useCode(ed.id, backupCodes[0]!)]);
      expect(both.filter((u) => u === "ok")).toHaveLength(1);
    });

    it("5: a code used to sign in is used: a step-up with it is refused as used, not as wrong", async () => {
      const tf = await import("../../src/services/two-factor.js");
      const signIn = await code();
      expect(await tf.useCode(ed.id, signIn)).toBe("ok");
      expect(await tf.useCode(ed.id, signIn)).toBe("reused");
      await expect(tf.verifyStepUp(ed, signIn, { purpose: "api_key_roll" })).rejects.toMatchObject({ code: "invalid", message: tf.CODE_REUSED });
      expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "auth.2fa_step_up_failed"))).toEqual([]);
    });
  });

  it("N4: a request refused before its hold is logged, and counts toward the per-minute limit", async () => {
    const made = await edKey();
    const [live] = await db.insert(schema.events).values({ slug: "live", title: "Live Event", startsAt: new Date("2027-03-13T10:00:00Z"), published: true }).returning();
    const publish = () => screen(made, "POST", `/api/mcp/tools/publish_event/${live!.id}`, { event_id: live!.id });
    expect(await publish()).toMatchObject({ ok: false, status: 400 });
    const logged = await db.select().from(schema.apiKeyRequests).where(eq(schema.apiKeyRequests.keyId, made.key.id));
    expect(logged).toMatchObject([{ method: "POST", path: `/api/mcp/tools/publish_event/${live!.id}`, write: false }]);
    const L = limits.API_KEY_LIMITS;
    await db.insert(schema.apiKeyRequests).values(Array.from({ length: L.requestsPerMinute }, () => ({ keyId: made.key.id, method: "GET", path: "/api/events", write: false })));
    expect(await publish()).toMatchObject({ ok: false, status: 429 });
  });
});
