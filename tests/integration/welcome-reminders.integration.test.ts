import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * The reminders to people sent the welcome who have not set up. Only the SES
 * boundary is faked.
 */

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
const ses: { fail: "rejected" | "transient" | null; detail?: string } = { fail: null };

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      if (ses.fail) return { ok: false, reason: "error", cause: ses.fail, detail: ses.detail };
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const WELCOMED = new Date("2027-02-01T10:00:00Z");
const day = (n: number) => new Date(WELCOMED.getTime() + n * 86_400_000);

describe.skipIf(!hasDb)("welcome reminders (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/welcome-reminders.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/welcome-reminders.js");
  });
  afterAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    ses.fail = null;
    ses.detail = undefined;
    delete process.env.EMAIL_ONLY_TO;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  let n = 0;
  /** A current member sent the welcome on `welcomedAt`. */
  const welcomed = async (opts: { welcomedAt?: Date; status?: "active" | "lapsed"; stamp?: string } = {}) => {
    n += 1;
    const email = `person${n}@example.org`;
    const [m] = await db.insert(schema.members).values({ email, firstName: "Hana", lastName: "Becker" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: opts.status ?? "active" });
    await db.insert(schema.memberCommunications).values({ memberId: m!.id, kind: "member-welcome", subject: "Welcome", sentAt: opts.welcomedAt ?? WELCOMED, ...(opts.stamp ? { redirectedTo: opts.stamp } : {}) });
    return { id: m!.id, email };
  };
  const reminders = async () => (await db.select().from(schema.memberCommunications)).filter((r) => r.kind.startsWith("member-welcome-reminder"));

  it("sends each stage once, with a fresh link the kept copy does not hold", async () => {
    await welcomed();
    expect(await svc.runWelcomeReminders(day(13))).toMatchObject({ sent: 0 });
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ sent: 1 });
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ sent: 0 });
    expect(await svc.runWelcomeReminders(day(28))).toMatchObject({ sent: 1 });
    expect(await svc.runWelcomeReminders(day(56))).toMatchObject({ sent: 1 });
    expect(await svc.runWelcomeReminders(day(70))).toMatchObject({ sent: 0 });
    expect(sent[0]!.text).toMatch(/\/welcome\/[A-Za-z0-9_-]{16,}/);
    expect((await reminders()).map((r) => r.kind).sort()).toEqual([1, 2, 3].map((s) => `member-welcome-reminder-${s}`));
    for (const r of await reminders()) expect(r.body).not.toMatch(/\/welcome\//);
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(1);
  });

  it("sends one when two runs overlap", async () => {
    await welcomed();
    await Promise.all([svc.runWelcomeReminders(day(14)), svc.runWelcomeReminders(day(14))]);
    expect(sent).toHaveLength(1);
    expect(await reminders()).toHaveLength(1);
  });

  it("records nothing and keeps the old link when the send is refused, then retries", async () => {
    const m = await welcomed();
    const { issueWelcomeToken } = await import("../../src/services/password-reset.js");
    await issueWelcomeToken(m.id);
    const [old] = await db.select().from(schema.passwordResetTokens);
    ses.fail = "rejected";
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ sent: 0, failed: 1, causes: { rejected: 1 }, unconfirmed: 0 });
    expect(await reminders()).toHaveLength(0);
    expect((await db.select().from(schema.passwordResetTokens)).map((t) => t.id)).toEqual([old!.id]);
    ses.fail = null;
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ sent: 1 });
  });

  it("keeps the claim and both links when the send may have gone, and says so", async () => {
    const m = await welcomed();
    const { issueWelcomeToken } = await import("../../src/services/password-reset.js");
    await issueWelcomeToken(m.id);
    ses.fail = "transient";
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ sent: 0, failed: 1, causes: { transient: 1 }, unconfirmed: 1 });
    ses.fail = null;
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ due: 0, sent: 0, unconfirmed: 1 });
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(2);
    expect((await svc.welcomeFollowUps()).get(m.id)!.remindedAt).toEqual([]);
  });

  it("stops after three transient failures in a row, claiming nobody else", async () => {
    for (let i = 0; i < 5; i++) await welcomed();
    ses.fail = "transient";
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ due: 5, failed: 3, stopped: true, unconfirmed: 3 });
    ses.fail = null;
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ due: 2, sent: 2, stopped: false });
  });

  it("undoes the claim when nothing can have left", async () => {
    await welcomed();
    ses.fail = "transient";
    for (const detail of ["Unable to connect. Is the computer able to access the url?", "getaddrinfo ENOTFOUND email.eu-west-2.amazonaws.com"]) {
      ses.detail = detail;
      expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ failed: 1, unconfirmed: 0 });
      expect(await reminders()).toHaveLength(0);
    }
    ses.fail = null;
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ sent: 1 });
  });

  it("ends the older welcome link and leaves a password reset alone", async () => {
    const m = await welcomed();
    const { issueWelcomeToken } = await import("../../src/services/password-reset.js");
    await issueWelcomeToken(m.id);
    await db.insert(schema.passwordResetTokens).values({ id: "a-reset", memberId: m.id, purpose: "reset", expiresAt: day(30), createdAt: new Date("2027-01-01T00:00:00Z") });
    await svc.runWelcomeReminders(day(14));
    const left = await db.select().from(schema.passwordResetTokens);
    expect(left.map((t) => t.purpose).sort()).toEqual(["reset", "welcome"]);
  });

  it("counts from the first welcome really sent, not one held back before it", async () => {
    for (const held of ["2026-11-21T10:00:00Z", "2027-01-05T10:00:00Z"]) {
      const m = await welcomed({ welcomedAt: new Date(held), stamp: "staff only" });
      await db.insert(schema.memberCommunications).values({ memberId: m.id, kind: "member-welcome", subject: "Welcome", sentAt: new Date("2027-01-18T10:00:00Z") });
    }
    expect(await svc.runWelcomeReminders(new Date("2027-01-31T10:00:00Z"))).toMatchObject({ due: 0 });
    expect(await svc.runWelcomeReminders(new Date("2027-02-01T10:00:00Z"))).toMatchObject({ sent: 2 });
  });

  it("stops once they have set up, between stages", async () => {
    const password = await welcomed();
    const wizard = await welcomed();
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ sent: 2 });
    await db.insert(schema.authCredentials).values({ memberId: password.id, type: "password", hashedPassword: "x" });
    await db.insert(schema.memberOnboarding).values({ memberId: wizard.id, completedAt: day(20) });
    expect(await svc.runWelcomeReminders(day(28))).toMatchObject({ due: 0, sent: 0 });
    const follow = await svc.welcomeFollowUps();
    expect(follow.get(password.id)).toMatchObject({ setUp: true });
    expect(follow.get(password.id)!.remindedAt).toHaveLength(1);
  });

  it("leaves out the lapsed, merged, archived, erased and do-not-email", async () => {
    await welcomed({ status: "lapsed" });
    const merged = await welcomed();
    const archived = await welcomed();
    const erased = await welcomed();
    const bounced = await welcomed();
    const { eq } = await import("drizzle-orm");
    await db.update(schema.members).set({ deletedAt: new Date() }).where(eq(schema.members.id, merged.id));
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, archived.id));
    await db.delete(schema.members).where(eq(schema.members.id, erased.id));
    await db.insert(schema.emailSuppressions).values({ email: bounced.email, reason: "bounce" });
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ due: 0, sent: 0 });
  });

  it("never reminds somebody whose welcome was held back by EMAIL_ONLY_TO", async () => {
    await welcomed({ stamp: "staff only" });
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ due: 0 });
  });

  it("sends at most a batch a run, the rest the next day", async () => {
    const { WELCOME_REMINDER_BATCH } = await import("../../src/lib/welcome-reminders.js");
    for (let i = 0; i < WELCOME_REMINDER_BATCH + 1; i++) await welcomed();
    expect(await svc.runWelcomeReminders(day(14))).toMatchObject({ due: WELCOME_REMINDER_BATCH + 1, sent: WELCOME_REMINDER_BATCH });
    expect(await svc.runWelcomeReminders(day(15))).toMatchObject({ due: 1, sent: 1 });
  }, 120_000);
});
