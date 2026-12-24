import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ORG_SHORT_NAME } from "../../src/lib/org.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// No live subscription lookup, including the sweep's paid-invoice check.
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/services/stripe-client.js")>(),
  isStripeConfigured: () => true,
  getStripe: () => ({ subscriptions: { retrieve: async (id: string) => ({ id, status: "canceled", latest_invoice: null }) } }),
}));

const hasDb = await testDbAvailable();

/**
 * THE MEMBERSHIP THAT ENDS MUST SAY SO.
 *
 * The lapse job marks a membership lapsed, files an audit line and cancels the
 * Stripe mandate, and it sends `membership-lapsed`. Without that email a
 * member who missed every renewal reminder loses their membership and finds
 * out from a login that no longer opens the journal.
 *
 * These run against the real database and the real template: only the SES
 * boundary is faked, so the rendering, the placeholder fill, the once-only key
 * and the `member_communications` write are all the production ones. Nothing here
 * can reach Amazon.
 */

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
/** Flip off to make email dormant — the beta's ordinary state, and the state this
 *  work has to ship in without sending or logging anything. */
let emailLive = true;
/** Flip on to have the sender refuse every message, as SES does on a bad night. */
let refuse = false;

// The same shape payment-emails.integration.test.ts uses: spread the real module
// and replace only the boundary, so `sendSystemEmail` above it runs for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => emailLive,
    sendEmail: async (msg: Sent) => {
      if (!emailLive) return { ok: false, reason: "not_configured" };
      if (refuse) return { ok: false, reason: "error", cause: "throttled", detail: "Throttling" };
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

describe.skipIf(!hasDb)("telling a member their membership has ended (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/lapse-memberships.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let tierId: string;

  const DAY = 24 * 3600 * 1000;
  const now = new Date("2026-08-17T12:00:00Z");
  /** Comfortably past a 30-day grace, so every member below is due to lapse. */
  const ENDED = new Date(now.getTime() - 45 * DAY);

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/lapse-memberships.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    emailLive = true;
    refuse = false;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** A member holding one active membership that ran to `endsAt`. */
  const member = async (email: string, endsAt: Date = ENDED) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Jane", lastName: "Okafor" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", currentPeriodEnd: endsAt });
    return m!.id;
  };
  const statusOf = async (memberId: string) =>
    (await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, memberId)))[0]?.status;
  const commsFor = async (memberId: string) =>
    db.select({ kind: schema.memberCommunications.kind, subject: schema.memberCommunications.subject, body: schema.memberCommunications.body })
      .from(schema.memberCommunications)
      .where(eq(schema.memberCommunications.memberId, memberId));

  const run = () => svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });

  it("gives an exhausted renewal grace from the paid-through date and sends one notice", async () => {
    const stripe = await import("../../src/services/stripe.js");
    const paidTo = new Date(now.getTime() - 15 * DAY);
    const id = await member("retry@example.org", paidTo);
    await db.update(schema.memberships).set({
      stripeSubscriptionId: "sub_exhausted",
      paymentFailedAt: paidTo,
      cardLast4: "4242",
    }).where(eq(schema.memberships.memberId, id));
    const deleted = stripe.planSettlement({
      type: "customer.subscription.deleted",
      created: now.getTime() / 1000,
      data: { object: {
        id: "sub_exhausted",
        status: "canceled",
        canceled_at: now.getTime() / 1000,
        cancellation_details: { reason: "payment_failed" },
        items: { data: [{ current_period_end: (paidTo.getTime() + 365 * DAY) / 1000 }] },
      } },
    } as unknown as Stripe.Event);
    expect((await stripe.applySettlement(deleted)).changed).toBe(1);
    expect((await stripe.applySettlement(deleted)).changed).toBe(0);
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(row).toMatchObject({
      status: "active", currentPeriodEnd: paidTo, cancelAt: null, renewalType: "manual",
      stripeSubscriptionId: null, paymentFailedAt: null, cardLast4: null,
    });
    const sweep = (days: number) => svc.runLapseMemberships({ now: new Date(paidTo.getTime() + days * DAY), graceDaysOverride: 30, force: true });
    expect((await sweep(29)).lapsed).toBe(0);
    expect(sent).toHaveLength(0);
    expect((await sweep(30)).notice.sent).toBe(1);
    expect(await statusOf(id)).toBe("lapsed");
    expect((await stripe.applySettlement(deleted)).changed).toBe(0);
    expect((await sweep(31)).notice.sent).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("retry@example.org");
    expect(await commsFor(id)).toHaveLength(1);
  });

  it("emails a member when the job ends their membership, and logs it", async () => {
    const id = await member("jane@example.org");

    const report = await run();

    expect(report.lapsed).toBe(1);
    expect(await statusOf(id)).toBe("lapsed");
    expect(report.notice).toMatchObject({ emailLive: true, due: 1, sent: 1, failed: 0 });

    // The real template, rendered through the real chokepoint.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("jane@example.org");
    expect(sent[0]!.subject).toBe(`Your ${ORG_SHORT_NAME} membership has ended`);
    // The facts the notice exists to state: who, which membership, and the date
    // it ran to: the last day paid for, the day before the period end (3 July),
    // in the long form.
    expect(sent[0]!.text).toContain("Dear Jane,");
    expect(sent[0]!.text).toContain("Your membership ran to 2 July 2026, and it has now ended.");
    expect(sent[0]!.text).toContain("UK member");

    // 🛑 A NOTICE, NOT A CHASE. The reminder vocabulary must not leak into the
    // one email that goes out after the door has closed.
    expect(sent[0]!.text).not.toMatch(/due for renewal|renew now|payment card/i);

    // The log row is both the member's timeline entry and the once-only key.
    const comms = await commsFor(id);
    expect(comms).toHaveLength(1);
    expect(comms[0]!.kind).toMatch(/^membership-lapsed:[0-9a-f-]+:2026-07-03$/);
    expect(comms[0]!.subject).toBe(`Your ${ORG_SHORT_NAME} membership has ended`);
  });

  it("never tells the same person about the same lapse twice", async () => {
    const id = await member("twice@example.org");
    await run();
    expect(sent).toHaveLength(1);

    // The next night's run still owes notices to the job's recent lapses.
    await svc.runLapseMemberships({ now: new Date(now.getTime() + DAY), graceDaysOverride: 30, force: true });
    expect(sent).toHaveLength(1);

    // And the notice path asked directly, with the same candidate the first run
    // built. This is the guard that has to hold: the `member_communications`
    // row is the key, and it is already there.
    const [ms] = await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.memberId, id));
    const again = await svc.notifyLapsed(
      [{ id: ms!.id, memberId: id, first: "Jane", last: "Okafor", email: "twice@example.org", tier: "UK member", endsAt: ENDED, pricePennies: 5000, subscriptionId: null }],
    );

    expect(again).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toHaveLength(1);
    expect(await commsFor(id)).toHaveLength(1);
  });

  it("🛑 a notice the sender refused goes out on the next night's run, once, and the refusing run fails its job", async () => {
    // The membership is lapsed before the notice is sent, so the next run's
    // select of ACTIVE memberships never sees it again: without the retry, a
    // refused notice is a member never told.
    const id = await member("refused@example.org");
    refuse = true;
    await expect(svc.runLapseJob({ now, graceDaysOverride: 30, force: true })).rejects.toThrow(/1 lapsed · notices 0\/1, 1 failed.*Throttling/);
    expect(await statusOf(id)).toBe("lapsed");
    expect(await commsFor(id)).toHaveLength(0);

    refuse = false;
    const tomorrow = new Date(now.getTime() + DAY);
    expect(await svc.runLapseJob({ now: tomorrow, graceDaysOverride: 30, force: true })).toBe("0 lapsed · notices 1/1");
    expect(sent.map((m) => m.to)).toEqual(["refused@example.org"]);
    expect(await commsFor(id)).toHaveLength(1);

    expect(await svc.runLapseJob({ now: new Date(tomorrow.getTime() + DAY), graceDaysOverride: 30, force: true })).toBe("0 lapsed · notices 0/0");
    expect(sent).toHaveLength(1);
  });

  it("never sends the job's notice for a membership staff marked lapsed", async () => {
    const [m] = await db.insert(schema.members).values({ email: "byhand@example.org", firstName: "Sam", lastName: "Reid" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "lapsed", currentPeriodEnd: ENDED });

    const report = await run();

    expect(report.notice).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toHaveLength(0);
  });

  it("in one batch, emails each member not yet told once and skips the one already told", async () => {
    const told = await member("told@example.org");
    await run();
    expect(sent).toHaveLength(1);
    const fresh = await member("fresh@example.org");
    const fresh2 = await member("fresh2@example.org");
    const candidate = async (memberId: string, email: string) => {
      const [ms] = await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
      return { id: ms!.id, memberId, first: "Jane", last: "Okafor", email, tier: "UK member", endsAt: ENDED, pricePennies: 5000, subscriptionId: null };
    };

    const result = await svc.notifyLapsed([await candidate(told, "told@example.org"), await candidate(fresh, "fresh@example.org"), await candidate(fresh2, "fresh2@example.org")]);

    expect(result).toMatchObject({ due: 2, sent: 2 });
    expect(sent.slice(1).map((m) => m.to)).toEqual(["fresh@example.org", "fresh2@example.org"]);
    expect(await commsFor(told)).toHaveLength(1);
    expect(await commsFor(fresh)).toHaveLength(1);
  });

  it("sends nothing, and logs nothing, while email is not configured", async () => {
    emailLive = false;
    const id = await member("dormant@example.org");

    const report = await run();

    // The lapse still happens: it is the answer to a question about the member,
    // and it does not wait on the SES keys.
    expect(report.lapsed).toBe(1);
    expect(await statusOf(id)).toBe("lapsed");
    // But nothing is sent, and — the part that matters — nothing is logged, so
    // no false history is written that would suppress the notice later.
    expect(report.notice).toMatchObject({ emailLive: false, sent: 0 });
    expect(sent).toHaveLength(0);
    expect(await commsFor(id)).toHaveLength(0);
  });

  it("tells every member a run lapses, however many there are", async () => {
    // No limit on the list: it is dated off each member's own end date, and
    // tests/integration/reminders-year.integration.test.ts holds it to that.
    for (let i = 0; i < 150; i += 1) await member(`many${i}@example.org`);

    const report = await run();

    expect(report.lapsed).toBe(150);
    expect(report.notice).toMatchObject({ due: 150, sent: 150, failed: 0 });
    expect(sent).toHaveLength(150);
  });
});
