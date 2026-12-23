import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { SendResult } from "../../src/services/email.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * The welcome goes to each person once, nobody is silently missed, and nobody
 * holds an email whose link is dead. Only the SES boundary is faked.
 */

const OK: SendResult = { ok: true, id: "ses_1" };
const TIMED_OUT: SendResult = { ok: false, reason: "error", cause: "transient", detail: "The operation timed out." };
const NO_HOST: SendResult = { ok: false, reason: "error", cause: "transient", detail: "getaddrinfo ENOTFOUND email.eu-west-2.amazonaws.com" };
const REFUSED: SendResult = { ok: false, reason: "error", cause: "rejected" };
const THROTTLED: SendResult = { ok: false, reason: "error", cause: "throttled" };
const HELD: SendResult = { ok: true, id: "", withheld: true };

const sent: string[] = [];
/** SES's answer for each send in turn; then `OK`. */
let answers: SendResult[] = [];
let hold: Promise<void> | null = null;
/** Run once, while the next send is out. */
let during: (() => PromiseLike<unknown>) | null = null;

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[] }) => {
      sent.push(String(msg.to));
      if (hold) await hold;
      const then = during;
      during = null;
      await then?.();
      return answers.shift() ?? OK;
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the welcome goes once (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let onboarding: typeof import("../../src/services/onboarding.js");
  let resets: typeof import("../../src/services/password-reset.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    onboarding = await import("../../src/services/onboarding.js");
    resets = await import("../../src/services/password-reset.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    answers = [];
    hold = null;
    during = null;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  /** Due in name order: a, b, c... */
  const members = async (n: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const name = String.fromCharCode(97 + i);
      const [m] = await db.insert(schema.members).values({ email: `${name}@example.org`, firstName: name, lastName: "Test" }).returning({ id: schema.members.id });
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active" });
      ids.push(m!.id);
    }
    return ids;
  };
  const due = async () => (await onboarding.collectWelcomeCandidates()).map((c) => c.email);
  const linksOf = async (memberId: string) => (await db.select({ id: schema.passwordResetTokens.id }).from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, memberId))).map((r) => r.id);

  it("stops after three unanswered sends in a row and leaves the rest due", async () => {
    await members(5);
    answers = [TIMED_OUT, TIMED_OUT, TIMED_OUT];
    const heard: string[] = [];
    const result = await onboarding.runWelcomeSend({}, { onOutcome: (email, outcome) => heard.push(`${outcome} ${email}`) });
    expect(result).toMatchObject({ due: 5, sent: 0, unconfirmed: 3, failed: 0, stopped: "no answer" });
    expect(heard).toEqual(["a", "b", "c"].map((n) => `unconfirmed ${n}@example.org`));
    expect(await due()).toEqual(["d@example.org", "e@example.org"]);
    expect(await onboarding.unconfirmedWelcomes()).toEqual(["a@example.org", "b@example.org", "c@example.org"]);
  });

  it("stops when SES cannot be reached, with everyone still due", async () => {
    await members(5);
    answers = [NO_HOST, NO_HOST, NO_HOST];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ unconfirmed: 0, failed: 3, stopped: "no answer" });
    expect(await due()).toHaveLength(5);
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
  });

  it("says it stopped when the third is the last of the wave", async () => {
    await members(3);
    answers = [TIMED_OUT, TIMED_OUT, TIMED_OUT];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 3, unconfirmed: 3, stopped: "no answer" });
  });

  it("waits longer each time a send is throttled, and tries the same person again", async () => {
    await members(1);
    answers = [THROTTLED, THROTTLED];
    const waits: number[] = [];
    expect(await onboarding.runWelcomeSend({}, { pause: async (ms) => waits.push(ms) })).toMatchObject({ sent: 1, failed: 0 });
    expect(waits).toEqual([1000, 2000]);
    expect(sent).toEqual(Array(3).fill("a@example.org"));
  });

  it("stops after three people in a row stay throttled, with everyone still due", async () => {
    await members(4);
    answers = Array(12).fill(THROTTLED);
    expect(await onboarding.runWelcomeSend({}, { pause: async () => {} })).toMatchObject({ failed: 3, stopped: "no answer" });
    expect(sent).toHaveLength(12);
    expect(await due()).toHaveLength(4);
  });

  it.each(["EMAIL_ONLY_TO", "EMAIL_REDIRECT_TO"])("sends nothing while %s is set, and names it", async (name) => {
    await members(1);
    vi.stubEnv(name, "tester@example.org");
    onTestFinished(() => void vi.unstubAllEnvs());
    await expect(onboarding.runWelcomeSend()).rejects.toThrow(name);
    expect(sent).toHaveLength(0);
    expect(await db.select().from(schema.memberCommunications)).toHaveLength(0);
  });

  it("does not count a held-back send as sent or invited", async () => {
    const [id] = await members(1);
    answers = [HELD];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ sent: 0, failed: 1 });
    expect(await due()).toEqual(["a@example.org"]);
    expect(await linksOf(id!)).toHaveLength(0);
    const rows = await db.select().from(schema.memberOnboarding);
    expect(rows.filter((r) => r.invitedAt || r.emailSentAt)).toHaveLength(0);
  });

  it("skips somebody welcomed since the list was drawn", async () => {
    const [, second] = await members(2);
    // As another run would, after losing this one's lock.
    during = () => db.insert(schema.memberCommunications).values({ memberId: second!, kind: "member-welcome", subject: "Welcome" });
    const result = await onboarding.runWelcomeSend();
    expect(result).toMatchObject({ due: 2, sent: 1 });
    expect(sent).toEqual(["a@example.org"]);
  });

  it("stops when its own lock connection has gone", async () => {
    await members(3);
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const run = onboarding.runWelcomeSend();
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    await db.execute(sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = hashtext('welcome-send')::oid and granted and database = (select oid from pg_database where datname = current_database())`);
    release();
    expect(await run).toMatchObject({ sent: 1, stopped: "lock lost" });
    expect(await due()).toHaveLength(2);
  });

  it("carries on when the unanswered sends are not three in a row", async () => {
    await members(6);
    answers = [TIMED_OUT, TIMED_OUT, OK, TIMED_OUT, REFUSED, TIMED_OUT];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ sent: 1, unconfirmed: 4, failed: 1, stopped: null });
  });

  it("refuses a second run while one is sending, and mails nobody twice", async () => {
    await members(3);
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const first = onboarding.runWelcomeSend();
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    await expect(onboarding.runWelcomeSend()).rejects.toThrow(/Another welcome send is running/);
    release();
    expect(await first).toMatchObject({ sent: 3 });
    expect(sent).toEqual(["a@example.org", "b@example.org", "c@example.org"]);
    // The lock went with the run.
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 0 });
  });

  it("mails each person once when two runs start together", async () => {
    await members(3);
    await Promise.allSettled([onboarding.runWelcomeSend(), onboarding.runWelcomeSend()]);
    expect(sent.sort()).toEqual(["a@example.org", "b@example.org", "c@example.org"]);
  });

  it("ends with its tally, and mails nobody again, when an accepted email cannot be recorded", async () => {
    await members(2);
    await db.execute(sql`create function refuse_comms_update() returns trigger language plpgsql as $$ begin raise exception 'write refused'; end $$`);
    await db.execute(sql`create trigger refuse_comms_update before update on member_communications for each row execute function refuse_comms_update()`);
    const drop = async () => void (await db.execute(sql`drop function if exists refuse_comms_update() cascade`));
    onTestFinished(drop);
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 2, sent: 1, stopped: "error", error: "write refused" });
    await drop();
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 1, sent: 1 });
    expect(sent).toEqual(["a@example.org", "b@example.org"]);
    // Invited with the row, so the counts agree.
    expect((await db.select().from(schema.memberOnboarding)).filter((r) => r.invitedAt)).toHaveLength(2);
    expect(await onboarding.unconfirmedWelcomes()).toEqual(["a@example.org"]);
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(2);
  });

  it("leaves the whole claim in place when taking it back fails part way", async () => {
    const [id] = await members(1);
    await db.execute(sql`create function refuse_link_delete() returns trigger language plpgsql as $$ begin raise exception 'write refused'; end $$`);
    await db.execute(sql`create trigger refuse_link_delete before delete on password_reset_tokens for each row execute function refuse_link_delete()`);
    onTestFinished(async () => void (await db.execute(sql`drop function if exists refuse_link_delete() cascade`)));
    answers = [REFUSED];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ failed: 1, stopped: "error" });
    expect(await db.select().from(schema.memberCommunications)).toHaveLength(1);
    expect((await db.select().from(schema.memberOnboarding))[0]!.invitedAt).not.toBeNull();
    expect(await linksOf(id!)).toHaveLength(1);
    expect(await onboarding.unconfirmedWelcomes()).toEqual(["a@example.org"]);
  });

  describe("a person's earlier welcome link", () => {
    it.each([
      { name: "keeps working when the send is refused", answer: REFUSED, survives: true },
      { name: "keeps working when nothing connected", answer: NO_HOST, survives: true },
      { name: "ends once the new email has left", answer: OK, survives: false },
      { name: "keeps working when SES did not answer, beside the new one", answer: TIMED_OUT, survives: true },
    ])("$name", async ({ answer, survives }) => {
      const [id] = await members(1);
      const older = await resets.issueWelcomeToken(id!);
      const reset = "a-reset-link";
      await db.insert(schema.passwordResetTokens).values({ id: reset, memberId: id!, purpose: "reset", expiresAt: new Date(Date.now() + 3_600_000) });
      answers = [answer];
      await onboarding.runWelcomeSend();
      const left = await linksOf(id!);
      expect(left.includes(older.id)).toBe(survives);
      expect(left).toContain(reset);
      // Unanswered, the new link is kept too.
      expect(left).toHaveLength(answer === TIMED_OUT ? 3 : 2);
    });
  });
});
