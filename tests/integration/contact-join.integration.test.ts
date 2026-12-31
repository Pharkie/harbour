import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { baseUrl } from "../../src/lib/env.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * SOMEBODY ALREADY ON FILE, WITH NO PASSWORD, JOINING ONLINE.
 *
 * A guest booking, a mailing-list sign-up or "email me if a place comes up"
 * makes a person with no password. "Please sign in" would be a dead end for
 * them: "Forgot your password?" sends nothing to a record with no password, so
 * only the office could get them in.
 *
 * What has to hold: the join continues on their own record (never a second
 * person), writes nothing before the payment and never writes the password
 * typed into the form (the address alone must not hand anybody the record);
 * the welcome email's link sets their password; and a reset request reaches
 * them.
 *
 * Stripe is faked (the Session's params are the subject) and so is the email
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
        // A retry closes the page the first press opened.
        retrieve: async (id: string) => ({ id, status: "open" }),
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

const mirrored = vi.fn();
vi.mock("../../src/services/mailchimp-sync.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/mailchimp-sync.js")>()),
  syncMailchimpMember: async (id: string) => mirrored(id),
}));

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a contact joining online (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let resets: typeof import("../../src/services/password-reset.js");
  let auth: typeof import("../../src/services/auth.js");
  let tierId: string;

  const BASE = "https://harbour.test";
  const PASSWORD = "correct horse battery staple";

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

  /** As a mailing-list sign-up or a guest booking leaves somebody. */
  async function aContact(email: string) {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Imogen", lastName: "Ashworth", filingState: "contact" }).returning();
    return m!;
  }

  const join = (email: string) =>
    membership.startJoin(null, { tierSlug: "uk-member", firstName: "Imogen", lastName: "Ashworth", email }, { baseUrl: BASE });

  const tokensOf = (memberId: string) => db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, memberId));

  it("🛑 a reset request reaches somebody on file with no password, and still nobody else", async () => {
    const c = await aContact("imogen.ashworth@example.org");

    await resets.requestPasswordReset("imogen.ashworth@example.org", { baseUrl: BASE });
    await resets.requestPasswordReset("nobody.here@example.org", { baseUrl: BASE });

    expect((await tokensOf(c.id)).map((t) => t.purpose)).toEqual(["reset"]);
    expect(sent.map((s) => s.to)).toEqual(["imogen.ashworth@example.org"]);
  });

  it("🛑 a contact joins on their own record, and the join writes nothing before the payment", async () => {
    const c = await aContact("imogen.ashworth@example.org");

    const res = await join("imogen.ashworth@example.org");

    expect(res).toMatchObject({ ok: true, memberId: c.id, checkoutUrl: "https://checkout.stripe.test/session" });
    expect(created[0]!.metadata).toMatchObject({ memberId: c.id });
    expect(created[0]!.success_url).toBe(`${BASE}/sign-in?joined=emailed`);
    expect(await db.select().from(schema.members), "never a second person").toHaveLength(1);
    expect(await db.select().from(schema.authCredentials), "the typed password is never written").toHaveLength(0);
    expect(await db.select().from(schema.memberships)).toHaveLength(0);
  });

  it("the payment makes them a member, and the welcome email's link sets their password", async () => {
    const c = await aContact("imogen.ashworth@example.org");
    await join("imogen.ashworth@example.org");

    await stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_contact", customerId: "cus_contact", memberId: c.id, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false });

    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, c.id));
    expect(row).toMatchObject({ status: "active", stripeSubscriptionId: "sub_contact" });
    const [after] = await db.select().from(schema.members).where(eq(schema.members.id, c.id));
    expect(after!.filingState).toBe("member");

    expect((await tokensOf(c.id)).map((t) => t.purpose)).toEqual(["set-password"]);
    const welcome = sent.find((s) => s.subject === `Welcome to your ${ORG_SHORT_NAME} membership`);
    expect(welcome?.text).toContain(`${baseUrl()}/reset-password/`);
    // 🛑 The copy kept on their timeline is staff-readable, so it never holds
    // the link that opens the account.
    const [kept] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.kind, "membership-welcome"));
    expect(kept!.body).not.toContain("/reset-password/");
    expect(kept!.body).toContain(`${baseUrl()}/account`);
  });

  // The signed-out form's marketing box: nothing is written to anybody on file
  // until the payment proves it.
  const answer = async (id: string) => {
    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, id));
    return [m!.marketingOptIn, m!.unsubscribedAt !== null];
  };
  const signedOut = (email: string, marketingOptIn: boolean) =>
    membership.startJoin(null, { tierSlug: "uk-member", firstName: "Imogen", lastName: "Ashworth", email, marketingOptIn }, { baseUrl: BASE });
  /** The last Checkout opened, paid, as Stripe's webhook reports it. */
  async function pay() {
    const { planSettlement } = await import("../../src/services/stripe-settlement-plan.js");
    const metadata = created.at(-1)!.metadata!;
    await stripe.applySettlement(
      planSettlement({
        type: "checkout.session.completed",
        data: { object: { mode: "subscription", subscription: "sub_paid", customer: "cus_paid", metadata, created: Math.floor(Date.now() / 1000), amount_total: 5000, currency: "gbp", payment_status: "paid" } },
      } as never),
    );
  }

  it.each([
    [true, [true, false]],
    [false, [false, true]],
  ])("a stranger typing a contact's address changes nothing until paid (box %s)", async (box, paid) => {
    const [c] = await db.insert(schema.members).values({ email: "quiet@example.org", firstName: "Imogen", lastName: "Ashworth", filingState: "contact", marketingOptIn: false }).returning();
    mirrored.mockClear();

    expect(await signedOut("quiet@example.org", box)).toMatchObject({ ok: true });
    expect(await answer(c!.id)).toEqual([false, false]);
    expect(mirrored).not.toHaveBeenCalled();

    await pay();
    expect(await answer(c!.id)).toEqual(paid);
    expect(mirrored).toHaveBeenCalledWith(c!.id);
  });

  it("an unfinished join, retried, records the box only when paid", async () => {
    const first = await signedOut("new.joiner@example.org", false);
    if (!first.ok) throw new Error(first.reason);
    expect(await answer(first.memberId)).toEqual([false, false]);
    const retry = await signedOut("new.joiner@example.org", true);
    expect(retry).toMatchObject({ ok: true, resume: true });
    expect(await answer(first.memberId)).toEqual([false, false]);

    await pay();
    expect(await answer(first.memberId)).toEqual([true, false]);
  });

  it("a new joiner's tick is not on the newsletter until paid", async () => {
    const { consentingPeople } = await import("../../src/services/campaigns-audience.js");
    const sendsTo = async (id: string) => (await consentingPeople("newsletter")).some((p) => p.id === id);
    const first = await signedOut("waiting@example.org", true);
    if (!first.ok) throw new Error(first.reason);
    expect([await answer(first.memberId), await sendsTo(first.memberId)]).toEqual([[false, false], false]);

    await pay();
    expect(await sendsTo(first.memberId)).toBe(true);
  });

  it("a tick stored unproven by an earlier version is not a yes", async () => {
    const { consentingPeople } = await import("../../src/services/campaigns-audience.js");
    const { isOnMailingList } = await import("../../src/services/mailing-list.js");
    const [m] = await db.insert(schema.members).values({ email: "older@example.org", firstName: "Imogen", lastName: "Ashworth", marketingOptIn: true, marketingOptInSource: "join:unproven" }).returning();
    expect([(await consentingPeople("newsletter")).some((p) => p.id === m!.id), await isOnMailingList(m!.id)]).toEqual([false, false]);
  });

  it("a ticked box, retried empty, is a no once paid", async () => {
    const first = await signedOut("changed.mind@example.org", true);
    if (!first.ok) throw new Error(first.reason);
    await signedOut("changed.mind@example.org", false);
    expect(await answer(first.memberId)).toEqual([false, false]);

    await pay();
    expect(await answer(first.memberId)).toEqual([false, true]);
  });

  it("a paid tick is dated and sourced, and an answer given another way is left alone", async () => {
    const first = await signedOut("kept@example.org", true);
    if (!first.ok) throw new Error(first.reason);
    await pay();
    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, first.memberId));
    expect([m!.marketingOptInSource, m!.marketingOptInAt !== null]).toEqual(["join", true]);

    const [other] = await db.insert(schema.members).values({ email: "said.yes@example.org", firstName: "Imogen", lastName: "Ashworth", filingState: "contact", marketingOptIn: true, marketingOptInSource: "mailing-list:home", marketingOptInAt: new Date() }).returning();
    await signedOut("said.yes@example.org", false);
    await pay();
    expect(await answer(other!.id)).toEqual([true, false]);
  });

  it("anybody who can sign in, or has a membership behind them, is still asked to", async () => {
    const withPassword = await aContact("has.a.password@example.org");
    await db.insert(schema.authCredentials).values({ memberId: withPassword.id, type: "password", hashedPassword: auth.hashPassword(PASSWORD) });
    const lapsed = await aContact("lapsed.member@example.org");
    await db.insert(schema.memberships).values({ memberId: lapsed.id, tierId, status: "lapsed", renewalType: "manual" });

    expect(await join("has.a.password@example.org")).toEqual({ ok: false, reason: "email_taken" });
    expect(await join("lapsed.member@example.org")).toEqual({ ok: false, reason: "email_taken" });
    expect(created).toHaveLength(0);
  });
});
