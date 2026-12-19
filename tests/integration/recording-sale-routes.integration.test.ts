import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A recording sale, through the REAL routes: the buy form, the staff
 * `recording-sale` verbs, the webhook with a real signature (settled, expired,
 * refunded). The Stripe SDK is faked (its `webhooks` namespace is the genuine
 * one) and the sender one layer below the chokepoint, as
 * journal-one-payment.integration.test.ts does, so every email really renders.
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

const created: Record<string, unknown>[] = [];
type FakeSession = { status: "open" | "complete" | "expired"; contributionId: string; type: string; amount: number };
const sessions = new Map<string, FakeSession>();
const expired: string[] = [];
const refunds: { params: Record<string, unknown> }[] = [];

const asStripe = (id: string, s: FakeSession) => ({
  id,
  mode: "payment",
  status: s.status,
  payment_status: s.status === "complete" ? "paid" : "unpaid",
  metadata: { contributionId: s.contributionId, contributionType: s.type },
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
    webhooks = actual.default.webhooks;
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: { metadata: { contributionId: string; contributionType: string }; line_items: { price_data: { unit_amount: number } }[] }) => {
          created.push(params);
          const id = `cs_fake_${created.length}`;
          sessions.set(id, { status: "open", contributionId: params.metadata.contributionId, type: params.metadata.contributionType, amount: params.line_items[0]!.price_data.unit_amount });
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
      create: async (params: Record<string, unknown>) => {
        refunds.push({ params });
        return { id: `re_fake_${refunds.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("selling a recording, through the routes (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let saleRoute: typeof import("../../src/pages/api/events/[id]/recording-sale.js");
  let returnRoute: typeof import("../../src/pages/api/events/[id]/checkout-return.js");
  let webhook: typeof import("../../src/pages/api/stripe/webhook.js");
  let sales: typeof import("../../src/services/event-recording-sales.js");
  let recs: typeof import("../../src/services/event-recordings.js");
  let RealStripe: typeof import("stripe").default;
  let n = 0;

  type Actor = { id: string; role: "member" | "events_admin" } | null;
  let eventId: string;
  let slug: string;
  let staff: { id: string; role: "events_admin" };
  let reader: { id: string; role: "member" };
  let member: { id: string; role: "member" };

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
    saleRoute = await import("../../src/pages/api/events/[id]/recording-sale.js");
    returnRoute = await import("../../src/pages/api/events/[id]/checkout-return.js");
    webhook = await import("../../src/pages/api/stripe/webhook.js");
    sales = await import("../../src/services/event-recording-sales.js");
    recs = await import("../../src/services/event-recordings.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  const person = async (email: string) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Rollo", lastName: email.split("@")[0]! }).returning({ id: schema.members.id });
    return m!.id;
  };

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    created.length = 0;
    sessions.clear();
    expired.length = 0;
    refunds.length = 0;
    n += 1;
    slug = `heidegger-${n}`;
    const [ev] = await db
      .insert(schema.events)
      .values({ slug, title: "Heidegger in the consulting room", startsAt: new Date("2026-01-15T18:30:00Z"), endsAt: new Date("2026-01-15T20:00:00Z"), published: true, recordingPricePennies: 1000, recordingMemberPricePennies: 500 })
      .returning({ id: schema.events.id });
    eventId = ev!.id;
    await db.insert(schema.eventRecordings).values({ eventId, label: "Talk", url: "https://vimeo.com/talk", visibility: "booked" });
    staff = { id: await person("events@example.org"), role: "events_admin" };
    await db.insert(schema.memberRoles).values({ memberId: staff.id, role: "events_admin" }).onConflictDoNothing();
    reader = { id: await person("reader@example.org"), role: "member" };
    member = { id: await person("member@example.org"), role: "member" };
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: member.id, tierId: tier!.id, status: "active" });
  });

  /** The buy form on the event page, pressed by `actor`. */
  const buy = (actor: Actor) => {
    const form = new FormData();
    form.set("slug", slug);
    form.set("recording", "1");
    return bookRoute.POST({
      params: { id: eventId },
      request: new Request(`http://localhost/api/events/${eventId}/book`, { method: "POST", body: form }),
      locals: { actor, member: actor ? { email: `${actor.id}@example.org` } : null },
      redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }),
      clientAddress: "203.0.113.7",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };
  const deliver = (payload: string) =>
    webhook.POST({
      request: new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: { "content-type": "application/json", "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }) },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  const completed = (id: string) => JSON.stringify({ id: `evt_${n++}`, type: "checkout.session.completed", data: { object: asStripe(id, sessions.get(id)!) } });
  const expiredEvent = (id: string) => JSON.stringify({ id: `evt_${n++}`, type: "checkout.session.expired", data: { object: { ...asStripe(id, sessions.get(id)!), status: "expired" } } });
  const pays = (id: string) => {
    sessions.get(id)!.status = "complete";
    return deliver(completed(id));
  };
  const chargeRefunded = (paymentIntent: string, amount: number) =>
    JSON.stringify({ id: `evt_${n++}`, type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: paymentIntent, amount_refunded: amount, refunds: { data: [{ id: `re_${n}` }] } } } });

  const rows = () => db.select().from(schema.contributions).where(eq(schema.contributions.type, "event_ticket"));
  const tickets = () => db.select().from(schema.eventRecordingTickets);
  const watchable = async (a: Actor) => (await recs.listRecordingsForViewer(a, eventId)).filter((r) => !r.locked).map((r) => r.label);
  const subjects = () => sent.map((s) => s.subject);

  it("the buy form opens Stripe at the buyer's own price, naming the recording", async () => {
    const res = await buy(member);
    expect(res.headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect((await rows()).map((c) => [c.status, c.amountPennies, c.metadata?.recording])).toEqual([["pending", 500, true]]);
    expect(JSON.stringify(created[0])).toContain("Recording of Heidegger in the consulting room");
    expect((await buy(reader)).headers.get("location")).toBe("https://checkout.stripe.test/2");
    expect((await rows()).map((c) => c.amountPennies).sort((a, b) => a - b)).toEqual([500, 1000]);
  });

  it("refuses a signed-out reader, and a non-member on a members' event", async () => {
    expect((await buy(null)).headers.get("location")).toContain("recording=sign_in");
    await db.update(schema.events).set({ memberOnly: true }).where(eq(schema.events.id, eventId));
    expect((await buy(reader)).headers.get("location")).toContain("recording=for_members");
    expect(await rows()).toHaveLength(0);
    expect((await buy(member)).headers.get("location")).toBe("https://checkout.stripe.test/1");
  });

  it("a webhook-settled purchase becomes watchable, with one confirmation however often Stripe delivers", async () => {
    await buy(reader);
    expect(await watchable(reader)).toEqual([]);
    await pays("cs_fake_1");
    expect(await watchable(reader)).toEqual(["Talk"]);
    await deliver(completed("cs_fake_1"));
    expect(subjects()).toEqual(["Your recording of Heidegger in the consulting room"]);
    expect(await sales.recordingPurchaseState(reader.id, eventId)).toBe("held");
    expect(await sales.recordingSaleState(staff, eventId).then((s) => s.sold)).toBe(1);
  });

  it("the return from Stripe lands on the recording notice, and says nothing of the unpaid", async () => {
    await buy(reader);
    const back = (qs: string) =>
      returnRoute.GET({
        params: { id: eventId },
        url: new URL(`http://localhost/api/events/${eventId}/checkout-return?${qs}`),
        redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any) as Promise<Response>;
    expect((await back("paid=1&recording=1")).headers.get("location")).toBe(`/events/${slug}?recording=bought#event-booking-panel`);
    expect(await sales.recordingPurchaseState(reader.id, eventId)).toBe("pending");
    expect(await sales.recordingPurchaseState(member.id, eventId)).toBe("none");
  });

  it("checkout.session.expired removes the unpaid purchase and sends no email", async () => {
    await buy(reader);
    await deliver(expiredEvent("cs_fake_1"));
    expect(await rows()).toHaveLength(0);
    expect(await tickets()).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(await watchable(reader)).toEqual([]);
  });

  it("a full refund through the webhook locks the recording again", async () => {
    await buy(reader);
    await pays("cs_fake_1");
    expect(await watchable(reader)).toEqual(["Talk"]);
    await deliver(chargeRefunded("pi_cs_fake_1", 1000));
    expect((await rows()).map((c) => c.status)).toEqual(["refunded"]);
    expect(await watchable(reader)).toEqual([]);
  });

  it("a second press closes the first Stripe page and pays the same line", async () => {
    await buy(reader);
    expect((await buy(reader)).headers.get("location")).toBe("https://checkout.stripe.test/2");
    expect(expired).toEqual(["cs_fake_1"]);
    const [line] = await rows();
    expect((await rows()).map((c) => c.status)).toEqual(["pending"]);
    expect(await tickets()).toHaveLength(1);
    expect([sessions.get("cs_fake_1")!.contributionId, sessions.get("cs_fake_2")!.contributionId]).toEqual([line!.id, line!.id]);
  });

  it("a press after the first page was paid settles it and opens no second page", async () => {
    await buy(reader);
    sessions.get("cs_fake_1")!.status = "complete";
    const res = await buy(reader);
    expect(res.headers.get("location")).toContain("recording=already_has_access");
    expect(created).toHaveLength(1);
    expect((await rows()).map((c) => c.status)).toEqual(["succeeded"]);
    expect(await watchable(reader)).toEqual(["Talk"]);
  });

  it("a press when Stripe cannot say what became of the first page is refused, not guessed", async () => {
    await buy(reader);
    // The first page is open and Stripe refuses to close it (paid in the last second, say).
    sessions.get("cs_fake_1")!.status = "open";
    const real = sessions.get("cs_fake_1")!;
    sessions.delete("cs_fake_1");
    sessions.set("cs_fake_1", real);
    const stripeMod = await import("../../src/services/stripe-client.js");
    const spy = vi.spyOn(stripeMod.getStripe().checkout.sessions, "retrieve").mockRejectedValueOnce(new Error("network"));
    const res = await buy(reader);
    spy.mockRestore();
    expect(res.headers.get("location")).toContain("recording=unavailable");
    expect(created).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("a page Harbour never kept the id of is not closed, and both paid: the first payment is kept, the second refunded once, one confirmation", async () => {
    await buy(reader);
    const [first] = await rows();
    await db.update(schema.contributions).set({ metadata: { eventId, ticket: "Recording", recording: true } }).where(eq(schema.contributions.id, first!.id));
    await buy(reader);
    expect(created).toHaveLength(2);
    expect(await rows(), "the same line, reused").toHaveLength(1);
    await pays("cs_fake_1");
    await pays("cs_fake_2");
    await deliver(completed("cs_fake_2"));
    const all = await rows();
    expect(all.map((c) => c.status).sort()).toEqual(["refunded", "succeeded"]);
    expect(refunds.map((r) => r.params.payment_intent)).toEqual(["pi_cs_fake_2"]);
    expect(subjects().filter((s) => s.startsWith("Your recording"))).toHaveLength(1);
    expect(await watchable(reader)).toEqual(["Talk"]);
    expect(await sales.recordingSaleState(staff, eventId).then((s) => s.sold)).toBe(1);
  });

  it("two settled purchases of one recording by one person: the second is refunded", async () => {
    const mk = async () => {
      const [c] = await db.insert(schema.contributions).values({ memberId: reader.id, type: "event_ticket", amountPennies: 1000, status: "pending", metadata: { eventId, ticket: "Recording", recording: true } }).returning({ id: schema.contributions.id });
      await db.insert(schema.eventRecordingTickets).values({ eventId, memberId: reader.id, contributionId: c!.id, pricePennies: 1000 });
      return c!.id;
    };
    const one = await mk();
    const two = await mk();
    sessions.set("cs_a", { status: "complete", contributionId: one, type: "event_ticket", amount: 1000 });
    sessions.set("cs_b", { status: "complete", contributionId: two, type: "event_ticket", amount: 1000 });
    await deliver(completed("cs_a"));
    await deliver(completed("cs_b"));
    const all = await rows();
    expect(all.find((c) => c.id === one)!.status).toBe("succeeded");
    expect(all.find((c) => c.id === two)!.status).toBe("refunded");
    expect(refunds.map((r) => r.params.payment_intent)).toEqual(["pi_cs_b"]);
    expect(subjects().filter((s) => s.startsWith("Your recording"))).toHaveLength(1);
    expect(await sales.recordingSaleState(staff, eventId).then((s) => s.sold)).toBe(1);
  });

  it("two presses at the same moment on a free recording make one purchase", async () => {
    await db.update(schema.events).set({ recordingPricePennies: 0, recordingMemberPricePennies: 0 }).where(eq(schema.events.id, eventId));
    const [a, b] = await Promise.all([sales.bookRecording(reader, eventId), sales.bookRecording(reader, eventId)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(await tickets()).toHaveLength(1);
  });

  it("somebody who paid for a place held by another already has the recording", async () => {
    const guest = await person("guest@example.org");
    const [c] = await db.insert(schema.contributions).values({ memberId: reader.id, type: "event_ticket", amountPennies: 1000, status: "succeeded" }).returning({ id: schema.contributions.id });
    await db.insert(schema.eventTickets).values({ eventId, memberId: guest, contributionId: c!.id, attendeeName: "G", attendeeEmail: "guest@example.org", ticketType: "Standard" });
    expect(await sales.bookRecording(reader, eventId)).toEqual({ ok: false, reason: "already_has_access" });
  });

  it("refuses prices of 1p to 29p, and accepts £0 and 30p", async () => {
    await expect(sales.setRecordingPrices(staff, eventId, { pricePennies: 29, memberPricePennies: 0 })).rejects.toThrow(/£0 or at least/);
    await expect(sales.setRecordingPrices(staff, eventId, { pricePennies: 1000, memberPricePennies: 1 })).rejects.toThrow(/£0 or at least/);
    expect(await sales.setRecordingPrices(staff, eventId, { pricePennies: 30, memberPricePennies: 0 })).toEqual({ pricePennies: 30, memberPricePennies: 0 });
  });

  // ── the staff verbs ───────────────────────────────────────────────────────

  const call = (verb: "GET" | "POST" | "PUT" | "DELETE", actor: Actor, body?: unknown) =>
    saleRoute[verb]({
      params: { id: eventId },
      request: new Request(`http://localhost/api/events/${eventId}/recording-sale`, { method: verb, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } }),
      locals: { actor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  it("refuses a member on every staff verb, and lets Events staff through", async () => {
    await db.update(schema.events).set({ recordingPricePennies: null, recordingMemberPricePennies: null }).where(eq(schema.events.id, eventId));
    expect((await call("GET", member)).status).toBe(403);
    expect((await call("POST", member)).status).toBe(403);
    expect((await call("PUT", member, { pricePennies: 500, memberPricePennies: 300 })).status).toBe(403);
    expect((await call("DELETE", member)).status).toBe(403);
    expect((await call("POST", null)).status).toBeGreaterThanOrEqual(401);
    expect(await sales.getRecordingOffer(eventId)).toBeNull();

    expect((await call("POST", staff)).status).toBe(200);
    expect((await call("PUT", staff, { pricePennies: 800, memberPricePennies: 400 })).status).toBe(200);
    expect(await sales.getRecordingOffer(eventId)).toEqual({ pricePennies: 800, memberPricePennies: 400 });
    expect((await call("PUT", staff, { pricePennies: "x", memberPricePennies: 400 })).status).toBe(400);
    expect((await call("PUT", staff, { pricePennies: 300, memberPricePennies: 400 })).status).toBe(400);
    expect((await call("DELETE", staff)).status).toBe(200);
    expect(await sales.getRecordingOffer(eventId)).toBeNull();
  });

  // ── the money, in one figure ──────────────────────────────────────────────

  it("the Events report, the Money rail and the ledger agree on an event with places and recordings", async () => {
    const [placeC] = await db.insert(schema.contributions).values({ memberId: member.id, type: "event_ticket", amountPennies: 4500, status: "succeeded", metadata: { eventId, ticket: "Standard" } }).returning({ id: schema.contributions.id });
    await db.insert(schema.eventTickets).values({ eventId, memberId: member.id, contributionId: placeC!.id, attendeeName: "M", attendeeEmail: "member@example.org", ticketType: "Standard", pricePennies: 4500 });
    await buy(reader);
    await pays("cs_fake_1");

    const { getEventMoney } = await import("../../src/services/event-money.js");
    const money = await getEventMoney(staff, eventId);
    expect(money.takenPennies).toBe(5500);
    expect(money.booked).toBe(1);
    const kinds = money.payments.map((p) => p.kind).sort();
    expect(kinds).toEqual(["recording", "ticket"]);

    const { runReport } = await import("../../src/services/reports.js");
    const report = await runReport({ id: staff.id, role: "superadmin" }, "events", { period: { from: "2026-01-01", to: "2026-01-31" }, now: new Date("2026-06-01T00:00:00Z") });
    const row = report.rows.find((r) => (r.drill as { params: { id: string } }).params.id === eventId);
    // Income is the Money rail's figure; the ticket count is places only.
    expect(row?.cells[4]).toBe(money.takenPennies);
    expect(row?.cells[2]).toBe(1);
  });
});
