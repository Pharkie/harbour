import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

/**
 * PAY FIRST, THEN SUBMIT, for the UKCP renewal and the five-year
 * re-accreditation alike.
 *
 * The member's press on the review step checks the renewal is complete and
 * opens Stripe Checkout; it submits nothing. Only the payment settling, from
 * the webhook or the success page's claim, submits the renewal and sends the
 * "We've received…" email, once, however often Stripe delivers. A cancelled
 * payment leaves the draft as it was.
 *
 * Driven through the REAL routes (the press, the webhook with a REAL
 * signature, the success page's claim) for the reason payment-emails
 * .integration.test.ts gives. The Stripe SDK is faked (its `webhooks`
 * namespace is the genuine one) and the sender is faked one layer below the
 * chokepoint, so every email really renders.
 *
 * The clock is 15 Jul 2027: the June round's 2027 year (1 Jun 2026 – 31 May
 * 2027) has ended and can be submitted. A registrant first registered on
 * 1 Jun 2008 re-accredits in 2027, so theirs is the five-year.
 */
type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueuePaymentEmailRetry: async () => undefined };
});

/** Every Checkout Session asked for, as its params. */
const created: Record<string, unknown>[] = [];
/** Flip on to have Stripe refuse the Session, as an outage would. */
let refuse = false;
/** Stripe's own record of each Session: open until paid or expired. */
type FakeSession = { status: "open" | "complete" | "expired"; contributionId: string; amount: number };
const sessions = new Map<string, FakeSession>();
/** Every Session closed through the API, and every refund asked for. */
const expired: string[] = [];
const refunds: { params: Record<string, unknown>; idempotencyKey?: string }[] = [];

/** What Stripe answers about a Session; a paid one's payment intent is named for it. */
const asStripe = (id: string, s: FakeSession) => ({
  id,
  mode: "payment",
  status: s.status,
  payment_status: s.status === "complete" ? "paid" : "unpaid",
  metadata: { contributionId: s.contributionId, contributionType: "registration_fee" },
  payment_intent: s.status === "complete" ? `pi_${id}` : null,
  amount_total: s.amount,
  currency: "gbp",
  customer_details: { email: null, name: null },
});

vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  const noSuch = (what: string, code?: string) => new actual.default.errors.StripeInvalidRequestError({ message: what, type: "invalid_request_error", code } as never);
  class FakeStripe {
    static errors = actual.default.errors;
    /** The genuine HMAC verification. */
    webhooks = actual.default.webhooks;
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: { metadata: { contributionId: string }; line_items: { price_data: { unit_amount: number } }[] }) => {
          if (refuse) throw new actual.default.errors.StripeAPIError({ message: "Stripe is unavailable", type: "api_error" } as never);
          created.push(params);
          const id = `cs_fake_${created.length}`;
          sessions.set(id, { status: "open", contributionId: params.metadata.contributionId, amount: params.line_items[0]!.price_data.unit_amount });
          return { id, url: `https://checkout.stripe.test/${created.length}` };
        },
        retrieve: async (id: string) => {
          const s = sessions.get(id);
          if (!s) throw noSuch("No such checkout.session", "resource_missing");
          return asStripe(id, s);
        },
        expire: async (id: string) => {
          const s = sessions.get(id);
          if (s?.status !== "open") throw noSuch("Only open Checkout Sessions can be expired");
          s.status = "expired";
          expired.push(id);
          return asStripe(id, s);
        },
      },
    };
    refunds = {
      create: async (params: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
        refunds.push({ params, idempotencyKey: opts?.idempotencyKey });
        return { id: `re_fake_${refunds.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("UKCP renewals: pay first, then submit (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/accreditation.js");
  let route: typeof import("../../src/pages/api/account/accreditation.js");
  let paidRoute: typeof import("../../src/pages/api/account/accreditation/paid.js");
  let webhook: typeof import("../../src/pages/api/stripe/webhook.js");
  let RealStripe: typeof import("stripe").default;
  let n = 0;

  const YEAR = 2027;
  const PERIOD = "1 Jun 2026 – 31 May 2027";
  const RECEIVED = `We’ve received your UKCP registration renewal (${PERIOD})`;
  const RECEIVED_FIVE_YEAR = `We’ve received your UKCP five-year re-accreditation (${PERIOD})`;
  const PAYMENT_RECEIPT = `Your receipt from the ${ORG_SHORT_NAME}`;
  const REFUNDED = "We’ve refunded £55";

  const asLocation = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });

  /** "Pay the £55 fee" (or "Submit for review"), pressed on the review step. */
  const press = (actor: { id: string; role: string }, submissionId: string) => {
    const form = new FormData();
    form.set("action", "submit");
    form.set("submissionId", submissionId);
    form.set("year", String(YEAR));
    return route.POST({
      locals: { actor },
      request: new Request("http://localhost/api/account/accreditation", { method: "POST", body: form }),
      redirect: asLocation,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };

  /** Stripe sending the member back from a paid Session. */
  const comeBack = (sessionId: string) =>
    paidRoute.GET({
      url: new URL(`http://localhost/api/account/accreditation/paid?year=${YEAR}&session_id=${sessionId}`),
      redirect: asLocation,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  /** A genuinely signed delivery of `payload`, exactly as Stripe sends it. */
  const deliver = (payload: string) =>
    webhook.POST({
      request: new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: { "content-type": "application/json", "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }) },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  /** Stripe's event about a Session, carrying Stripe's record of it. */
  const sessionEvent = (type: "checkout.session.completed" | "checkout.session.expired", sessionId: string) =>
    JSON.stringify({ id: `evt_${n++}`, type, data: { object: asStripe(sessionId, sessions.get(sessionId)!) } });

  /** The member pays on Stripe's page: the Session completes, and Stripe says so. */
  const pays = async (sessionId: string) => {
    sessions.get(sessionId)!.status = "complete";
    return deliver(sessionEvent("checkout.session.completed", sessionId));
  };

  beforeAll(async () => {
    // Read into module-level consts at import (services/stripe.ts), so stubbed
    // BEFORE the first dynamic import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/accreditation.js");
    route = await import("../../src/pages/api/account/accreditation.js");
    paidRoute = await import("../../src/pages/api/account/accreditation/paid.js");
    webhook = await import("../../src/pages/api/stripe/webhook.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-07-15T12:00:00Z"));
    sent.length = 0;
    created.length = 0;
    sessions.clear();
    expired.length = 0;
    refunds.length = 0;
    refuse = false;
  });
  afterEach(() => vi.useRealTimers());

  // ── fixtures ──────────────────────────────────────────────────────────────

  async function registrant(firstRegistered: string | null) {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `paying${n}@example.org`, firstName: "Iris", lastName: `Murdoch${n}`, ukcpRegistered: true, ukcpFirstRegistered: firstRegistered })
      .returning({ id: schema.members.id });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `pay-first-tier-${n}`, name: "Full member", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }

  /** The annual renewal's parts, complete: insurance and its certificate, the
   *  hours, the declarations, 25 evidenced CPD hours, a confirmed supervisor. */
  async function completeAnnualParts(id: string, cpd: { activityType: number; hours: number }[] = [{ activityType: 1, hours: 25 }]) {
    await db
      .update(schema.accreditationSubmissions)
      .set({
        insuranceProvider: "Balens",
        insurancePolicyNo: "P-2027",
        insuranceExpiry: "2028-03-31",
        insuranceEvidenceKey: "insurance-evidence/x.pdf",
        privateClientHours: 540,
        declComplaints: false,
        declDisciplined: false,
        declCriminal: false,
        declSuspended: false,
      })
      .where(eq(schema.accreditationSubmissions.id, id));
    await db.insert(schema.cpdEntries).values(cpd.map((e, i) => ({ submissionId: id, ...e, evidenceKey: `cpd-evidence/${i}.pdf` })));
    await db
      .insert(schema.supervisionArrangements)
      .values({ submissionId: id, supervisorName: "Dr Elske van Dijken", totalHours: 17.5, frequency: "monthly", setting: "private", confirmedAt: new Date() });
  }

  /** A complete annual renewal for 2027, its £55 fee owed. */
  async function completeAnnual() {
    const member = await registrant(null);
    const view = await svc.startOwnAccreditation(member, YEAR);
    await completeAnnualParts(view!.id);
    return { member, id: view!.id };
  }

  /** A complete five-year re-accreditation for 2027, its £70 fee owed: the
   *  annual parts, its year's CPD all evidenced, cover for online work, a
   *  reflection, and the five years' CPD (three held, one entered). */
  async function completeFiveYear() {
    const member = await registrant("2008-06-01");
    for (const [year, type] of [[2023, 1], [2024, 1], [2025, 2]] as const) {
      const [sub] = await db.insert(schema.accreditationSubmissions).values({ memberId: member.id, year, status: "approved", feeAmountPennies: 5500, feePaid: true }).returning({ id: schema.accreditationSubmissions.id });
      await db.insert(schema.cpdEntries).values([{ submissionId: sub!.id, activityType: type, hours: 30 }, { submissionId: sub!.id, activityType: 7, hours: 20 }]);
    }
    const view = await svc.startOwnAccreditation(member, YEAR);
    const id = view!.id;
    await completeAnnualParts(id, [{ activityType: 1, hours: 20 }, { activityType: 7, hours: 10 }]);
    await svc.updateOwnAccreditation(member, id, { insuranceCoversOnline: true, reflection: "What five years of practice taught me." });
    await svc.setOwnSummaryYear(member, id, 2026, { categoryAHours: 15, categoryBHours: 5, activityTypes: [1, 7] });
    return { member, id };
  }

  const row = async (id: string) => (await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, id)))[0]!;
  /** The renewal's fee rows in the ledger. */
  const feeRows = async (submissionId: string) =>
    (await db.select().from(schema.contributions).where(eq(schema.contributions.type, "registration_fee"))).filter(
      (c) => (c.metadata as Record<string, unknown> | null)?.submissionId === submissionId,
    );
  const subjects = () => sent.map((s) => s.subject).sort();
  /** The details panel is rendered as "Label: value" lines in the text part. */
  const line = (s: Sent, label: string) => s.text.split("\n").find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2);

  // ── the cases ─────────────────────────────────────────────────────────────

  it("the press opens Checkout and leaves a draft; the payment submits it, with one receipt however often Stripe delivers", async () => {
    const { member, id } = await completeAnnual();

    const res = await press(member, id);
    expect(res.status).toBe(303);
    expect(res.headers.get("location"), "straight to Stripe").toBe("https://checkout.stripe.test/1");
    expect(created).toHaveLength(1);
    expect(created[0]!.success_url).toBe(`http://localhost/api/account/accreditation/paid?year=${YEAR}&session_id={CHECKOUT_SESSION_ID}`);
    expect(created[0]!.cancel_url).toBe(`http://localhost/account/accreditation?year=${YEAR}`);
    expect((created[0]!.line_items as { price_data: { product_data: { name: string } } }[])[0]!.price_data.product_data.name, "Stripe's page names the fee as the receipt does").toBe(
      `UKCP registration renewal fee, ${PERIOD}`,
    );
    const before = await row(id);
    expect([before.status, before.feePaid, before.declarationSignedAt], "nothing submitted by the press").toEqual(["draft", false, null]);
    expect(sent, "and nothing emailed").toEqual([]);
    const [fee] = await feeRows(id);
    expect([fee!.status, fee!.amountPennies, (fee!.metadata as Record<string, unknown>).submissionId]).toEqual(["pending", 5500, id]);

    // Paid: Stripe's webhook, then the member's browser coming back, then two
    // redeliveries. One submission, one of each email.
    expect((await pays("cs_fake_1")).status).toBe(200);
    const back = await comeBack("cs_fake_1");
    expect(back.headers.get("location")).toBe(`/account/accreditation?year=${YEAR}&paid=1`);
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));

    const after = await row(id);
    expect([after.status, after.feePaid]).toEqual(["submitted", true]);
    expect(after.declarationSignedAt, "signed when it was submitted").toBeTruthy();
    expect(subjects()).toEqual([PAYMENT_RECEIPT, RECEIVED].sort());
    expect(line(sent.find((s) => s.subject === PAYMENT_RECEIPT)!, "For")).toBe(`UKCP registration renewal fee, ${PERIOD}`);
    expect(refunds, "nothing given back").toEqual([]);
    // In the officer's queue now, and only now.
    const queue = await svc.listSubmissionsForReview({ id: member.id, role: "registration_officer" } as never);
    expect(queue.map((q) => [q.id, q.fee.paid])).toEqual([[id, true]]);
  });

  it("the success page alone submits it, before the webhook arrives; the webhook then finds nothing to do", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    sessions.get("cs_fake_1")!.status = "complete";

    await comeBack("cs_fake_1");
    expect((await row(id)).status).toBe("submitted");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));
    expect(subjects()).toEqual([PAYMENT_RECEIPT, RECEIVED].sort());
  });

  it("a cancelled payment leaves the draft as it was, and the next press pays the same fee", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    const [fee] = await feeRows(id);

    // Cancelling on Stripe's page sends nothing; the Session lapsing later
    // sends `checkout.session.expired`, which a UKCP fee ignores. And coming
    // back from a Session that was never paid settles nothing.
    expect((await deliver(sessionEvent("checkout.session.expired", "cs_fake_1"))).status).toBe(200);
    await comeBack("cs_fake_1");

    const after = await row(id);
    expect([after.status, after.feePaid, after.declarationSignedAt]).toEqual(["draft", false, null]);
    expect(sent).toEqual([]);

    // Pressing again closes the first Stripe page before opening the second:
    // one fee is never payable on two pages.
    await press(member, id);
    expect(created, "a second Session").toHaveLength(2);
    expect(expired, "the first one closed").toEqual(["cs_fake_1"]);
    expect((await feeRows(id)).map((c) => [c.id, c.status]), "for the same pending fee").toEqual([[fee!.id, "pending"]]);
  });

  it("Stripe refusing the Session leaves the draft, and the page says payment could not start", async () => {
    const { member, id } = await completeAnnual();
    refuse = true;
    const res = await press(member, id);
    expect(res.headers.get("location")).toBe(`/account/accreditation?year=${YEAR}&error=payment-unavailable`);
    expect((await row(id)).status).toBe("draft");
    expect(sent).toEqual([]);
  });

  it("an incomplete renewal opens no payment", async () => {
    const member = await registrant(null);
    const view = await svc.startOwnAccreditation(member, YEAR);
    const res = await press(member, view!.id);
    expect(res.headers.get("location")).toBe(`/account/accreditation?year=${YEAR}&error=incomplete`);
    expect(created).toEqual([]);
    expect(await feeRows(view!.id)).toEqual([]);
  });

  it("with nothing owed it submits at once: a fee the office recorded, and a fee set to £0", async () => {
    const officer = { id: (await registrant(null)).id, role: "registration_officer" } as never;

    const recorded = await completeAnnual();
    await svc.payRegistrationFee(officer, recorded.id);
    const res = await press(recorded.member, recorded.id);
    expect(res.headers.get("location")).toBe(`/account/accreditation?year=${YEAR}&submitted=1`);
    expect((await row(recorded.id)).status).toBe("submitted");

    const free = await completeAnnual();
    await db.update(schema.accreditationSubmissions).set({ feeAmountPennies: 0 }).where(eq(schema.accreditationSubmissions.id, free.id));
    expect((await press(free.member, free.id)).headers.get("location")).toBe(`/account/accreditation?year=${YEAR}&submitted=1`);
    expect([(await row(free.id)).status, (await row(free.id)).feePaid]).toEqual(["submitted", false]);

    expect(created, "no Checkout for either").toEqual([]);
    expect(subjects()).toEqual([RECEIVED, RECEIVED]);
  });

  it("a renewal made incomplete while Checkout was open keeps its paid fee and stays a draft until it is complete", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    // An edit to the supervisor's hours sends their confirmation back to awaiting.
    await db.update(schema.supervisionArrangements).set({ confirmedAt: null }).where(eq(schema.supervisionArrangements.submissionId, id));

    await pays("cs_fake_1");
    expect([(await row(id)).status, (await row(id)).feePaid]).toEqual(["draft", true]);
    expect(subjects(), "the payment's receipt only").toEqual([PAYMENT_RECEIPT]);

    await db.update(schema.supervisionArrangements).set({ confirmedAt: new Date() }).where(eq(schema.supervisionArrangements.submissionId, id));
    expect((await press(member, id)).headers.get("location"), "Submit for review, with nothing owed").toBe(`/account/accreditation?year=${YEAR}&submitted=1`);
    expect((await row(id)).status).toBe("submitted");
    expect(subjects()).toEqual([PAYMENT_RECEIPT, RECEIVED].sort());
  });

  it("a renewal submitted before its fee was paid is left as it was when the fee is paid", async () => {
    const member = await registrant(null);
    const signed = new Date("2027-06-20T10:00:00Z");
    const [sub] = await db
      .insert(schema.accreditationSubmissions)
      .values({ memberId: member.id, year: YEAR, status: "submitted", feeAmountPennies: 5500, declarationSignedAt: signed })
      .returning({ id: schema.accreditationSubmissions.id });
    const pay = await svc.startRegistrationFeePayment(member, sub!.id, { successUrl: "https://example.org/paid", cancelUrl: "https://example.org/back" });
    expect(pay.ok).toBe(true);

    await pays("cs_fake_1");
    const after = await row(sub!.id);
    expect([after.status, after.feePaid, after.declarationSignedAt?.toISOString()]).toEqual(["submitted", true, signed.toISOString()]);
    expect(subjects(), "no second 'We've received'").toEqual([PAYMENT_RECEIPT]);
  });

  it("the five-year re-accreditation pays its own £70 the same way, and gets its own receipts", async () => {
    const { member, id } = await completeFiveYear();
    expect((await press(member, id)).headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect((await row(id)).status).toBe("draft");
    const [fee] = await feeRows(id);
    expect(fee!.amountPennies).toBe(7000);
    expect((created[0]!.line_items as { price_data: { product_data: { name: string } } }[])[0]!.price_data.product_data.name).toBe(`UKCP five-year re-accreditation fee, ${PERIOD}`);

    await pays("cs_fake_1");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));
    expect([(await row(id)).status, (await row(id)).kind]).toEqual(["submitted", "five_year"]);
    expect(subjects()).toEqual([PAYMENT_RECEIPT, RECEIVED_FIVE_YEAR].sort());
    const receipt = sent.find((s) => s.subject === PAYMENT_RECEIPT)!;
    expect(line(receipt, "For")).toBe(`UKCP five-year re-accreditation fee, ${PERIOD}`);
    expect(line(receipt, "Amount")).toBe("£70");
  });
  it("pressing Pay again once the first page was paid opens no second one, and settles the first", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    // Paid in the other tab; Stripe's webhook has not arrived yet.
    sessions.get("cs_fake_1")!.status = "complete";

    const res = await press(member, id);
    expect(res.headers.get("location"), "the page says where it stands").toBe(`/account/accreditation?year=${YEAR}&paid=1`);
    expect(created, "no second Stripe page").toHaveLength(1);
    expect((await row(id)).status, "settled from Stripe's own record").toBe("submitted");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));
    expect(subjects()).toEqual([PAYMENT_RECEIPT, RECEIVED].sort());
  });

  it("a fee paid on two pages keeps the first payment and refunds the second, once", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    // A page opened before Harbour kept the Session's id (or one Stripe could
    // not be asked about) is not closed by the next press.
    const [fee] = await feeRows(id);
    await db.update(schema.contributions).set({ metadata: { submissionId: id } }).where(eq(schema.contributions.id, fee!.id));
    await press(member, id);
    expect(created).toHaveLength(2);

    await pays("cs_fake_1");
    await pays("cs_fake_2");
    // The second page's success return and a redelivery change nothing more.
    await comeBack("cs_fake_2");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_2"));

    const rows = await feeRows(id);
    const first = rows.find((c) => c.id === fee!.id)!;
    const second = rows.find((c) => c.id !== fee!.id)!;
    expect([first.status, first.stripePaymentIntentId], "the first payment is the fee").toEqual(["succeeded", "pi_cs_fake_1"]);
    expect([second.status, second.stripePaymentIntentId, second.amountPennies, second.refundAmountPennies], "the second is on the ledger, refunded").toEqual(["refunded", "pi_cs_fake_2", 5500, 5500]);
    expect(refunds.map((r) => r.params), "one refund, of the second payment").toEqual([{ payment_intent: "pi_cs_fake_2", amount: 5500, reason: "requested_by_customer", metadata: expect.any(Object) }]);
    expect((await row(id)).status).toBe("submitted");
    expect(subjects(), "one of each, and the refund told").toEqual([PAYMENT_RECEIPT, RECEIVED, REFUNDED].sort());
    expect(line(sent.find((s) => s.subject === REFUNDED)!, "For")).toBe(`UKCP registration renewal fee, ${PERIOD}`);
  });

  it("a page Harbour couldn't close, paid after the office recorded the fee, is on the ledger and refunded, with an audit entry", async () => {
    const officer = { id: (await registrant(null)).id, role: "registration_officer" } as never;
    const { member, id } = await completeAnnual();
    await press(member, id);
    // The page's Session was never kept on its row, so the office's record
    // can't close it: the row is closed, the page stays open at Stripe.
    const [fee] = await feeRows(id);
    await db.update(schema.contributions).set({ metadata: { submissionId: id } }).where(eq(schema.contributions.id, fee!.id));
    expect(await svc.payRegistrationFee(officer, id)).toEqual({ paid: true });
    expect(expired, "nothing Harbour could close").toEqual([]);
    expect((await feeRows(id)).find((c) => c.id === fee!.id)?.status, "closed, not deleted").toBe("failed");

    await pays("cs_fake_1");
    await comeBack("cs_fake_1");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_1"));

    const rows = await feeRows(id);
    const recorded = rows.find((c) => c.source === "manual")!;
    const card = rows.find((c) => c.id === fee!.id)!;
    expect([recorded.status, recorded.amountPennies], "the office's record is the fee").toEqual(["succeeded", 5500]);
    expect([card.status, card.stripePaymentIntentId, card.refundAmountPennies, (card.metadata as Record<string, unknown>).secondPaymentOf], "the card payment is on the ledger, refunded").toEqual([
      "refunded",
      "pi_cs_fake_1",
      5500,
      recorded.id,
    ]);
    expect(refunds.map((r) => r.params), "one refund, of the card payment").toEqual([{ payment_intent: "pi_cs_fake_1", amount: 5500, reason: "requested_by_customer", metadata: expect.any(Object) }]);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.refunded"));
    expect(audit.map((a) => a.subjectId), "one refund entry, on the member").toEqual([(member as { id: string }).id]);
    expect(subjects(), "no receipt for the refunded payment; the refund told").not.toContain(PAYMENT_RECEIPT);
    expect(subjects()).toContain(REFUNDED);
  });

  it("two lines for one fee both paid: the first is the fee, the second is refunded, once", async () => {
    const { member, id } = await completeAnnual();
    await press(member, id);
    // A second line for the same fee (a page opened before the first's row was
    // found, say), on a page of its own.
    const [first] = await feeRows(id);
    await db.update(schema.contributions).set({ status: "failed", metadata: { submissionId: id, checkoutSessionId: "cs_fake_1" } }).where(eq(schema.contributions.id, first!.id));
    await press(member, id);
    expect(created).toHaveLength(2);
    const second = (await feeRows(id)).find((c) => c.id !== first!.id)!;

    await pays("cs_fake_1");
    await pays("cs_fake_2");
    await deliver(sessionEvent("checkout.session.completed", "cs_fake_2"));

    const rows = await feeRows(id);
    expect(rows.find((c) => c.id === first!.id)?.status, "the first payment is the fee").toBe("succeeded");
    expect(rows.find((c) => c.id === second.id)?.status, "the second is refunded").toBe("refunded");
    expect(refunds.map((r) => r.params)).toEqual([{ payment_intent: "pi_cs_fake_2", amount: 5500, reason: "requested_by_customer", metadata: expect.any(Object) }]);
    expect((await row(id)).status).toBe("submitted");
  });
});
