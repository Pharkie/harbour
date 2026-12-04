import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * THE CUT-OVER WELCOME'S KEPT COPY NEVER HOLDS ITS LINK.
 *
 * The email carries a `/welcome/<token>` link that sets the member's password
 * for ninety days. The copy kept on their timeline is read by staff, so it
 * keeps the account's address in the link's place; the email itself goes out
 * with the real link. Only the SES boundary is faked: the template, the
 * placeholder fill and the `member_communications` write are the production
 * ones.
 */

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
const rule = { mustSetUp: false };

vi.mock("../../src/services/two-factor.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/two-factor.js")>()),
  mustSetUpTwoFactor: async () => rule.mustSetUp,
}));

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

describe.skipIf(!hasDb)("the welcome send's kept copy (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let onboarding: typeof import("../../src/services/onboarding.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    onboarding = await import("../../src/services/onboarding.js");
  });
  afterAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
  });

  it("mails the set-password link and keeps a copy without it", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [m] = await db.insert(schema.members).values({ email: "hana.becker@example.org", firstName: "Hana", lastName: "Becker" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });

    expect(await onboarding.runWelcomeSend()).toMatchObject({ emailLive: true, sent: 1 });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/\/welcome\/[A-Za-z0-9_-]{16,}/);
    const [kept] = await db.select().from(schema.memberCommunications);
    expect(kept?.kind).toBe(onboarding.WELCOME_KIND);
    expect(kept?.body).not.toMatch(/\/welcome\//);
    expect(kept?.body).toContain("/account");
  });

  const LINE = "have your phone ready with an authenticator app";
  const welcomeTo = async (mustSetUp: boolean) => {
    rule.mustSetUp = mustSetUp;
    const [m] = await db.insert(schema.members).values({ email: `p${sent.length}@example.org`, firstName: "Sam", lastName: "Hart" }).returning({ id: schema.members.id });
    const { resendWelcome } = await import("../../src/services/password-reset.js");
    expect(await resendWelcome(m!.id, { baseUrl: "https://example.org" })).toBe(true);
  };

  it("adds the two-factor line when the welcome will ask for two-factor", async () => {
    await welcomeTo(true);
    expect(sent[0]!.text).toContain(LINE);
  });

  it("leaves it out when the welcome will not", async () => {
    await welcomeTo(false);
    expect(sent[0]!.text).not.toContain(LINE);
  });
});
