import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/** The queue, held here: vitest runs no job runner (services/jobs.ts). */
const queue = vi.hoisted(() => ({ resends: [] as import("../../src/services/jobs.js").EmailResendData[], payments: [] as import("../../src/services/payment-emails.js").PaymentEmailRetry[] }));
vi.mock("../../src/services/jobs.js", async (original) => ({
  ...(await original<typeof import("../../src/services/jobs.js")>()),
  enqueueEmailResend: async (data: import("../../src/services/jobs.js").EmailResendData) => void queue.resends.push(data),
  enqueuePaymentEmailRetry: async (retry: import("../../src/services/payment-emails.js").PaymentEmailRetry) => void queue.payments.push(retry),
  queuedResendClaims: async () => new Set(queue.resends.flatMap((d) => ("resend" in d && d.resend.claimId ? [d.resend.claimId] : []))),
}));
/** The next send to this address throws before SES is asked. */
const fault = vi.hoisted(() => ({ to: null as string | null }));
vi.mock("../../src/services/system-emails.js", async (original) => {
  const real = await original<typeof import("../../src/services/system-emails.js")>();
  return {
    ...real,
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
 * A one-off email that did not go, or may not have, is sent again from a queue
 * and arrives; mail to many is never repeated; and one the do-not-email list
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
    queue.resends.length = 0;
    queue.payments.length = 0;
    fault.to = null;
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
    const { runEmailResend } = await import("../../src/services/email-resend.js");
    const { tellStaffMissed } = await import("../../src/services/refused-email-notice.js");
    for (const retry of queue.payments.splice(0)) await runPaymentEmailRetry(retry, { lastAttempt }).catch(() => queue.payments.push(retry));
    for (const data of queue.resends.splice(0)) {
      if ("resend" in data) {
        await runEmailResend(data.resend, { lastAttempt }).catch(() => {
          if (!lastAttempt) queue.resends.push(data);
        });
      } else if (!(await tellStaffMissed(data.notice.why, data.notice.headline, data.notice.missed, { retry: false }))) queue.resends.push(data);
    }
  }
  const subjects = () => toStaff().map((m) => m.subject).sort();
  const toStaff = () => sent.filter((m) => m.to === STAFF);
  const rows = (memberId: string) => db.select({ kind: schema.memberCommunications.kind, body: schema.memberCommunications.body }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));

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

  it("tells staff of claimed emails a run died holding, once they are old enough and not queued", async () => {
    const { tellStaffOfUnconfirmed } = await import("../../src/services/renewal-reminders.js");
    const row = async (email: string, minutes: number) => {
      const [r] = await db.insert(schema.memberCommunications).values({ memberId: await member(email), channel: "email", kind: "event-attend-reminder", externalRef: "event-attend-reminder:r1", subject: "You’re booked", body: UNCONFIRMED, sentBy: "system", sentAt: new Date(Date.now() - minutes * 60_000) }).returning({ id: schema.memberCommunications.id });
      return r!.id;
    };
    await row(OTHER, 20);
    await row("eve@example.org", 5);
    queue.resends.push({ resend: { claimId: await row("fay@example.org", 20) } as never });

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

  it("sends a cancellation SES did not answer for once it recovers, and tells staff once of them all", async () => {
    const events = await import("../../src/services/events.js");
    const { ev, ids } = await booked([OTHER, "eve@example.org"]);
    outage = 500;
    await events.cancelEvent({ id: officeId, role: "superadmin" }, ev.id, {});
    expect(await cancellation()).toMatchObject({ emailsNotSent: 2, emailsNotSentTo: expect.arrayContaining(ids) });
    outage = 0;
    await work();
    await work();

    expect(sent.filter((m) => m.to !== STAFF).map((m) => m.to).sort()).toEqual([OTHER, "eve@example.org"]);
    expect(subjects()).toEqual(["Event cancellation emails are not confirmed as sent"]);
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

  it("says a waiting-list place was emailed only once it is, and names the refused once", async () => {
    const { offerReturnedPlaces, listWaitingList } = await import("../../src/services/event-waiting-list.js");
    const ev = await event({ capacity: 10 });
    await db.insert(schema.eventTicketTypes).values({ eventId: ev.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 });
    const ids: string[] = [];
    for (const email of [...LISTED, OTHER]) ids.push(await member(email));
    await db.insert(schema.eventWaitingList).values(ids.map((memberId) => ({ eventId: ev.id, memberId })));
    const emailed = async () => (await listWaitingList({ id: officeId, role: "superadmin" }, ev.id)).find((w) => w.email === OTHER)!.emailedAt;
    outage = 500;
    await offerReturnedPlaces(ev.id, 3);
    await offerReturnedPlaces(ev.id, 3);
    expect(await emailed()).toBeNull();
    outage = 0;
    await work();

    expect(sent.filter((m) => m.to === OTHER)).toHaveLength(1);
    expect(await emailed()).not.toBeNull();
    expect(subjects()).toEqual(["Waiting list emails couldn’t be sent"]);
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

  it("stops an event reminder after three unanswered, and the next try takes the rest only", async () => {
    const { deliverEventEmail } = await import("../../src/services/event-reminders.js");
    const emails = Array.from({ length: 12 }, (_, i) => `r${i}@example.org`);
    const recipients: { id: string; email: string }[] = [];
    for (const email of emails) recipients.push({ id: await member(email), email });
    const send = () => deliverEventEmail({ recipients, subject: "Reminder", render: () => ({ html: "<p>x</p>", text: "x" }), kind: "event-reminder", sentBy: "system", onceKey: "event-reminder:r1", stopWhenUnanswered: true });
    outage = 500;
    answered = 1;
    await expect(send()).rejects.toThrow("SES not answering");
    const first = [...asked];
    expect(first.length).toBeLessThan(emails.length);
    outage = 0;
    await send();

    expect(asked.slice(first.length).sort()).toEqual(emails.filter((e) => !first.includes(e)).sort());
  });

  it("leaves a campaign's rest queued when SES stops answering, and finishes it on the next try", async () => {
    const { drainCampaign } = await import("../../src/services/campaigns.js");
    const emails = Array.from({ length: 12 }, (_, i) => `c${i}@example.org`);
    const [camp] = await db.insert(schema.emailCampaigns).values({ subject: "News", blocks: [{ type: "text", text: "Hello" }], status: "sending" }).returning({ id: schema.emailCampaigns.id });
    await db.insert(schema.emailRecipients).values(emails.map((email) => ({ campaignId: camp!.id, email })));
    const statuses = async () => (await db.select({ status: schema.emailRecipients.status }).from(schema.emailRecipients)).map((r) => r.status);
    outage = 500;
    answered = 1;
    await expect(drainCampaign(camp!.id)).rejects.toThrow("still queued");
    expect(await statuses()).toContain("queued");
    outage = 0;
    await drainCampaign(camp!.id);

    expect([...asked].sort()).toEqual([...emails].sort());
    expect(await statuses()).not.toContain("queued");
  });

  it("sends a speaker's email SES did not answer for once it recovers, and no later save repeats it", async () => {
    const { sendSpeakerBriefings } = await import("../../src/services/event-speaker-emails.js");
    const ev = await event({ speakers: [{ name: "Gale Guest", email: OTHER }, { name: "Bella Byrne", email: LISTED[0]! }] });
    outage = 500;
    await sendSpeakerBriefings(ev.id);
    outage = 0;
    await sendSpeakerBriefings(ev.id);
    await work();

    expect(sent.filter((m) => m.to === OTHER)).toHaveLength(1);
    expect(subjects()).toEqual(["An event email couldn’t be sent"]);
    expect(toStaff()[0]!.text).toContain("couldn’t be emailed to Bella Byrne:");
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
