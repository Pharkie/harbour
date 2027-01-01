import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/** The queues, held here: vitest runs no job runner (services/jobs.ts). */
const queue = vi.hoisted(() => ({
  notices: [] as import("../../src/services/jobs.js").MissedNotice[],
  payments: [] as import("../../src/services/payment-emails.js").PaymentEmailRetry[],
  reminders: [] as { attempt?: number; sentBefore?: number }[],
  drains: [] as (number | undefined)[],
}));
vi.mock("../../src/services/jobs.js", async (original) => ({
  ...(await original<typeof import("../../src/services/jobs.js")>()),
  enqueueMissedNotice: async (notice: import("../../src/services/jobs.js").MissedNotice) => void queue.notices.push(notice),
  enqueuePaymentEmailRetry: async (retry: import("../../src/services/payment-emails.js").PaymentEmailRetry) => void queue.payments.push(retry),
  enqueueScheduledEmail: async (_kind: string, _id: string, _when: Date, again: { attempt?: number; sentBefore?: number }) => void queue.reminders.push(again),
  enqueueCampaignDrain: async (_id: string, _after?: Date, attempt?: number) => void queue.drains.push(attempt),
}));
/** The next send to this address throws before SES is asked. */
const fault = vi.hoisted(() => ({ to: null as string | null, subject: false }));
vi.mock("../../src/services/system-emails.js", async (original) => {
  const real = await original<typeof import("../../src/services/system-emails.js")>();
  return {
    ...real,
    // While `fault.subject`, no caller can read an email's subject.
    resolveSystemEmail: (async (key, opts) => {
      if (fault.subject) throw new Error("template read failed");
      return real.resolveSystemEmail(key, opts);
    }) as typeof real.resolveSystemEmail,
    sendSystemEmail: (async (key, to, opts) => {
      if (fault.to === to) {
        fault.to = null;
        throw new Error("template read failed");
      }
      return real.sendSystemEmail(key, to, opts);
    }) as typeof real.sendSystemEmail,
  };
});

/**
 * A payment or settlement email that did not go, or may not have, is run again
 * from its queue and arrives; other one-off emails are tried once and the office
 * is told; mail to many is never repeated; and one the do-not-email list
 * refuses is told to staff once. An outage stops the office's own notices too. Nothing reaches SES: the
 * keys are strings and `globalThis.fetch` records. Set before the services are
 * imported, because services/ses.ts reads them once.
 */
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_ONLY_TO: "",
  EMAIL_REDIRECT_TO: "",
  EMAIL_DESPITE_SUPPRESSION: "",
  UNSUBSCRIBE_SECRET: "test-unsubscribe-secret",
  STRIPE_SECRET_KEY: "", // dormant: auto-renewal is switched on the row alone
} as const;

const STAFF = "office@example.org";
const LISTED = ["bella@example.org", "cara@example.org"];
const OTHER = "dan@example.org";
const UNCONFIRMED = "Not confirmed as sent.";

