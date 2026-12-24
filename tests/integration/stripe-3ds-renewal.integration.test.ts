import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE RENEWAL THAT NEITHER SUCCEEDED NOR FAILED — end to end, through the route.
 *
 * 🛑 THE GAP THIS CLOSES WAS INVISIBLE FROM INSIDE HARBOUR, WHICH IS WHY IT RAN
 * FOR MONTHS. Every on-session flow goes through hosted Checkout, which does 3D
 * Secure itself while the member is sitting there. A RENEWAL has nobody at the
 * keyboard: if the card's issuer wants authentication, Stripe leaves the invoice
 * `open` with its PaymentIntent in `requires_action` and sends
 * `invoice.payment_action_required` — not one of Harbour's six events. So the
 * delivery arrived, the endpoint was not subscribed to it, and nothing happened
 * anywhere. No 4xx, no log line, no flag, no email. The member's own account card
 * went on saying the membership renews automatically on a date the renewal had
 * already stalled at, and the only thing that could have told them was Stripe's
 * own dunning email, if it happened to be switched on.
 *
 * These drive the REAL ROUTE with a REAL SIGNATURE, for the reason
 * stripe-webhook.integration.test.ts gives at greater length: the planner is
 * pure and unit-tested, the applier is exercised through the services, and the
 * thing that had never been run is the wire between them.
 *
 * 🛑 NOTHING HERE REACHES STRIPE OR SES. The SDK is faked, and its `webhooks`
 * namespace is the genuine one so signature verification is not itself a mock;
 * `sendSystemEmail` is faked so the sends can be counted without an SES key
 * existing anywhere near the test.
 */
const systemEmails: { key: string; to: string | string[]; ctaUrl?: string }[] = [];

vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  class FakeStripe {
    static errors = actual.default.errors;
    /** The genuine HMAC verification — a doubled signature check is not one. */
    webhooks = actual.default.webhooks;
    subscriptions = {
      // `captureSubscriptionCard` runs on every successful renewal and must not
      // reach the network. It reads a card off the subscription; giving it none
      // makes it a no-op, which keeps the card columns out of these assertions.
      retrieve: async (id: string) => ({ id, status: "active" }),
      cancel: async (id: string) => ({ id, status: "canceled" }),
      update: async (id: string) => ({ id }),
    };
  }
  return { default: FakeStripe };
});

vi.mock("../../src/services/system-emails.js", () => ({
  resolveSystemEmail: async () => ({ subject: "Subject" }),
  sendSystemEmail: async (key: string, to: string | string[], opts: { ctaUrl?: string } = {}) => {
    systemEmails.push({ key, to, ctaUrl: opts.ctaUrl });
    // The suite runs with no AWS credentials and no EMAIL_SENDING_ENABLED, so
    // this is what the real chokepoint answers too — which is why the caller's
    // `memberCommunications` insert is gated on `result.ok` and why these tests
    // count SENDS rather than logged communications.
    return { result: { ok: false, reason: "not_configured" }, subject: "", text: "", html: "" };
  },
}));

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const SUB = "sub_3ds";
const INVOICE = "in_3ds_1";
/**
 * 🛑 A REAL-SHAPED URL. The planner refuses anything else (only
 * `https://invoice.stripe.com/` is stored, emailed or rendered as an `href`),
 * and a fixture that cannot survive the code under test asserts the guard
 * rather than the behaviour, so this is the shape Stripe actually sends.
 * Nothing here reaches the network: no test opens it.
 */
