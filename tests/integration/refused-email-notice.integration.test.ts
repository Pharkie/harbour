import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// No live subscription lookup: the lapse sweep asks before it lapses.
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
}));

const hasDb = await testDbAvailable();

/**
 * A scheduled email the do-not-email list refuses is refused every day, so staff
 * are told, once. Nothing reaches SES: the keys are strings and
 * `globalThis.fetch` records. Set before the services are imported, because
 * services/ses.ts reads them once.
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

describe.skipIf(!hasDb)("telling staff what the do-not-email list refused (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: { to: string; subject: string; text: string }[] = [];
  /** The status SES answers a member's message with, while not 0. */
  let outage = 0;
  /** The same for the office's own notice. */
  let officeOutage = 0;
  let tierId: string;

  const DAY = 86_400_000;
  const NOW = new Date("2026-09-07T09:00:00Z");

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
    outage = 0;
    officeOutage = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      if (url.endsWith("/account")) return new Response(JSON.stringify({ SendQuota: { MaxSendRate: 1000 } }), { status: 200 });
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      const body = JSON.parse(raw) as { Destination: { ToAddresses: string[] }; Content: { Simple: { Subject: { Data: string }; Body: { Text: { Data: string } } } } };
      const to = body.Destination.ToAddresses[0]!;
      const status = to === STAFF ? officeOutage : outage;
      if (status) return new Response("{}", { status });
      sent.push({ to, subject: body.Content.Simple.Subject.Data, text: body.Content.Simple.Body.Text.Data });
      return new Response(JSON.stringify({ MessageId: "m-1" }), { status: 200 });
    }) as typeof fetch;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
    const [office] = await db.insert(schema.members).values({ email: STAFF, firstName: "Olive", lastName: "Office" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: office!.id, role: "superadmin" });
    await db.insert(schema.emailSuppressions).values(LISTED.map((email) => ({ email, reason: "bounce" as const })));
  });

  async function member(email: string, endsAt: Date): Promise<string> {
    const [m] = await db.insert(schema.members).values({ email, firstName: email.split("@")[0]!, lastName: "Test" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "manual", currentPeriodEnd: endsAt });
    return m!.id;
  }
  const toStaff = () => sent.filter((m) => m.to === STAFF);
  const toListed = () => sent.filter((m) => LISTED.includes(m.to));

  it("names everyone refused in one notice, and not again for the same renewal", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    const { pruneExpiredLimits } = await import("../../src/services/rate-limit.js");
    const end = new Date(NOW.getTime() + 20 * DAY);
    for (const email of [...LISTED, OTHER]) await member(email, end);

    await runRenewalReminders(NOW);

    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.subject).toBe("Renewal emails couldn’t be sent");
    expect(toStaff()[0]!.text).toContain("bella Test: “");
    expect(toStaff()[0]!.text).toContain("cara Test: “");
    expect(toStaff()[0]!.text).not.toContain("dan Test");

    // Days later, at the next reminder of the same renewal, and after the
    // housekeeping that clears old counters.
    await db.update(schema.rateLimits).set({ windowStart: new Date(Date.now() - 10 * DAY) });
    await pruneExpiredLimits();
    await runRenewalReminders(new Date(end.getTime() - 3 * DAY));
    expect(toStaff()).toHaveLength(1);
    expect(toListed()).toEqual([]);
  });

  it("tries a throttled reminder again, and says nothing", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    await member(OTHER, new Date(NOW.getTime() + 20 * DAY));
    outage = 429;

    expect((await runRenewalReminders(NOW)).membership.failed).toBe(1);
    outage = 0;

    expect((await runRenewalReminders(new Date(NOW.getTime() + DAY))).membership.sent).toBe(1);
    expect(toStaff()).toEqual([]);
  });

  it("never sends again a reminder that may have left, and records it as not confirmed", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    const id = await member(OTHER, new Date(NOW.getTime() + 20 * DAY));
    outage = 500;

    await runRenewalReminders(NOW);
    outage = 0;
    await runRenewalReminders(new Date(NOW.getTime() + DAY));

    expect(sent.filter((m) => m.to === OTHER)).toEqual([]);
    const rows = await db.select({ body: schema.memberCommunications.body }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, id));
    expect(rows).toEqual([{ body: "Not confirmed as sent." }]);
  });

  const outbox = async () => db.select({ body: schema.memberCommunications.body }).from(schema.memberCommunications);
  const several = async (endsAt: Date) => {
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push(await member(`m${i}@example.org`, endsAt));
    return ids;
  };

  it("stops a reminder run after three unanswered sends, names them to staff, and fails its job", async () => {
    const { runRenewalReminderJob } = await import("../../src/services/renewal-reminders.js");
    await several(new Date(NOW.getTime() + 20 * DAY));
    outage = 500;

    await expect(runRenewalReminderJob(NOW)).rejects.toThrow(/stopped early/);

    expect(await outbox()).toHaveLength(3);
    expect(toStaff().map((m) => m.subject)).toEqual(["Renewal emails are not confirmed as sent"]);
    expect(toStaff()[0]!.text.match(/ Test: “/g)).toHaveLength(3);

    // The next day: the two not tried go, and nobody is sent a second.
    outage = 0;
    await expect(runRenewalReminderJob(new Date(NOW.getTime() + DAY))).resolves.toContain("membership 2/2");
    expect(toStaff()).toHaveLength(1);
  });

  it("stops the lapse notices the same way, and the next night sends the rest", async () => {
    const { runLapseJob } = await import("../../src/services/lapse-memberships.js");
    await several(new Date(NOW.getTime() - 45 * DAY));
    outage = 500;
    const opts = { now: NOW, graceDaysOverride: 30, force: true };

    await expect(runLapseJob(opts)).rejects.toThrow(/notices 0\/5, 3 failed, stopped early/);
    expect(await outbox()).toHaveLength(3);

    outage = 0;
    // The morning's reminders job names those not confirmed.
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    await runRenewalReminders(NOW);
    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.text.match(/ Test: “/g)).toHaveLength(3);
    await expect(runLapseJob({ ...opts, now: new Date(NOW.getTime() + DAY) })).resolves.toContain("notices 2/2");
  });

  it("shows an unconfirmed email as such on the person's timeline", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    const { getMemberHistory } = await import("../../src/services/members-history.js");
    const id = await member(OTHER, new Date(NOW.getTime() + 20 * DAY));
    outage = 500;
    await runRenewalReminders(NOW);

    const entries = await getMemberHistory({ id, role: "superadmin" }, id);

    expect(entries.filter((e) => e.group === "emails").map((e) => e.detail)).toEqual([expect.stringMatching(/ · Not confirmed as sent\.$/)]);
  });

  it("tells staff the next day when the notice itself could not be sent", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    await member(LISTED[0]!, new Date(NOW.getTime() + 20 * DAY));
    officeOutage = 429;
    await runRenewalReminders(NOW);
    expect(toStaff()).toEqual([]);

    officeOutage = 0;
    await runRenewalReminders(new Date(NOW.getTime() + DAY));

    expect(toStaff()).toHaveLength(1);
  });

  it("tells staff the next day when the outage took the notice too", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    await member("m1@example.org", new Date(NOW.getTime() + 20 * DAY));
    await member("m2@example.org", new Date(NOW.getTime() + 20 * DAY));
    outage = officeOutage = 500;
    await runRenewalReminders(NOW);
    expect(toStaff()).toEqual([]);

    outage = officeOutage = 0;
    await runRenewalReminders(new Date(NOW.getTime() + DAY));

    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.text).toContain("m1 Test: “");
    expect(toStaff()[0]!.text).toContain("m2 Test: “");
  });

  it("tells staff of a second unconfirmed reminder in the same renewal", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    const end = new Date(NOW.getTime() + 20 * DAY);
    await member(OTHER, end);
    outage = 500;

    await runRenewalReminders(NOW);
    await runRenewalReminders(new Date(end.getTime() - 3 * DAY));

    expect(toStaff()).toHaveLength(2);
  });

  it("sends the next day a reminder whose do-not-email lookup failed", async () => {
    const { runRenewalReminders } = await import("../../src/services/renewal-reminders.js");
    await member(OTHER, new Date(NOW.getTime() + 20 * DAY));
    await db.execute(sql`alter table email_suppressions rename to email_suppressions_away`);
    try {
      expect((await runRenewalReminders(NOW)).membership.failed).toBe(1);
    } finally {
      await db.execute(sql`alter table email_suppressions_away rename to email_suppressions`);
    }

    expect((await runRenewalReminders(new Date(NOW.getTime() + DAY))).membership.sent).toBe(1);
  });

  it("tells staff of each refused payment email once, and never throws at the webhook", async () => {
    const stripe = await import("../../src/services/stripe-settlement-emails.js");
    const id = await member(LISTED[0]!, new Date(NOW.getTime() + 20 * DAY));
    await db.update(schema.memberships).set({ stripeSubscriptionId: "sub_1" }).where(eq(schema.memberships.memberId, id));

    for (let attempt = 0; attempt < 2; attempt++) {
      await stripe.sendCardUpdateReminder(id);
      await stripe.sendRenewalConfirmationAsk(id, "in_1", "https://pay.example/in_1");
      await stripe.sendMembershipRenewalReceipt("sub_1", "in_1", NOW, 5000);
      await stripe.sendMembershipWelcome(id);
    }

    expect(toStaff().map((m) => m.subject).sort()).toEqual(["A membership email couldn’t be sent", "A payment email couldn’t be sent", "A payment email couldn’t be sent", "A payment email couldn’t be sent"]);
    expect(toStaff()[0]!.text).toContain("couldn’t be emailed to bella Test: their address is on the do-not-email list.");
    expect(toListed()).toEqual([]);
  });

  it("tells staff of a refused membership-ended notice, without failing the lapse job", async () => {
    const { runLapseJob } = await import("../../src/services/lapse-memberships.js");
    await member(LISTED[0]!, new Date(NOW.getTime() - 45 * DAY));

    await expect(runLapseJob({ now: NOW, graceDaysOverride: 30, force: true })).resolves.toContain("1 lapsed");
    await runLapseJob({ now: new Date(NOW.getTime() + DAY), graceDaysOverride: 30, force: true });

    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.subject).toBe("A renewal email couldn’t be sent");
    expect(toStaff()[0]!.text).toContain("couldn’t be emailed to bella Test: their address is on the do-not-email list.");
    expect(toListed()).toEqual([]);
  });

  it("tells staff when someone booked cannot be sent the event reminder", async () => {
    const svc = await import("../../src/services/event-reminders.js");
    const [ev] = await db.insert(schema.events).values({ title: "Workshop", slug: "workshop", startsAt: new Date(Date.now() + 30 * DAY), published: true }).returning();
    const booked = await member(LISTED[0]!, new Date(Date.now() + 200 * DAY));
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: booked });
    await svc.setAttendReminder({ id: booked, role: "superadmin" }, ev!.id, true);
    const [row] = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, ev!.id));

    await svc.runEventReminder(row!.id, row!.sendAt.getTime());

    expect(toStaff()).toHaveLength(1);
    expect(toStaff()[0]!.subject).toBe("An event reminder couldn’t be sent");
    expect(toStaff()[0]!.text).toContain("“You’re booked: Workshop” couldn’t be emailed to bella Test");
  });
});