describe.skipIf(!hasDb)("automatic emails: sent once, and never silently refused (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: { to: string; subject: string; text: string }[] = [];
  /** Answer this many members' messages before the outage starts. */
  let answered = 0;
  /** Messages to anyone but the office SES was asked to send, answered or not. */
  let asked: string[] = [];
  /** The status SES answers every message with, while not 0. */
  let outage = 0;
  let tierId: string;
  let officeId: string;

  const DAY = 86_400_000;
  const soon = () => new Date(Date.now() + 20 * DAY);

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(ENV)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sent = [];
    asked = [];
    outage = 0;
    answered = 0;
    for (const list of Object.values(queue)) list.length = 0;
    fault.to = null;
    fault.subject = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      if (url.endsWith("/account")) return new Response(JSON.stringify({ SendQuota: { MaxSendRate: 1000 } }), { status: 200 });
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      const body = JSON.parse(raw) as { Destination: { ToAddresses: string[] }; Content: { Simple: { Subject: { Data: string }; Body: { Text: { Data: string } } } } };
      const to = body.Destination.ToAddresses[0]!;
      if (to !== STAFF) asked.push(to);
      if (outage && (to === STAFF || answered-- <= 0)) return new Response("{}", { status: outage });
      sent.push({ to, subject: body.Content.Simple.Subject.Data, text: body.Content.Simple.Body.Text.Data });
      return new Response(JSON.stringify({ MessageId: "m-1" }), { status: 200 });
    }) as typeof fetch;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
    const [office] = await db.insert(schema.members).values({ email: STAFF, firstName: "Olive", lastName: "Office" }).returning({ id: schema.members.id });
    officeId = office!.id;
    await db.insert(schema.memberRoles).values({ memberId: officeId, role: "superadmin" });
    await db.insert(schema.emailSuppressions).values(LISTED.map((email) => ({ email, reason: "bounce" as const })));
  });

  async function member(email: string): Promise<string> {
    const [m] = await db.insert(schema.members).values({ email, firstName: email.split("@")[0]!, lastName: "Test" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "manual", currentPeriodEnd: soon(), stripeSubscriptionId: `sub_${email}` });
    return m!.id;
  }
  async function event(extra: Record<string, unknown> = {}) {
    const [ev] = await db.insert(schema.events).values({ title: "Workshop", slug: "workshop", startsAt: new Date(Date.now() + 30 * DAY), published: true, bookingOpen: true, ...extra }).returning();
    return ev!;
  }
  /** Work the queues once, as the job runner would; what fails stays. */
  async function work({ lastAttempt = false } = {}): Promise<void> {
    const { runPaymentEmailRetry } = await import("../../src/services/payment-emails.js");
    const { tellStaffMissed } = await import("../../src/services/refused-email-notice.js");
    for (const retry of queue.payments.splice(0)) {
      await runPaymentEmailRetry(retry, { lastAttempt }).catch(() => {
        if (!lastAttempt) queue.payments.push(retry);
      });
    }
    for (const n of queue.notices.splice(0)) {
      if (!(await tellStaffMissed(n.why, n.headline, n.missed, { retry: false }))) queue.notices.push(n);
    }
  }
  /** The daily read, once every claimed row is old enough to be called missed. */
  async function dailyRead(): Promise<void> {
    const { tellStaffOfUnconfirmed } = await import("../../src/services/renewal-reminders.js");
    await tellStaffOfUnconfirmed(Date.now() + DAY);
  }
  const subjects = () => toStaff().map((m) => m.subject).sort();
  const toStaff = () => sent.filter((m) => m.to === STAFF);
  const rows = (memberId: string) => db.select({ kind: schema.memberCommunications.kind, body: schema.memberCommunications.body }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));

  /** The office turns a member's auto-renewal off, asking for the email. */
  async function turnOff(memberId: string) {
    const { turnOffAutoRenewalForMember } = await import("../../src/services/membership.js");
    await db.update(schema.memberships).set({ renewalType: "auto", cancelAt: null }).where(eq(schema.memberships.memberId, memberId));
    return turnOffAutoRenewalForMember({ id: officeId, role: "superadmin" }, memberId, { reason: "member_asked", email: true });
  }
  const emailedDetail = async () => (await db.select({ action: schema.auditLog.action, detail: schema.auditLog.detail }).from(schema.auditLog)).filter((a) => a.action === "member.autorenewal_turned_off").map((a) => (a.detail as { emailed: string }).emailed);

  it("tells staff of each auto-renewal-off email the list refuses, a second in the year included", async () => {
    const id = await member(LISTED[0]!);

    expect(await turnOff(id)).toEqual({ ok: true, emailed: false });
    expect(await turnOff(id)).toEqual({ ok: true, emailed: false });

    expect(subjects()).toEqual(["A renewal email couldn’t be sent", "A renewal email couldn’t be sent"]);
    expect(await emailedDetail()).toEqual(["no", "no"]);
  });

  it("tells staff of an auto-renewal-off email SES did not answer for, tried once", async () => {
    const id = await member(OTHER);
    outage = 500;
    expect(await turnOff(id)).toEqual({ ok: true, emailed: false });
    outage = 0;
    await work();

    expect(subjects()).toEqual(["A renewal email is not confirmed as sent"]);
    expect(sent.map((m) => m.to)).toEqual([STAFF]);
    expect(await emailedDetail()).toEqual(["no"]);
  });

  it("tells staff of an auto-renewal-off email that threw, and still turns it off", async () => {
    const id = await member(OTHER);
    fault.to = OTHER;

    expect(await turnOff(id)).toEqual({ ok: true, emailed: false });

    expect(subjects()).toEqual(["A renewal email is not confirmed as sent"]);
    expect(await emailedDetail()).toEqual(["no"]);
  });

  it("sends a renewal receipt once when two settlements arrive together", async () => {
    const { sendMembershipRenewalReceipt } = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(OTHER);
    const send = () => sendMembershipRenewalReceipt(`sub_${OTHER}`, "in_1", new Date("2027-09-01T00:00:00Z"), 5000);

    await Promise.all([send(), send()]);

    expect(asked).toEqual([OTHER]);
    expect(await rows(id)).toEqual([{ kind: "membership-renewed:in_1", body: expect.stringContaining("Dear dan,") }]);
  });

  const receipt = async () => {
    const { sendMembershipRenewalReceipt } = await import("../../src/services/stripe-settlement-emails.js");
    return () => sendMembershipRenewalReceipt(`sub_${OTHER}`, "in_1", null, 5000);
  };

  for (const [status, how] of [[500, "did not answer for"], [429, "never took"]] as const) {
    it(`sends a renewal receipt SES ${how} once it recovers, and only once`, async () => {
      const send = await receipt();
      const id = await member(OTHER);
      outage = status;
      await send();
      // One never taken holds no claim: the whole send is queued to run again.
      expect(await rows(id)).toEqual(status === 500 ? [{ kind: "membership-renewed:in_1", body: UNCONFIRMED }] : []);
      await work();
      await send(); // Stripe's redelivery, while it is still queued
      outage = 0;
      await work();
      await send();

      expect(sent.map((m) => m.to)).toEqual([OTHER]);
      expect(await rows(id)).toEqual([{ kind: "membership-renewed:in_1", body: expect.stringContaining("Dear dan,") }]);
    });
  }

  it("tells staff of a receipt given up on, once their own email works again", async () => {
    const send = await receipt();
    const id = await member(OTHER);
    outage = 500;
    await send();
    await work({ lastAttempt: true });
    expect(toStaff()).toEqual([]);
    outage = 0;
    await work();

    expect(subjects()).toEqual(["A payment email is not confirmed as sent"]);
    expect(await rows(id)).toEqual([{ kind: "membership-renewed:in_1", body: UNCONFIRMED }]);
  });

  it("runs a receipt again that failed between its claim and SES", async () => {
    const send = await receipt();
    const id = await member(OTHER);
    fault.to = OTHER;
    await send();
    expect(await rows(id)).toEqual([]);
    await work();

    expect(sent.map((m) => m.to)).toEqual([OTHER]);
    expect(await rows(id)).toHaveLength(1);
  });

  it("ends a member's earlier set-password link only once the welcome's is on its way", async () => {
    const { sendMembershipWelcome } = await import("../../src/services/stripe-settlement-emails.js");
    const { issueSetPasswordToken } = await import("../../src/services/password-reset.js");
    const id = await member(OTHER);
    await issueSetPasswordToken(id);
    const links = async () => (await db.select({ id: schema.passwordResetTokens.id }).from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, id))).map((t) => t.id);
    const earlier = await links();

    fault.to = OTHER;
    await sendMembershipWelcome(id);
    expect(await links()).toEqual(earlier);

    await work();
    expect(sent.map((m) => m.to)).toEqual([OTHER]);
    expect(await links()).toHaveLength(1);
    expect(await links()).not.toEqual(earlier);
  });

  it("keeps the link a welcome carried when its record cannot be written after SES takes it", async () => {
    const { sendMembershipWelcome } = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(OTHER);
    await db.execute(sql`create function refuse_update() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`);
    await db.execute(sql`create trigger refuse_update before update on member_communications for each row execute function refuse_update()`);
    try {
      await sendMembershipWelcome(id);
    } finally {
      await db.execute(sql`drop trigger refuse_update on member_communications`);
      await db.execute(sql`drop function refuse_update`);
    }

    expect(sent.map((m) => m.to)).toEqual([OTHER]);
    expect(await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, id))).toHaveLength(1);
    expect(queue.payments).toEqual([]);
  });

  /** A paid booking whose confirmation SES did not answer for. */
  async function unansweredConfirmation() {
    const { sendBookingConfirmation } = await import("../../src/services/payment-emails.js");
    const ev = await event();
    const id = await member(OTHER);
    const [c] = await db.insert(schema.contributions).values({ memberId: id, type: "event_ticket", amountPennies: 2000, status: "succeeded", metadata: { eventId: ev.id } }).returning({ id: schema.contributions.id });
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: id, contributionId: c!.id });
    outage = 500;
    await sendBookingConfirmation(c!.id);
    outage = 0;
    return { ev, id };
  }

  it("runs a booking confirmation SES did not answer for again", async () => {
    const { id } = await unansweredConfirmation();
    await work();
    expect(sent.map((m) => m.to)).toEqual([OTHER]);
    expect(await rows(id)).toHaveLength(1);
  });

  it("sends no confirmation of a booking cancelled before the retry", async () => {
    const { ev, id } = await unansweredConfirmation();
    await db.update(schema.eventTickets).set({ cancelledAt: new Date() }).where(eq(schema.eventTickets.eventId, ev.id));
    await work();
    await dailyRead();
    expect(sent).toEqual([]);
    expect(queue.payments).toEqual([]);
    expect(await rows(id)).toHaveLength(1);
  });

  it("stops asking to confirm a renewal once it is paid", async () => {
    const { sendRenewalConfirmationAsk } = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(OTHER);
    await db.update(schema.memberships).set({ paymentActionRequiredAt: new Date(), paymentActionInvoiceId: "in_9", paymentActionUrl: "https://stripe.example/in_9" }).where(eq(schema.memberships.memberId, id));
    outage = 500;
    await sendRenewalConfirmationAsk(id, "in_9", "https://stripe.example/in_9");
    expect(JSON.stringify(queue.payments)).not.toContain("stripe.example");
    await db.update(schema.memberships).set({ paymentActionRequiredAt: null, paymentActionInvoiceId: null, paymentActionUrl: null }).where(eq(schema.memberships.memberId, id));
    outage = 0;
    await work();
    await dailyRead();

    expect(sent).toEqual([]);
    expect(queue.payments).toEqual([]);
    expect(await rows(id)).toHaveLength(1);
  });

  it("tells staff of claimed emails a run died holding, once they are old enough", async () => {
    const { tellStaffOfUnconfirmed } = await import("../../src/services/renewal-reminders.js");
    const row = async (email: string, hours: number) =>
      db.insert(schema.memberCommunications).values({ memberId: await member(email), channel: "email", kind: "event-attend-reminder", externalRef: "event-attend-reminder:r1", subject: "You’re booked", body: UNCONFIRMED, sentBy: "system", sentAt: new Date(Date.now() - hours * 3_600_000) });
    await row(OTHER, 4);
    await row("eve@example.org", 1);

    await tellStaffOfUnconfirmed();

    expect(subjects()).toEqual(["An email is not confirmed as sent"]);
    expect(toStaff()[0]!.text).toContain("to dan Test");
  });

  it("sends one reminder when two runs overlap", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    const id = await member(OTHER);
    const now = new Date();

    await Promise.all([runRenewalReminders(now), runRenewalReminders(now)]);

    expect(asked).toEqual([OTHER]);
    expect(await rows(id)).toHaveLength(1);
  });

  it("tells staff once of every booking whose cancellation email the list refused", async () => {
    const events = await import("../../src/services/events.js");
    const ev = await event();
    const booked: string[] = [];
    for (const email of [...LISTED, OTHER]) booked.push(await member(email));
    await db.insert(schema.eventTickets).values(booked.map((memberId) => ({ eventId: ev.id, memberId })));

    await events.cancelEvent({ id: officeId, role: "superadmin" }, ev.id, {});

    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.subject).toBe("Event cancellation emails couldn’t be sent");
    expect(toStaff()[0]!.text).toContain("bella Test: “");
    expect(toStaff()[0]!.text).toContain("cara Test: “");
    expect(toStaff()[0]!.text).not.toContain("dan Test");
  });

  it("tells staff when one cancelled booking's email is refused, a guest's included", async () => {
    const events = await import("../../src/services/events.js");
    const ev = await event();
    const [ticket] = await db.insert(schema.eventTickets).values({ eventId: ev.id, attendeeName: "Bella Byrne", attendeeEmail: LISTED[0]! }).returning({ id: schema.eventTickets.id });

    await events.cancelTicket({ id: officeId, role: "superadmin" }, ticket!.id, {});

    expect(toStaff().map((m) => m.subject)).toEqual(["A booking email couldn’t be sent"]);
    expect(toStaff()[0]!.text).toContain("couldn’t be emailed to Bella Byrne: their address is on the do-not-email list.");
  });

  async function booked(emails: string[]) {
    const ev = await event();
    const ids: string[] = [];
    for (const email of emails) ids.push(await member(email));
    await db.insert(schema.eventTickets).values(ids.map((memberId) => ({ eventId: ev.id, memberId })));
    return { ev, ids };
  }
  const cancellation = async () => (await db.select({ detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.action, "event.cancelled")))[0]?.detail;

  it("tries each cancellation once, and tells staff of those not confirmed when their own email works", async () => {
    const events = await import("../../src/services/events.js");
    const ev = await event();
    const ids = [await member(OTHER)];
    await db.insert(schema.eventTickets).values([{ eventId: ev.id, memberId: ids[0]! }, { eventId: ev.id, attendeeName: "Gale Guest", attendeeEmail: "gale@example.org" }]);
    outage = 500;
    await events.cancelEvent({ id: officeId, role: "superadmin" }, ev.id, {});
    expect(await cancellation()).toMatchObject({ emailsNotSent: 2, emailsNotSentTo: ids });
    // The Activity log names them, never by id.
    const { auditPage } = await import("../../src/services/audit.js");
    const { auditDetailLine } = await import("../../src/lib/audit-detail.js");
    const entry = (await auditPage({ id: officeId, role: "superadmin" })).entries.find((e) => e.action === "event.cancelled")!;
    expect(auditDetailLine(entry.detail, entry.actorLabel, entry)).toContain("emails not sent to: dan Test");
    expect(queue.notices).toHaveLength(1);
    expect(JSON.stringify(queue.notices)).not.toContain("@");
    outage = 0;
    await work();

    expect(sent.filter((m) => m.to !== STAFF)).toEqual([]);
    expect(subjects()).toEqual(["Event cancellation emails are not confirmed as sent"]);
  });

  it("names an email by its System emails name when its subject is never known", async () => {
    const events = await import("../../src/services/events.js");
    const { sendDonationReceipt } = await import("../../src/services/payment-emails.js");
    const { ev } = await booked([OTHER]);
    fault.to = OTHER;
    await events.cancelEvent({ id: officeId, role: "superadmin" }, ev.id, {});
    fault.subject = true;
    const id = await member("eve@example.org");
    const [gift] = await db.insert(schema.contributions).values({ memberId: id, type: "donation", status: "succeeded", amountPennies: 500, source: "stripe" }).returning({ id: schema.contributions.id });
    await sendDonationReceipt(gift!.id);
    await work({ lastAttempt: true });

    const text = toStaff().map((m) => m.text).join("\n");
    expect(text).toContain("“Event cancelled: Workshop” to dan Test");
    expect(text).toContain("“Donation receipt” couldn’t be emailed to eve Test");
    expect(text).not.toContain(`receipt:${gift!.id}`);
  });

  it("goes on telling an event's bookers, and records it, when one of them fails", async () => {
    const events = await import("../../src/services/events.js");
    const { ev } = await booked([OTHER, "eve@example.org"]);
    fault.to = OTHER;

    await events.cancelEvent({ id: officeId, role: "superadmin" }, ev.id, {});

    expect(sent.map((m) => m.to)).toContain("eve@example.org");
    expect(await cancellation()).toMatchObject({ booked: 2, notified: 1, emailsNotSent: 1 });
    expect(subjects()).toEqual(["An event cancellation email is not confirmed as sent"]);
  });

  it("tells staff of a refused registration renewal receipt", async () => {
    const { sendSubmissionReceipt } = await import("../../src/services/accreditation-submit.js");
    const id = await member(LISTED[0]!);

    await sendSubmissionReceipt(id, 2027, "june");

    expect(toStaff().map((m) => m.subject)).toEqual(["A registration email couldn’t be sent"]);
  });

  it("tells staff of a refused email that a held booking expired", async () => {
    const { sendHoldExpiredEmail } = await import("../../src/services/event-seat-hold.js");
    const ev = await event();
    const id = await member(LISTED[0]!);
    await db.update(schema.members).set({ marketingOptIn: true }).where(eq(schema.members.id, id));

    expect(await sendHoldExpiredEmail(id, ev.id, "6f9619ff-8b86-4d01-b42d-00cf4fc964ff")).toBe(false);

    expect(asked).toEqual([]);
    expect(toStaff().map((m) => m.subject)).toEqual(["A booking email couldn’t be sent"]);
  });

  async function waiting(emails: string[], extra: Record<string, unknown> = {}) {
    const ev = await event({ capacity: 10, ...extra });
    await db.insert(schema.eventTicketTypes).values({ eventId: ev.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 });
    for (const email of emails) await db.insert(schema.eventWaitingList).values({ eventId: ev.id, memberId: await member(email) });
    return ev;
  }

  it("does not call a waiting-list place emailed when it was refused or not confirmed", async () => {
    const { offerReturnedPlaces, listWaitingList } = await import("../../src/services/event-waiting-list.js");
    const ev = await waiting([LISTED[0]!, OTHER]);
    answered = 0;
    outage = 500;
    await offerReturnedPlaces(ev.id, 3);
    outage = 0;
    await offerReturnedPlaces(ev.id, 3);
    await work();

    expect((await listWaitingList({ id: officeId, role: "superadmin" }, ev.id)).map((w) => w.emailedAt)).toEqual([null, null]);
    expect(asked).toEqual([OTHER]);
    expect(subjects()).toEqual(["A waiting list email couldn’t be sent", "A waiting list email is not confirmed as sent"]);
  });

  it("offers a freed place even when the cancellation email throws", async () => {
    const events = await import("../../src/services/events.js");
    const ev = await waiting([OTHER]);
    const holder = await member("eve@example.org");
    const [ticket] = await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: holder }).returning({ id: schema.eventTickets.id });
    fault.to = "eve@example.org";

    await events.cancelTicket({ id: officeId, role: "superadmin" }, ticket!.id, {});

    expect(sent.map((m) => m.to)).toContain(OTHER);
    expect(subjects()).toEqual(["A booking email is not confirmed as sent"]);
  });

  it("never sends again an event message SES did not answer for, and names the refused", async () => {
    const { deliverEventEmail, eventNotices } = await import("../../src/services/event-reminders.js");
    const ids: string[] = [];
    for (const email of [...LISTED, OTHER]) ids.push(await member(email));
    const recipients = [...LISTED, OTHER].map((email, i) => ({ id: ids[i]!, email }));
    const notices = eventNotices("News", "news:1");
    const send = () => deliverEventEmail({ recipients, subject: "News", render: () => ({ html: "<p>x</p>", text: "x" }), kind: "event-message", sentBy: "system", onceKey: "news:1", onMissed: notices.onMissed });
    outage = 500;
    await send();
    await notices.tell();
    outage = 0;
    await send();
    await work();

    expect(asked).toEqual([OTHER]);
    expect(await rows(ids[2]!)).toEqual([{ kind: "event-message", body: UNCONFIRMED }]);
    expect(toStaff().map((m) => m.subject).sort()).toEqual(["An event email is not confirmed as sent", "Event emails couldn’t be sent"]);
  });

  for (const [status, how] of [[500, "stops answering"], [429, "throttles everything"]] as const) {
    it(`leaves a campaign's rest queued when SES ${how}, and pauses it after the last go`, async () => {
      const { drainCampaign } = await import("../../src/services/campaigns.js");
      // How many one go takes before it stops depends on how fast SES answers: up
      // to 7 (three unanswered, and four others already on the wire). Two goes
      // must leave some over whatever the order.
      const emails = Array.from({ length: 20 }, (_, i) => `c${i}@example.org`);
      const [camp] = await db.insert(schema.emailCampaigns).values({ subject: "News", blocks: [{ type: "text", text: "Hello" }], status: "sending" }).returning({ id: schema.emailCampaigns.id });
      await db.insert(schema.emailRecipients).values(emails.map((email) => ({ campaignId: camp!.id, email })));
      const count = async (s: string) => (await db.select({ status: schema.emailRecipients.status }).from(schema.emailRecipients)).filter((r) => r.status === s).length;
      outage = status;
      const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) };
      await drainCampaign(camp!.id, { clock });
      expect(queue.drains).toEqual([2]);
      // One SES may have accepted reads failed; one it never took stays queued.
      expect(await count("queued")).toBe(status === 429 ? 20 : 20 - (await count("failed")));
      expect(await count("queued")).toBeGreaterThan(0);
      await drainCampaign(camp!.id, { clock, attempt: 4 });

      expect(await count("queued")).toBeGreaterThan(0);
      expect((await db.select({ status: schema.emailCampaigns.status }).from(schema.emailCampaigns))[0]!.status).toBe("paused");
    });
  }

  it("takes an event reminder's rest later, then names those never reached, and emails the speakers anyway", async () => {
    const { runEventReminder } = await import("../../src/services/event-reminders.js");
    const ev = await event({ speakers: [{ name: "Gale Guest", email: "gale@example.org" }] });
    const emails = Array.from({ length: 12 }, (_, i) => `r${i}@example.org`);
    const booked: { id: string; name: string }[] = [];
    for (const [i, email] of emails.entries()) {
      booked.push({ id: await member(email), name: `r${i} Test` });
      await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: booked[i]!.id });
    }
    // The order a go takes them in.
    booked.sort((a, b) => a.id.localeCompare(b.id));
    const sendAt = new Date();
    const [r] = await db.insert(schema.eventReminders).values({ eventId: ev.id, kind: "attend", offsetDays: 0, sendAt }).returning({ id: schema.eventReminders.id });
    const sentAt = async () => (await db.select({ at: schema.eventReminders.sentAt }).from(schema.eventReminders))[0]!.at;
    outage = 429;

    await runEventReminder(r!.id, sendAt.getTime());
    expect(queue.reminders).toMatchObject([{ attempt: 2, sentBefore: 0 }]);
    expect(asked).toContain("gale@example.org");
    expect(await sentAt()).toBeNull();
    // As an earlier go leaves them: the last reached, the one before unconfirmed.
    const [unconfirmed, reached] = booked.slice(-2);
    for (const [who, body] of [[reached!, "Dear member"], [unconfirmed!, UNCONFIRMED]] as const) {
      await db.insert(schema.memberCommunications).values({ memberId: who.id, channel: "email", kind: "event-attend-reminder", externalRef: `event-attend-reminder:${r!.id}`, subject: "You’re booked: Workshop", body, sentBy: "system" });
    }
    await runEventReminder(r!.id, sendAt.getTime(), { attempt: 4 });
    expect(await sentAt()).not.toBeNull();
    outage = 0;
    await work();

    const text = toStaff().map((m) => m.text).join("\n");
    for (const who of booked.slice(0, -1)) expect(text).toContain(who.name);
    expect(text).not.toContain(reached!.name);
  }, 120_000);

  it("still names those never reached when the event has begun by a later go", async () => {
    const { runEventReminder } = await import("../../src/services/event-reminders.js");
    const ev = await event({ startsAt: new Date(Date.now() - 60_000) });
    const got = await member("got@example.org");
    for (const memberId of [got, await member(OTHER)]) await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId });
    const sendAt = new Date();
    const [r] = await db.insert(schema.eventReminders).values({ eventId: ev.id, kind: "attend", offsetDays: 0, sendAt }).returning({ id: schema.eventReminders.id });
    await db.insert(schema.memberCommunications).values({ memberId: got, channel: "email", kind: "event-attend-reminder", externalRef: `event-attend-reminder:${r!.id}`, subject: "You’re booked: Workshop", body: "Dear member", sentBy: "system" });

    await runEventReminder(r!.id, sendAt.getTime(), { attempt: 2, sentBefore: 1 });

    expect(asked).toEqual([]);
    expect(queue.reminders).toEqual([]);
    expect(subjects()).toEqual(["An event reminder is not confirmed as sent"]);
    expect(toStaff()[0]!.text).toContain("to dan Test");
    expect((await db.select({ count: schema.eventReminders.recipientCount }).from(schema.eventReminders))[0]!.count).toBe(1);
  });

  it("tries a speaker's email once, so no later save repeats it, and tells staff", async () => {
    const { sendSpeakerBriefings } = await import("../../src/services/event-speaker-emails.js");
    const ev = await event({ speakers: [{ name: "Gale Guest", email: OTHER }] });
    outage = 500;
    await sendSpeakerBriefings(ev.id);
    outage = 0;
    await sendSpeakerBriefings(ev.id);
    await work();

    expect(asked).toEqual([OTHER]);
    expect(subjects()).toEqual(["An event email is not confirmed as sent"]);
    expect(JSON.stringify(queue.notices)).not.toContain("@");
  });

  it("fails a proposal's decision job while SES does not answer, and says so at its last try", async () => {
    const events = await import("../../src/services/events.js");
    const proposals = await import("../../src/services/event-proposals.js");
    const actor = { id: officeId, role: "superadmin" as const };
    const ev = await events.createEvent(actor, { title: "Conference" });
    const { formId } = await proposals.ensureEventProposalForm(actor, ev.id);
    const decidedAt = new Date("2027-01-02T10:00:00Z");
    const [submission] = await db.insert(schema.formSubmissions).values({ formId }).returning({ id: schema.formSubmissions.id });
    const [p] = await db.insert(schema.eventProposals).values({ eventId: ev.id, submissionId: submission!.id, guestName: "Gale Guest", guestEmail: OTHER, title: "Silence", summary: "Silence, read.", sessionKind: "workshop", decision: "accepted", decidedAt }).returning({ id: schema.eventProposals.id });
    const send = (lastAttempt: boolean) => proposals.sendProposalDecision(p!.id, decidedAt.toISOString(), lastAttempt);
    outage = 500;
    await expect(send(false)).rejects.toThrow("proposal decision");
    await expect(send(true)).rejects.toThrow("proposal decision");
    outage = 0;
    await work();

    expect(subjects()).toEqual(["A proposal email is not confirmed as sent"]);
    await expect(send(false)).resolves.toMatchObject({ sent: true });
  });
});
