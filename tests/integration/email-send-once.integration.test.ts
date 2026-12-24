import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * An automatic email SES may have accepted is never sent again, and one the
 * do-not-email list refuses is told to staff once. Nothing reaches SES: the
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
  /** Members' messages SES was asked to send, answered or not. */
  let asked: string[] = [];
  /** The status SES answers a member's message with, while not 0. */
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
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      if (url.endsWith("/account")) return new Response(JSON.stringify({ SendQuota: { MaxSendRate: 1000 } }), { status: 200 });
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      const body = JSON.parse(raw) as { Destination: { ToAddresses: string[] }; Content: { Simple: { Subject: { Data: string }; Body: { Text: { Data: string } } } } };
      const to = body.Destination.ToAddresses[0]!;
      if (to !== STAFF) {
        asked.push(to);
        if (outage) return new Response("{}", { status: outage });
      }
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

  it("never sends again a renewal receipt SES did not answer for, and tells staff", async () => {
    const { sendMembershipRenewalReceipt } = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(OTHER);
    const send = () => sendMembershipRenewalReceipt(`sub_${OTHER}`, "in_1", null, 5000);
    outage = 500;
    await send();
    outage = 0;
    await send();

    expect(asked).toEqual([OTHER]);
    expect(await rows(id)).toEqual([{ kind: "membership-renewed:in_1", body: UNCONFIRMED }]);
    expect(toStaff().map((m) => m.subject)).toEqual(["A payment email is not confirmed as sent"]);
  });

  it("sends a renewal receipt on the next settlement where the first certainly did not leave", async () => {
    const { sendMembershipRenewalReceipt } = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(OTHER);
    const send = () => sendMembershipRenewalReceipt(`sub_${OTHER}`, "in_1", null, 5000);
    outage = 429;
    await send();
    expect(await rows(id)).toEqual([]);
    outage = 0;
    await send();

    expect(sent.map((m) => m.to)).toEqual([OTHER]);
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

  it("tells staff once of refused waiting-list emails, and keeps one SES did not answer for as told", async () => {
    const { offerReturnedPlaces } = await import("../../src/services/event-waiting-list.js");
    const ev = await event({ capacity: 10 });
    await db.insert(schema.eventTicketTypes).values({ eventId: ev.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 });
    const ids: string[] = [];
    for (const email of [...LISTED, OTHER]) ids.push(await member(email));
    await db.insert(schema.eventWaitingList).values(ids.map((memberId) => ({ eventId: ev.id, memberId })));
    outage = 500;

    await offerReturnedPlaces(ev.id, 3);
    outage = 0;
    await offerReturnedPlaces(ev.id, 3);

    expect(asked).toEqual([OTHER]);
    expect(await rows(ids[2]!)).toEqual([{ kind: "waiting-list-place", body: UNCONFIRMED }]);
    expect(toStaff().map((m) => m.subject).sort()).toEqual(["A waiting list email is not confirmed as sent", "Waiting list emails couldn’t be sent"]);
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
    outage = 0;
    await send();
    await notices.tell();

    expect(asked).toEqual([OTHER]);
    expect(await rows(ids[2]!)).toEqual([{ kind: "event-message", body: UNCONFIRMED }]);
    expect(toStaff().map((m) => m.subject).sort()).toEqual(["An event email is not confirmed as sent", "Event emails couldn’t be sent"]);
  });

  it("keeps a speaker's email as sent when SES did not answer, so no later save repeats it", async () => {
    const { sendSpeakerBriefings } = await import("../../src/services/event-speaker-emails.js");
    const ev = await event({ speakers: [{ name: "Gale Guest", email: OTHER }, { name: "Bella Byrne", email: LISTED[0]! }] });
    outage = 500;
    await sendSpeakerBriefings(ev.id);
    outage = 0;
    await sendSpeakerBriefings(ev.id);

    expect(asked).toEqual([OTHER]);
    expect(toStaff().map((m) => m.subject).sort()).toEqual(["An event email couldn’t be sent", "An event email is not confirmed as sent"]);
    expect(toStaff().find((m) => m.subject.includes("couldn’t"))!.text).toContain("couldn’t be emailed to Bella Byrne:");
  });

  it("finishes a proposal's decision job when SES did not answer, and tells staff of a refused one", async () => {
    const events = await import("../../src/services/events.js");
    const proposals = await import("../../src/services/event-proposals.js");
    const actor = { id: officeId, role: "superadmin" as const };
    const ev = await events.createEvent(actor, { title: "Conference" });
    const { formId } = await proposals.ensureEventProposalForm(actor, ev.id);
    const decidedAt = new Date("2027-01-02T10:00:00Z");
    const proposal = async (email: string) => {
      const [submission] = await db.insert(schema.formSubmissions).values({ formId }).returning({ id: schema.formSubmissions.id });
      const [p] = await db.insert(schema.eventProposals).values({ eventId: ev.id, submissionId: submission!.id, guestName: "Gale Guest", guestEmail: email, title: "Silence", summary: "Silence, read.", sessionKind: "workshop", decision: "accepted", decidedAt }).returning({ id: schema.eventProposals.id });
      return p!.id;
    };
    outage = 500;
    await expect(proposals.sendProposalDecision(await proposal(OTHER), decidedAt.toISOString())).resolves.toMatchObject({ sent: false });
    outage = 0;
    await proposals.sendProposalDecision(await proposal(LISTED[0]!), decidedAt.toISOString());

    expect(toStaff().map((m) => m.subject)).toEqual(["A proposal email couldn’t be sent"]);
  });
});