const HOSTED = "https://invoice.stripe.com/i/acct_1/3ds_1";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a renewal waiting on the member's bank (3D Secure), through the webhook", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/stripe/webhook.js");
  let RealStripe: typeof import("stripe").default;

  const post = (body: string, headers: Record<string, string>) =>
    route.POST({
      request: new Request("http://localhost/api/stripe/webhook", { method: "POST", body, headers }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  /** A genuinely signed delivery of `payload`, exactly as Stripe sends it. */
  const signed = (payload: string) =>
    post(payload, {
      "content-type": "application/json",
      "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
    });

  /** The event Stripe sends when the card's issuer wants the member. */
  const actionRequired = (over: { id?: string; hostedInvoiceUrl?: string | null } = {}) =>
    JSON.stringify({
      id: `evt_${over.id ?? INVOICE}`,
      type: "invoice.payment_action_required",
      data: {
        object: {
          id: over.id ?? INVOICE,
          subscription: SUB,
          status: "open",
          ...("hostedInvoiceUrl" in over ? { hosted_invoice_url: over.hostedInvoiceUrl } : { hosted_invoice_url: HOSTED }),
        },
      },
    });

  beforeAll(async () => {
    // Both are read into module-level consts at import (services/stripe.ts), so
    // they are stubbed BEFORE the first dynamic import — and stubbed rather than
    // assigned, so the unstub below cannot leak a configured Stripe into
    // whichever file this worker runs next.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/stripe/webhook.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    systemEmails.length = 0;
  });

  /**
   * An ORDINARY auto-renewing membership — subscription, card on file, renewal
   * date just past. That is the fixture, and it is the point: everything about
   * this member says "renewing automatically", which is exactly the sentence the
   * account card printed over a renewal that had stalled.
   */
  async function anAutoRenewingMember(): Promise<{ memberId: string; membershipId: string }> {
    const [m] = await db.insert(schema.members).values({ email: "aoife@example.org", firstName: "Aoife", lastName: "Brennan" }).returning();
    // Its own tier rather than whatever the database happens to hold: `resetDb`
    // truncates every table, so "the first tier" is nothing at all here.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    const [ms] = await db
      .insert(schema.memberships)
      .values({
        memberId: m!.id,
        tierId: tier!.id,
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: SUB,
        cardBrand: "visa",
        cardLast4: "3184",
        currentPeriodEnd: new Date(Date.now() - 2 * 24 * 3600 * 1000),
      })
      .returning();
    return { memberId: m!.id, membershipId: ms!.id };
  }

  const membershipRow = async (id: string) => {
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, id));
    return row!;
  };

  const confirmSends = () => systemEmails.filter((e) => e.key === "membership-confirm-renewal");

  it("records the ask, its invoice and Stripe's page — and emails the member once", async () => {
    const { memberId, membershipId } = await anAutoRenewingMember();

    const res = await signed(actionRequired());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: "invoice.payment_action_required", settlement: "payment_action_required", changed: 1 });

    const row = await membershipRow(membershipId);
    expect(row.paymentActionRequiredAt).toBeTruthy();
    // 🛑 THE INVOICE ID IS THE ONCE-ONLY KEY, so a settlement that stamped the
    // flag and dropped it would re-email on every retry Stripe makes.
    expect(row.paymentActionInvoiceId).toBe(INVOICE);
    // 🛑 AND THE URL IS THE WHOLE OF THE ASK. Harbour loads no Stripe.js, so
    // Stripe's own hosted invoice page is the only place the authentication can
    // happen — a row with the flag and no URL is a sentence with no answer.
    expect(row.paymentActionUrl).toBe(HOSTED);
    // The membership stays ACTIVE and keeps its card: nothing has gone wrong
    // with either, and revoking entitlement over an unanswered bank prompt would
    // be the opposite mistake.
    expect(row.status).toBe("active");
    expect(row.cardLast4).toBe("3184");

    // One email, with the CTA pointing AT STRIPE. Asserted rather than assumed
    // because it is the only link in any Harbour system email that leaves
    // Harbour, and a default `${BASE}/account` would be a dead end: /account
    // would then be a screen with one button on it going here.
    expect(confirmSends()).toHaveLength(1);
    expect(confirmSends()[0]!.ctaUrl).toBe(HOSTED);
    expect(confirmSends()[0]!.to).toBe("aoife@example.org");
    // 🛑 AND NOT THE FAILURE EMAIL. "Update your card" is the wrong advice for a
    // card that works, and sending it is what would happen if this event were
    // ever folded into the `payment_failed` branch.
    expect(systemEmails.map((e) => e.key)).not.toContain("payment-failed");

    // The office's only record of it: no money moved, so there is no
    // contribution row to find and nothing else on the record looks wrong.
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));
    expect(audit.map((a) => a.action)).toContain("membership.renewal_needs_confirmation");
  });

  it("is idempotent on the INVOICE, so Stripe's retries don't re-email", async () => {
    // Stripe re-sends this event on every retry that still needs the member. A
    // second email each time would be the Society nagging somebody who has
    // already been asked.
    const { membershipId } = await anAutoRenewingMember();
    expect((await (await signed(actionRequired())).json()).changed).toBe(1);

    const second = await signed(actionRequired());
    expect(second.status).toBe(200);
    expect((await second.json()).changed).toBe(0);
    expect(confirmSends(), "one ask, however many times Stripe says it").toHaveLength(1);
    // And the row is untouched — a redelivery must not re-stamp the date either,
    // or "how long has this been waiting" resets every few hours.
    expect((await membershipRow(membershipId)).paymentActionInvoiceId).toBe(INVOICE);
  });

  it("asks again for a DIFFERENT invoice, which a null-guard would have swallowed", async () => {
    // 🛑 THE REASON THE GUARD IS THE INVOICE ID AND NOT `IS NULL`. Next year's
    // renewal is a new invoice and a new ask; a flag left set by an invoice that
    // was later voided would have silenced it, and the member would be told
    // nothing while their membership ran out.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    const res = await signed(actionRequired({ id: "in_3ds_2", hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_1/3ds_2" }));
    expect((await res.json()).changed).toBe(1);
    const row = await membershipRow(membershipId);
    expect(row.paymentActionInvoiceId).toBe("in_3ds_2");
    expect(row.paymentActionUrl).toBe("https://invoice.stripe.com/i/acct_1/3ds_2");
    expect(confirmSends()).toHaveLength(2);
  });

  it("clears the ask when the renewal finally goes through", async () => {
    // The ordinary ending: the member opens Stripe's page, authenticates, and
    // the invoice pays. A button still offering "Confirm your renewal" against
    // an invoice that is settled is one the member has no way to know is stale.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());
    expect((await membershipRow(membershipId)).paymentActionRequiredAt).toBeTruthy();

    const periodEnd = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    const res = await signed(
      JSON.stringify({
        id: "evt_paid",
        type: "invoice.payment_succeeded",
        data: { object: { id: INVOICE, subscription: SUB, billing_reason: "subscription_cycle", amount_paid: 5000, lines: { data: [{ period: { end: periodEnd } }] } } },
      }),
    );
    expect(res.status).toBe(200);

    const row = await membershipRow(membershipId);
    expect(row.paymentActionRequiredAt).toBeNull();
    expect(row.paymentActionInvoiceId).toBeNull();
    // 🛑 THE URL ESPECIALLY. A row keeping it is a live link to somebody's
    // invoice sitting in a table for ever.
    expect(row.paymentActionUrl).toBeNull();
    expect(row.status).toBe("active");
  });

  it("ignores a delayed failure for a paid invoice without disturbing the next renewal", async () => {
    const { membershipId } = await anAutoRenewingMember();
    const periodEnd = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    const paid = await signed(JSON.stringify({
      id: "evt_paid_first",
      type: "invoice.payment_succeeded",
      data: { object: { id: INVOICE, subscription: SUB, billing_reason: "subscription_cycle", amount_paid: 5000, lines: { data: [{ period: { end: periodEnd } }] } } },
    }));
    expect(paid.status).toBe(200);
    await signed(actionRequired({ id: "in_next", hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_1/next" }));
    const sends = systemEmails.length;
    const fail = (id: string) => signed(JSON.stringify({
      id: "evt_failed_" + id, type: "invoice.payment_failed", data: { object: { id, subscription: SUB } },
    }));
    const stale = await fail(INVOICE);
    expect(stale.status).toBe(200);
    expect((await stale.json()).changed).toBe(0);
    const row = await membershipRow(membershipId);
    expect(row.paymentActionInvoiceId).toBe("in_next");
    expect(row.paymentFailedAt).toBeNull();
    expect(systemEmails).toHaveLength(sends);

    expect((await (await fail("in_next")).json()).changed).toBe(1);
    expect((await membershipRow(membershipId)).paymentFailedAt).toBeTruthy();
  });

  it("clears the ask when a failure supersedes it, and flags the card instead", async () => {
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    const res = await signed(JSON.stringify({ id: "evt_failed", type: "invoice.payment_failed", data: { object: { id: INVOICE, subscription: SUB } } }));
    expect(res.status).toBe(200);

    const row = await membershipRow(membershipId);
    // Stripe has now said the payment FAILED rather than that it is waiting, so
    // "Confirm your renewal" would send the member to a page about a payment
    // nobody is holding open for them.
    expect(row.paymentActionRequiredAt).toBeNull();
    expect(row.paymentActionUrl).toBeNull();
    expect(row.paymentFailedAt).toBeTruthy();
    expect(systemEmails.map((e) => e.key)).toContain("payment-failed");
  });

  it("clears a failure flag when the ask arrives, so one payment never wears two asks", async () => {
    // 🛑 THE EXCLUSION IS THE POINT, and it runs both ways. The account card has
    // one place for this and the two states want opposite words: "update your
    // card" for a card that has stopped working, "confirm your renewal" for one
    // that works and is waiting. A row carrying both would make the page choose,
    // and there is no honest way for it to.
    const { membershipId } = await anAutoRenewingMember();
    await signed(JSON.stringify({ id: "evt_failed_first", type: "invoice.payment_failed", data: { object: { id: INVOICE, subscription: SUB } } }));
    expect((await membershipRow(membershipId)).paymentFailedAt).toBeTruthy();

    await signed(actionRequired());
    const row = await membershipRow(membershipId);
    expect(row.paymentFailedAt).toBeNull();
    expect(row.paymentActionUrl).toBe(HOSTED);
  });

  it("clears the ask when the subscription is cancelled, even on a row already ended", async () => {
    // 🛑 THE GUARDED UPDATE IS NOT ENOUGH ON ITS OWN. `cancel_membership` only
    // writes over `active`/`pending`, so a membership the nightly sweep has
    // already lapsed takes no branch — and that is precisely the row most likely
    // to be carrying a stalled renewal. A cancelled subscription has no invoice
    // anybody can pay, so the button would be dead on a former member's page.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());
    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.id, membershipId));

    await signed(JSON.stringify({ id: "evt_deleted", type: "customer.subscription.deleted", data: { object: { id: SUB, canceled_at: Math.floor(Date.now() / 1000) } } }));

    const row = await membershipRow(membershipId);
    expect(row.status, "the lapse stands — this is not the branch that rewrites it").toBe("lapsed");
    expect(row.paymentActionRequiredAt).toBeNull();
    expect(row.paymentActionUrl).toBeNull();
  });

  it("records the ask but sends no email when Stripe has no page to send them to", async () => {
    // Stripe's own words on the field: "If the invoice has not been finalized
    // yet, this will be null." An "action" email renders a button, and a button
    // with nowhere to go is worse than silence — the member would press it,
    // arrive nowhere, and have no idea what was being asked. The row is still
    // stamped and the office still gets its entry, so nothing is lost.
    const { memberId, membershipId } = await anAutoRenewingMember();

    const res = await signed(actionRequired({ hostedInvoiceUrl: null }));
    expect((await res.json()).changed).toBe(1);

    expect((await membershipRow(membershipId)).paymentActionRequiredAt).toBeTruthy();
    expect(confirmSends()).toHaveLength(0);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));
    expect(audit.map((a) => a.action)).toContain("membership.renewal_needs_confirmation");
  });

  it("stores no URL from an invoice that names somewhere other than Stripe", async () => {
    // 🛑 S2. A webhook signature proves the event came from the Stripe account.
    // It proves nothing about the STRING in `hosted_invoice_url` — and that
    // string is stored, rendered as an `href` on the account card, and sent as
    // the button of a Society-branded email. This is the whole of the guard, at
    // the only place it can be applied: on the way in.
    const { memberId, membershipId } = await anAutoRenewingMember();

    const res = await signed(actionRequired({ hostedInvoiceUrl: "https://evil.example.com/phish" }));
    expect((await res.json()).changed).toBe(1);

    const row = await membershipRow(membershipId);
    // The ask is real and is still recorded — it is only the link that is
    // refused, and a null URL is the branch a not-yet-finalized invoice already
    // takes: the office gets its entry, the member gets no button to nowhere.
    expect(row.paymentActionRequiredAt).toBeTruthy();
    expect(row.paymentActionInvoiceId).toBe(INVOICE);
    expect(row.paymentActionUrl).toBeNull();
    expect(confirmSends()).toHaveLength(0);

    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));
    const entry = audit.find((a) => a.action === "membership.renewal_needs_confirmation");
    expect(entry).toBeTruthy();
    // 🛑 AND NO URL IN THE TRAIL EITHER, genuine or not. `audit_log` is
    // append-only, so a link written there cannot be taken back, and the invoice
    // id names the thing precisely for staff who are already in the Dashboard.
    expect(JSON.stringify(entry!.detail)).not.toContain("http");
  });

  it("clears the ask when the office VOIDS the invoice in the Dashboard", async () => {
    // 🛑 THE ENDING NOTHING REPORTED. Stripe: "Voided invoices don't affect
    // subscription status" — so a void emitted no event Harbour was subscribed
    // to, and the ask survived with its dead link. The member could not tell,
    // and `collectDueMembershipReminders` and `collectDueCardExpiryReminders`
    // both skip a member while it is set: silence for up to a year.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());
    expect((await membershipRow(membershipId)).paymentActionUrl).toBe(HOSTED);

    const res = await signed(JSON.stringify({ id: "evt_void", type: "invoice.voided", data: { object: { id: INVOICE, subscription: SUB, status: "void" } } }));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(1);

    const row = await membershipRow(membershipId);
    expect(row.paymentActionRequiredAt).toBeNull();
    expect(row.paymentActionInvoiceId).toBeNull();
    expect(row.paymentActionUrl).toBeNull();
    // Nothing else moves: no money changed hands, and the membership's own
    // status and dates are not this event's business.
    expect(row.status).toBe("active");
  });

  it("clears the ask when the invoice is written off instead", async () => {
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    await signed(JSON.stringify({ id: "evt_uncollectible", type: "invoice.marked_uncollectible", data: { object: { id: INVOICE, subscription: SUB, status: "uncollectible" } } }));
    expect((await membershipRow(membershipId)).paymentActionRequiredAt).toBeNull();
  });

  it("leaves a LIVE ask alone when some other invoice on the subscription is voided", async () => {
    // Scoped to the invoice the ask names. A proration or a one-off invoice being
    // voided says nothing about a renewal the member is still being asked to
    // authenticate — and clearing it would take the button away with the ask
    // still outstanding.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    const res = await signed(JSON.stringify({ id: "evt_other_void", type: "invoice.voided", data: { object: { id: "in_something_else", subscription: SUB } } }));
    expect((await res.json()).changed).toBe(0);
    expect((await membershipRow(membershipId)).paymentActionUrl).toBe(HOSTED);
  });

  it("clears the ask when the subscription moves on to a different invoice", async () => {
    // The other half: a Dashboard action that DOES produce a
    // subscription update leaves the row pointing at an invoice the subscription
    // is no longer collecting on. `resume_membership` is where that update lands.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    await signed(
      JSON.stringify({
        id: "evt_moved_on",
        type: "customer.subscription.updated",
        data: { object: { id: SUB, cancel_at_period_end: false, status: "active", latest_invoice: "in_next_one" } },
      }),
    );
    expect((await membershipRow(membershipId)).paymentActionRequiredAt).toBeNull();
  });

  it("does NOT clear a live ask on an update that still names the same invoice", async () => {
    // 🛑 A 3D SECURE RENEWAL CAN SIT OPEN ON A SUBSCRIPTION STRIPE STILL CALLS
    // `active`, so clearing on the status alone would drop a live ask the moment
    // any unrelated update arrived. The invoice is what decides.
    const { membershipId } = await anAutoRenewingMember();
    await signed(actionRequired());

    await signed(
      JSON.stringify({
        id: "evt_same_invoice",
        type: "customer.subscription.updated",
        data: { object: { id: SUB, cancel_at_period_end: false, status: "active", latest_invoice: INVOICE } },
      }),
    );
    expect((await membershipRow(membershipId)).paymentActionUrl).toBe(HOSTED);
  });

  it("does not re-activate a lapsed membership on a subscription that is not collecting", async () => {
    // 🛑 A STATUS CHANGE IS NOT A PAYMENT. Every
    // `customer.subscription.updated` without `cancel_at_period_end` lands in
    // `resume_membership`, and writing `status: "active"` there unguarded would
    // bring a membership the nightly sweep had lapsed back to life on a
    // subscription in dunning, reopening the directory, the journal and the
    // members-only archive for somebody who had not paid.
    const { membershipId } = await anAutoRenewingMember();
    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.id, membershipId));

    await signed(
      JSON.stringify({
        id: "evt_dunning",
        type: "customer.subscription.updated",
        data: { object: { id: SUB, cancel_at_period_end: false, status: "past_due", latest_invoice: INVOICE } },
      }),
    );
    expect((await membershipRow(membershipId)).status).toBe("lapsed");

    // And it DOES resume on a subscription Stripe says is live, which is the
    // behaviour the guard has to leave intact.
    await signed(
      JSON.stringify({
        id: "evt_resumed",
        type: "customer.subscription.updated",
        data: { object: { id: SUB, cancel_at_period_end: false, status: "active", latest_invoice: INVOICE } },
      }),
    );
    expect((await membershipRow(membershipId)).status).toBe("active");
  });

  it("ignores an action-required invoice that belongs to no subscription", async () => {
    // Only a subscription invoice is a membership renewal, and an over-broad
    // Dashboard subscription must not turn into 400s that eventually disable the
    // endpoint — which is how a real settlement gets lost.
    const res = await signed(JSON.stringify({ id: "evt_oneoff", type: "invoice.payment_action_required", data: { object: { id: "in_oneoff", hosted_invoice_url: HOSTED } } }));
    expect(res.status).toBe(200);
    expect((await res.json()).settlement).toBe("ignore");
    expect(confirmSends()).toHaveLength(0);
  });
});
