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

const sent: string[] = [];
/** SES's answer for each send in turn; then `OK`. */
let answers: SendResult[] = [];
let hold: Promise<void> | null = null;

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[] }) => {
      sent.push(String(msg.to));
      if (hold) await hold;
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
    const result = await onboarding.runWelcomeSend({}, (email, outcome) => heard.push(`${outcome} ${email}`));
    expect(result).toMatchObject({ due: 5, sent: 0, unconfirmed: 3, failed: 0, stopped: true });
    expect(heard).toEqual(["a", "b", "c"].map((n) => `unconfirmed ${n}@example.org`));
    expect(await due()).toEqual(["d@example.org", "e@example.org"]);
    expect(await onboarding.unconfirmedWelcomes()).toEqual(["a@example.org", "b@example.org", "c@example.org"]);
  });

  it("stops when SES cannot be reached, with everyone still due", async () => {
    await members(5);
    answers = [NO_HOST, NO_HOST, NO_HOST];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ unconfirmed: 0, failed: 3, stopped: true });
    expect(await due()).toHaveLength(5);
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
  });

  it("carries on when the unanswered sends are not three in a row", async () => {
    await members(6);
    answers = [TIMED_OUT, TIMED_OUT, OK, TIMED_OUT, REFUSED, TIMED_OUT];
    expect(await onboarding.runWelcomeSend()).toMatchObject({ sent: 1, unconfirmed: 4, failed: 1, stopped: false });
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

  it("does not mail again somebody whose accepted email could not be recorded", async () => {
    await members(1);
    await db.execute(sql`create function refuse_comms_update() returns trigger language plpgsql as $$ begin raise exception 'write refused'; end $$`);
    await db.execute(sql`create trigger refuse_comms_update before update on member_communications for each row execute function refuse_comms_update()`);
    const drop = async () => void (await db.execute(sql`drop function if exists refuse_comms_update() cascade`));
    onTestFinished(drop);
    await expect(onboarding.runWelcomeSend()).rejects.toThrow();
    await drop();
    expect(sent).toHaveLength(1);
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toHaveLength(1);
    expect(await onboarding.unconfirmedWelcomes()).toEqual(["a@example.org"]);
    expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(1);
  });

  describe("a person's earlier welcome link", () => {
    it.each([
      { name: "keeps working when the send is refused", answer: REFUSED, survives: true },
      { name: "keeps working when nothing connected", answer: NO_HOST, survives: true },
      { name: "ends once the new email has left", answer: OK, survives: false },
      { name: "ends once the new email may have left", answer: TIMED_OUT, survives: false },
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
      expect(left).toHaveLength(2);
    });
  });
});
