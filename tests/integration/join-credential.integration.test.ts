import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ORG_SHORT_NAME } from "../../src/lib/org.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHO CAN SIGN IN AFTER A SIGNED-OUT JOIN.
 *
 * A signed-out join proves nothing about the address it names, so it leaves
 * no way in: no password and no session. The account opens to whoever proves
 * the address, by the welcome email's set-password link after the payment (or
 * "Forgotten your password?" meanwhile).
 *
 * The join form has no password field. A hand-made POST can still carry one,
 * so each join below sends a password, and the tests check it never works.
 *
 * Stripe is faked (the Session's params are recorded) and so is the email
 * boundary, so `sendSystemEmail` above it runs for real.
 */
type SessionParams = { metadata?: Record<string, string>; success_url?: string };
const created: SessionParams[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_fake_${created.length}`, url: "https://checkout.stripe.test/session" };
        },
        // A second press closes the page the first opened; nothing was paid.
        retrieve: async (id: string) => ({ id, status: "open", payment_status: "unpaid" }),
        expire: async (id: string) => ({ id, status: "expired" }),
      },
    };
    subscriptions = {
      retrieve: async () => {
        throw new Error("no subscription");
      },
      cancel: async () => ({ id: "sub_fake", status: "canceled" }),
    };
  }
  return { default: FakeStripe };
});

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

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

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("signing in after a signed-out join (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let resets: typeof import("../../src/services/password-reset.js");
  let auth: typeof import("../../src/services/auth.js");
  let tierId: string;

  const BASE = "https://harbour.test";
  const ADDRESS = "imogen.ashworth@example.org";
  const FIRST_PASSWORD = "first presser passphrase";
  const OWNER_PASSWORD = "the owner's own passphrase";

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    stripe = await import("../../src/services/stripe.js");
    resets = await import("../../src/services/password-reset.js");
    auth = await import("../../src/services/auth.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    sent.length = 0;
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning();
    tierId = tier!.id;
  });

  /** A signed-out join, with a password in the POST as a hand-made one could carry. */
  const join = (password: string) => {
    const posted = { tierSlug: "uk-member", firstName: "Imogen", lastName: "Ashworth", email: ADDRESS, password };
    return membership.startJoin(null, posted, { baseUrl: BASE });
  };

  const memberOf = async () => (await db.select().from(schema.members).where(eq(schema.members.email, ADDRESS)))[0]!;

  const pay = (memberId: string) =>
    stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_join", customerId: "cus_join", memberId, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false });

  /** The token in the welcome email's button. */
  const welcomeToken = () => {
    const welcome = sent.find((s) => s.subject === `Welcome to your ${ORG_SHORT_NAME} membership`);
    const m = welcome?.text.match(/\/reset-password\/([A-Za-z0-9_-]+)/);
    return m?.[1] ?? null;
  };

  it.each([false, true])("records nothing about the marketing box before payment (ticked: %s)", async (marketingOptIn) => {
    await membership.startJoin(null, { tierSlug: "uk-member", firstName: "Imogen", lastName: "Ashworth", email: ADDRESS, marketingOptIn }, { baseUrl: BASE });
    const m = await memberOf();
    // The box, ticked or empty, is recorded once paid (contact-join).
    expect([m.marketingOptIn, m.unsubscribedAt]).toEqual([false, null]);
  });

  const ticked = (marketingOptIn: boolean) =>
    membership.startJoin(null, { tierSlug: "uk-member", firstName: "Imogen", lastName: "Ashworth", email: ADDRESS, marketingOptIn }, { baseUrl: BASE });

  /** The Checkout the join opened, completed, carrying what it was opened with. */
  const completed = (payment_status = "paid") =>
    stripe.applySettlement(stripe.planSettlement({ type: "checkout.session.completed", data: { object: { id: "cs_1", mode: "subscription", payment_status, subscription: "sub_join", customer: "cus_join", amount_total: 5000, currency: "gbp", created: Math.floor(Date.now() / 1000), metadata: created.at(-1)!.metadata } } } as never));

  const tickedAt = () => new Date((created.at(-1)!.metadata as { joinTickedAt: string }).joinTickedAt);
  const yes = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!.marketingOptIn;

  // Anybody can type an address: its owner, paying from the account later, is
  // not the person who ticked.
  it("a tick on a join left unpaid is not a yes on a later payment made signed in", async () => {
    await ticked(true);
    const m = await memberOf();

    await pay(m.id);

    expect(await yes(m.id)).toBe(false);
  });

  it("a tick is not a yes while the payment is unpaid", async () => {
    await ticked(true);

    await completed("unpaid");

    expect(await yes((await memberOf()).id)).toBe(false);
  });

  it("a tick is not a yes when the payment is refused (the record merged away)", async () => {
    await ticked(true);
    const joiner = await memberOf();
    const [kept] = await db.insert(schema.members).values({ email: "kept@example.org", firstName: "Imogen", lastName: "Ashworth", marketingOptIn: false }).returning();
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers({ id: kept!.id, role: "superadmin" }, kept!.id, joiner.id);

    await completed();

    expect([await yes(joiner.id), await yes(kept!.id)]).toEqual([false, false]);
  });

  it("a tick is not a yes for an address the record was changed to afterwards", async () => {
    await ticked(true);
    const joiner = await memberOf();
    const { updateMember } = await import("../../src/services/members-update.js");
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Office" }).returning();
    await updateMember({ id: staff!.id, role: "superadmin" }, joiner.id, { email: "someone.else@example.org" });

    await completed();

    expect(await yes(joiner.id)).toBe(false);
  });

  // A contact who unsubscribed long ago ticks, then says no again before paying.
  it.each([
    ["saving the preferences page with its empty box", async (id: string) => (await import("../../src/services/email-prefs.js")).setOwnMarketing({ id, role: "member" }, false, {})],
    ["saving the preferences page with Newsletter already off", async (id: string) => (await import("../../src/services/email-prefs.js")).setOwnMarketing({ id, role: "member" }, true, {})],
    ["saving the no-sign-in page with Newsletter already off", async (id: string) => (await import("../../src/services/email-prefs.js")).setMarketingByMember(id, true, {})],
    ["a second Newsletter unsubscribe link", async (id: string) => (await import("../../src/services/email-prefs.js")).optOutCategory(id, "newsletter", { pressed: true })],
  ])("a no given after the tick stands: %s", async (how, no) => {
    const old = new Date("2026-01-01T00:00:00Z");
    const newsletterOnly = how.includes("Newsletter");
    const [m] = await db.insert(schema.members).values({ email: ADDRESS, firstName: "Imogen", lastName: "Ashworth", filingState: "contact", marketingOptIn: newsletterOnly, unsubscribedAt: newsletterOnly ? null : old }).returning();
    await db.insert(schema.memberEmailPrefs).values({ memberId: m!.id, category: "newsletter", createdAt: old });
    await ticked(true);

    await no(m!.id);
    await completed();

    expect(await db.select().from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, m!.id))).not.toHaveLength(0);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.marketing_resubscribed"))).toHaveLength(0);
  });

  // The newer answer wins, once paid; a no given after the tick still stands.
  it.each([
    ["before", "2026-01-01T00:00:00Z", true],
    ["after", "2999-01-01T00:00:00Z", false],
  ])("a proved tick against an unsubscribe given %s it", async (_when, unsubscribed, wins) => {
    const no = new Date(unsubscribed);
    // A contact who once unsubscribed, from the footer and from the Newsletter.
    const [m] = await db.insert(schema.members).values({ email: ADDRESS, firstName: "Imogen", lastName: "Ashworth", filingState: "contact", marketingOptIn: false, marketingOptInSource: "account:email-preferences", unsubscribedAt: no }).returning();
    await db.insert(schema.memberEmailPrefs).values({ memberId: m!.id, category: "newsletter", createdAt: no });
    await ticked(true);

    await completed();

    const after = await memberOf();
    // Their yes is dated when the box was ticked, not when it was proved.
    expect(after.newsletterOptInAt).toEqual(wins ? tickedAt() : null);
    expect([after.marketingOptIn, after.unsubscribedAt === null]).toEqual([wins, wins]);
    expect(await db.select().from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, m!.id))).toHaveLength(wins ? 0 : 1);
    const kept = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.marketing_resubscribed"));
    expect(kept.map((k) => (k.detail as { unsubscribedOn?: string }).unsubscribedOn)).toEqual(wins ? [no.toISOString()] : []);
    expect(kept.map((k) => (k.detail as { optInSource?: string }).optInSource)).toEqual(wins ? ["account:email-preferences"] : []);
  });

  it("a tick on a record already on the newsletter is a fresh yes", async () => {
    await db.insert(schema.members).values({ email: ADDRESS, firstName: "Imogen", lastName: "Ashworth", filingState: "contact", marketingOptIn: true, marketingOptInSource: "import:wordpress:mailchimp-opt-in" });
    await ticked(true);

    await completed();

    const after = await memberOf();
    expect([after.newsletterOptInAt, after.marketingOptInSource]).toEqual([tickedAt(), "import:wordpress:mailchimp-opt-in"]);
  });

  it("🛑 a join nobody pays for leaves no way to sign in", async () => {
    const res = await join(FIRST_PASSWORD);
    expect(res).toMatchObject({ ok: true, isNew: true });
    const m = await memberOf();

    expect(await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, m.id))).toHaveLength(0);
    expect(await auth.findLoginMember(ADDRESS, FIRST_PASSWORD)).toBeNull();
    expect(await db.select().from(schema.sessions).where(eq(schema.sessions.memberId, m.id))).toHaveLength(0);
    // The address's owner can still get in meanwhile, by email.
    await resets.requestPasswordReset(ADDRESS, { baseUrl: BASE });
    expect(sent.map((s) => s.to)).toEqual([ADDRESS]);
  });

  it("🛑 a second join on the same address, paid, opens the account only to the welcome email's link", async () => {
    await join(FIRST_PASSWORD);
    const res = await join(OWNER_PASSWORD);
    expect(res).toMatchObject({ ok: true, resume: true });
    expect(created.at(-1)!.success_url).toBe(`${BASE}/sign-in?joined=emailed`);
    const m = await memberOf();

    await pay(m.id);

    // Neither typed password works, and nobody holds a session.
    expect(await auth.findLoginMember(ADDRESS, FIRST_PASSWORD)).toBeNull();
    expect(await auth.findLoginMember(ADDRESS, OWNER_PASSWORD)).toBeNull();
    expect(await db.select().from(schema.sessions).where(eq(schema.sessions.memberId, m.id))).toHaveLength(0);

    // The welcome email sets the password, and only that one works.
    const token = welcomeToken();
    expect(token, "the welcome email's button sets a password").toBeTruthy();
    expect((await resets.resetPassword(token!, OWNER_PASSWORD)).result).toBe("ok");
    expect(await auth.findLoginMember(ADDRESS, OWNER_PASSWORD)).toMatchObject({ id: m.id });
    expect(await auth.findLoginMember(ADDRESS, FIRST_PASSWORD)).toBeNull();
  });

  it("🛑 an unpaid join that already holds a password is not resumed", async () => {
    // As a join made when the form still took a password leaves a record.
    const [m] = await db.insert(schema.members).values({ email: ADDRESS, firstName: "Imogen", lastName: "Ashworth" }).returning();
    await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword(FIRST_PASSWORD) });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "pending", renewalType: "auto" });

    expect(await join(OWNER_PASSWORD)).toEqual({ ok: false, reason: "email_taken" });
    expect(created).toHaveLength(0);
  });

  it("🛑 a first membership on a record with no password ends its sessions, and so does the set-password link", async () => {
    await join(OWNER_PASSWORD);
    const m = await memberOf();
    const sessionsOf = () => db.select().from(schema.sessions).where(eq(schema.sessions.memberId, m.id));

    await auth.createSession(m.id);
    await pay(m.id);
    expect(await sessionsOf(), "the payment ends it").toHaveLength(0);

    await auth.createSession(m.id);
    expect((await resets.resetPassword(welcomeToken()!, OWNER_PASSWORD)).result).toBe("ok");
    expect(await sessionsOf(), "setting the password ends it").toHaveLength(0);
  });

  it("a single join, paid, ends with a member who can sign in", async () => {
    const res = await join(OWNER_PASSWORD);
    expect(res).toMatchObject({ ok: true, isNew: true });
    expect(created[0]!.success_url).toBe(`${BASE}/sign-in?joined=emailed`);
    const m = await memberOf();

    await pay(m.id);

    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(row).toMatchObject({ status: "active" });
    const token = welcomeToken();
    expect(token).toBeTruthy();
    expect((await resets.resetPassword(token!, OWNER_PASSWORD)).result).toBe("ok");
    expect(await auth.findLoginMember(ADDRESS, OWNER_PASSWORD)).toMatchObject({ id: m.id });
  });
});
