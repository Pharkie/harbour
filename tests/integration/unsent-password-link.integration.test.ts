import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SendResult } from "../../src/services/email.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Six emails carry a password link. A link whose email certainly did not leave
// is dropped, so it cannot stop a later one being sent. One SES may have
// accepted (`transient`) is kept: the person may hold it.

let answer: SendResult = { ok: true, id: "ses_1" };
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, isEmailConfigured: () => true, sendEmail: async () => answer };
});

const hasDb = await testDbAvailable();

const CAUSES = [
  { cause: "rejected", send: { ok: false, reason: "error", cause: "rejected" }, dropped: true },
  { cause: "throttled", send: { ok: false, reason: "error", cause: "throttled" }, dropped: true },
  { cause: "do-not-email", send: { ok: false, reason: "error", cause: "rejected", detail: "on the do-not-email list" }, dropped: true },
  { cause: "not_configured", send: { ok: false, reason: "not_configured" }, dropped: true },
  { cause: "transient", send: { ok: false, reason: "error", cause: "transient", detail: "The operation timed out." }, dropped: false },
  { cause: "no such host", send: { ok: false, reason: "error", cause: "transient", detail: "getaddrinfo ENOTFOUND email.eu-west-2.amazonaws.com" }, dropped: true },
  { cause: "connection refused", send: { ok: false, reason: "error", cause: "transient", detail: "Unable to connect. Is the computer able to access the url?" }, dropped: true },
] as const;

describe.skipIf(!hasDb)("a password link whose email did not leave (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    answer = { ok: true, id: "ses_1" };
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year", introductoryFreeMonths: 12 }).returning();
    tierId = tier!.id;
  });

  async function member() {
    const [m] = await db.insert(schema.members).values({ email: "link@example.org", firstName: "Ada", lastName: "Bell", emailVerifiedAt: new Date() }).returning();
    return m!;
  }

  const CALLERS: Record<string, (m: Awaited<ReturnType<typeof member>>) => Promise<unknown>> = {
    "a journal purchase": async () => {
      const { applySettlement } = await import("../../src/services/stripe.js");
      const [c] = await db.insert(schema.contributions).values({ type: "article_purchase", status: "pending", amountPennies: 800, memberId: null }).returning();
      await applySettlement({ kind: "settle_contribution", contributionId: c!.id, paymentIntentId: "pi_1", invoiceId: null, customerEmail: "link@example.org", customerName: "Ada Bell" });
    },
    "a welcome asked for again": async (m) => (await import("../../src/services/password-reset.js")).resendWelcome(m.id, { baseUrl: "https://example.test" }),
    "a first membership": async (m) => (await import("../../src/services/stripe-settlement-emails.js")).sendMembershipWelcome(m.id),
    "the welcome run": async (m) => {
      await db.insert(schema.memberships).values({ memberId: m.id, tierId, status: "active" });
      await (await import("../../src/services/onboarding.js")).runWelcomeSend();
    },
    "a staff sign-in link": async (m) => (await import("../../src/services/password-reset.js")).emailSignInLink({ id: m.id, role: "superadmin" }, m.id, { baseUrl: "https://example.test" }),
    "a free-year approval": async (m) => {
      await db.insert(schema.memberships).values({ memberId: m.id, tierId, status: "pending", introductoryAppliedAt: new Date() });
      await (await import("../../src/services/free-year.js")).approveFreeYear({ id: m.id, role: "superadmin" }, m.id);
    },
  };

  const linksOf = (memberId: string) => db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, memberId));

  describe.each(Object.keys(CALLERS))("%s", (caller) => {
    it.each(CAUSES)("$cause: link dropped is $dropped", async ({ send, dropped }) => {
      const m = await member();
      answer = send as SendResult;
      await CALLERS[caller]!(m);
      expect(await linksOf(m.id)).toHaveLength(dropped ? 0 : 1);
    });
  });

  it("a staff send from the record that SES never confirmed says so, not that it failed", async () => {
    const m = await member();
    answer = { ok: false, reason: "error", cause: "transient" };
    const { issueAdminResetLink } = await import("../../src/services/password-reset.js");
    expect(await issueAdminResetLink({ id: m.id, role: "superadmin" }, m.id, { baseUrl: "https://example.test", route: "send" })).toMatchObject({ emailed: false, unconfirmed: true });
  });

  it("a welcome SES never confirmed is counted as sent, and a re-run does not send it again", async () => {
    const m = await member();
    await db.insert(schema.memberships).values({ memberId: m.id, tierId, status: "active" });
    const { runWelcomeSend } = await import("../../src/services/onboarding.js");
    answer = { ok: false, reason: "error", cause: "transient" };
    expect(await runWelcomeSend()).toMatchObject({ due: 1, sent: 0, unconfirmed: 1, failed: 0 });
    const before = await linksOf(m.id);
    answer = { ok: true, id: "ses_2" };
    expect(await runWelcomeSend()).toMatchObject({ due: 0, sent: 0 });
    expect(await linksOf(m.id)).toEqual(before);
  });
});
