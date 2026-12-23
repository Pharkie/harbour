import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * An address on the do-not-email list is sent nothing, whatever the route.
 * Nothing reaches SES: the keys are strings and `globalThis.fetch` records.
 */

// 🛑 SET BEFORE THE SERVICES ARE IMPORTED: services/ses.ts reads the AWS keys
// and the kill switch once, at module load.
const ALLOWED = "allowed.anyway@example.org";
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_ONLY_TO: "",
  EMAIL_REDIRECT_TO: "",
  EMAIL_DESPITE_SUPPRESSION: createHash("sha256").update(ALLOWED).digest("hex"),
  UNSUBSCRIBE_SECRET: "test-unsubscribe-secret",
} as const;

describe.skipIf(!hasDb)("the do-not-email list (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let email: typeof import("../../src/services/email.js");
  let reset: typeof import("../../src/services/password-reset.js");

  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: string[][] = [];
  let bodies: string[] = [];

  const admin = { id: "00000000-0000-0000-0000-00000000f601", role: "superadmin" as const, roles: ["superadmin" as const] };
  const BOUNCING = "bella.byrne@example.org";
  const bouncingId = "00000000-0000-0000-0000-00000000f602";
  const allowedId = "00000000-0000-0000-0000-00000000f603";

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    email = await import("../../src/services/email.js");
    reset = await import("../../src/services/password-reset.js");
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
    bodies = [];
    process.env.EMAIL_DESPITE_SUPPRESSION = ENV.EMAIL_DESPITE_SUPPRESSION;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      sent.push((JSON.parse(raw) as { Destination: { ToAddresses: string[] } }).Destination.ToAddresses);
      bodies.push(raw);
      return new Response(JSON.stringify({ MessageId: "m-1" }), { status: 200 });
    }) as typeof fetch;
    await db.insert(schema.members).values([
      { id: bouncingId, email: BOUNCING, fullName: "Bella Byrne", firstName: "Bella", lastName: "Byrne" },
      { id: allowedId, email: ALLOWED, fullName: "Ada Allen", firstName: "Ada", lastName: "Allen" },
    ]);
    await db.insert(schema.emailSuppressions).values([
      { email: BOUNCING, reason: "bounce" },
      { email: ALLOWED, reason: "bounce" },
    ]);
  });

  it("refuses sendEmail, however the address is typed", async () => {
    const res = await email.sendEmail({ to: " Bella.Byrne@Example.org ", subject: "Hello", text: "Hello" });
    expect(res).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("drops only the listed address from a message to several", async () => {
    await email.sendEmail({ to: [BOUNCING, "other@example.org"], subject: "Hello", text: "Hello" });
    expect(sent).toEqual([["other@example.org"]]);
  });

  it("sends no password reset, and answers the request as it does any other", async () => {
    await expect(reset.requestPasswordReset(BOUNCING, { baseUrl: "https://harbour.test" })).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("tells staff why their sign-in link did not go", async () => {
    const out = await reset.issueAdminResetLink(admin, bouncingId, { baseUrl: "https://harbour.test", route: "send" });
    expect(out).toMatchObject({ emailed: false, suppressed: "bounce" });
    expect(sent).toEqual([]);
  });

  it("still writes to an address the deployment names", async () => {
    await reset.requestPasswordReset(ALLOWED, { baseUrl: "https://harbour.test" });
    // requestPasswordReset needs no password on file: the link is offered to any member.
    expect(sent).toEqual([[ALLOWED]]);
  });

  // ── the setting ───────────────────────────────────────────────────────────

  it("reads several hashes and ignores a malformed entry", async () => {
    const hash = (a: string) => createHash("sha256").update(a).digest("hex");
    process.env.EMAIL_DESPITE_SUPPRESSION = `not-a-hash, ${hash(BOUNCING).toUpperCase()},${hash(ALLOWED)}`;
    await email.sendEmail({ to: [BOUNCING, ALLOWED], subject: "Hello", text: "Hello" });
    expect(sent).toEqual([[BOUNCING, ALLOWED]]);
    sent = [];
    process.env.EMAIL_DESPITE_SUPPRESSION = `not-a-hash,${BOUNCING}`;
    expect(await email.sendEmail({ to: BOUNCING, subject: "Hello", text: "Hello" })).toMatchObject({ ok: false, cause: "rejected" });
    expect(sent).toEqual([]);
  });

  it("sends nothing when the list cannot be read", async () => {
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`alter table email_suppressions rename to email_suppressions_away`);
    try {
      expect(await email.sendEmail({ to: "other@example.org", subject: "Hello", text: "Hello" })).toMatchObject({ ok: false, cause: "transient" });
    } finally {
      await db.execute(sql`alter table email_suppressions_away rename to email_suppressions`);
    }
    expect(sent).toEqual([]);
  });

  // ── an old Mailchimp bounce ───────────────────────────────────────────────

  const OLD = "old.bounce@example.org";
  const oldId = "00000000-0000-0000-0000-00000000f604";
  const aMailchimpBounce = async () => {
    await db.insert(schema.members).values({ id: oldId, email: OLD, fullName: "Olive Old", firstName: "Olive", lastName: "Old" });
    await mailchimpCleans();
  };
  const mailchimpCleans = async () => {
    const { applyMailchimpEvent } = await import("../../src/services/mailchimp-sync.js");
    await applyMailchimpEvent({ type: "cleaned", data: { email: OLD, reason: "hard" } });
  };
  const rowsOfOld = async () => {
    const { eq } = await import("drizzle-orm");
    return db.select({ reason: schema.emailSuppressions.reason, detail: schema.emailSuppressions.detail }).from(schema.emailSuppressions).where(eq(schema.emailSuppressions.email, OLD));
  };
  const serviceSend = () => email.sendEmail({ to: OLD, subject: "Your receipt", text: "Thank you" });

  it("sends service email to an address only Mailchimp gave up on, and bulk email skips it", async () => {
    await aMailchimpBounce();
    expect(await serviceSend()).toMatchObject({ ok: true });
    const { sendSes, SUPPRESSED_DETAIL } = await import("../../src/services/ses.js");
    expect(await sendSes({ to: OLD, subject: "News", text: "News", bulk: true })).toMatchObject({ ok: false, detail: SUPPRESSED_DETAIL });
    expect(sent).toEqual([[OLD]]);
    const { directMessageTarget } = await import("../../src/services/communications.js");
    expect((await directMessageTarget(admin, oldId))?.suppressed).toBeNull();
  });

  it("lets Harbour's own permanent bounce replace the Mailchimp row, and keeps it", async () => {
    await aMailchimpBounce();
    const { applySesEvent } = await import("../../src/services/email-events.js");
    await applySesEvent({ eventType: "Bounce", bounceType: "Permanent", messageId: "a-reset", destination: [OLD], recipients: [OLD] });
    expect(await rowsOfOld()).toEqual([{ reason: "bounce", detail: null }]);
    await mailchimpCleans();
    expect(await rowsOfOld()).toEqual([{ reason: "bounce", detail: null }]);
    expect(await serviceSend()).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("keeps a row added by hand, and a complaint, over a later Mailchimp event", async () => {
    await aMailchimpBounce();
    const { applySesEvent } = await import("../../src/services/email-events.js");
    await applySesEvent({ eventType: "Complaint", messageId: "a-receipt", destination: [OLD], recipients: [OLD] });
    await mailchimpCleans();
    expect(await rowsOfOld()).toEqual([{ reason: "complaint", detail: null }]);
    const { eq } = await import("drizzle-orm");
    await db.update(schema.emailSuppressions).set({ reason: "manual", detail: null }).where(eq(schema.emailSuppressions.email, OLD));
    await applySesEvent({ eventType: "Bounce", bounceType: "Permanent", messageId: "another", destination: [OLD], recipients: [OLD] });
    expect(await rowsOfOld()).toEqual([{ reason: "manual", detail: null }]);
    expect(await serviceSend()).toMatchObject({ ok: false });
  });

  it("lists only an address the message was sent to, and takes a complaint only from a lone recipient", async () => {
    const { applySesEvent } = await import("../../src/services/email-events.js");
    const listed = async () => (await db.select({ email: schema.emailSuppressions.email }).from(schema.emailSuppressions)).map((r) => r.email).sort();
    const at = await listed();
    const two = ["one@example.org", "two@example.org"];
    // Bounces: SES can name where mail was forwarded on to.
    await applySesEvent({ eventType: "Bounce", bounceType: "Permanent", messageId: "fwd", destination: ["one@example.org"], recipients: ["elsewhere@example.net"] });
    // Complaints: SES can name everyone at that provider.
    await applySesEvent({ eventType: "Complaint", messageId: "both", destination: two, recipients: two });
    await applySesEvent({ eventType: "Complaint", messageId: "ham", complaintType: "not-spam", destination: ["one@example.org"], recipients: ["one@example.org"] });
    expect(await listed()).toEqual(at);

    await applySesEvent({ eventType: "Bounce", bounceType: "Permanent", messageId: "one-of-two", destination: two, recipients: ["TWO@example.org"] });
    await applySesEvent({ eventType: "Complaint", messageId: "alone", complaintType: "abuse", destination: ["One@Example.org"], recipients: ["one@example.org"] });
    expect(await listed()).toEqual([...at, ...two].sort());
  });

  // ── the other routes ──────────────────────────────────────────────────────

  it("fails a campaign recipient listed after the send was queued, and sends the rest", async () => {
    const campaigns = await import("../../src/services/campaigns.js");
    const settings = await import("../../src/services/settings.js");
    const { eq } = await import("drizzle-orm");
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ad", lastName: "Min" });
    await settings.updateSettings(admin, { email: { bulkSendCountdownSeconds: 0 } });
    await db.insert(schema.members).values(["kit@folk.test", "lou@folk.test"].map((address) => ({ email: address, firstName: "P", lastName: "Q", marketingOptIn: true })));
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    const { id } = await campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
    await campaigns.sendCampaign(admin, id);
    await db.insert(schema.emailSuppressions).values({ email: "kit@folk.test", reason: "complaint" });

    await campaigns.drainCampaign(id);

    expect(sent).toEqual([["lou@folk.test"]]);
    const rows = await db.select({ email: schema.emailRecipients.email, status: schema.emailRecipients.status }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id));
    expect(rows.find((r) => r.email === "kit@folk.test")?.status).toBe("failed");
    expect(rows.find((r) => r.email === "lou@folk.test")?.status).toBe("sent");

    // A campaign's complaint lists its recipient row's address.
    const { applySesEvent } = await import("../../src/services/email-events.js");
    await applySesEvent({ eventType: "Complaint", messageId: "m-1", destination: ["lou@folk.test"], recipients: ["lou@folk.test"] });
    const [lou] = await db.select({ reason: schema.emailSuppressions.reason }).from(schema.emailSuppressions).where(eq(schema.emailSuppressions.email, "lou@folk.test"));
    expect(lou?.reason).toBe("complaint");
  });

  it("finishes a proposal's receipt and decision jobs without a retry", async () => {
    const events = await import("../../src/services/events.js");
    const proposals = await import("../../src/services/event-proposals.js");
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.org", firstName: "Ad", lastName: "Min" });
    const ev = await events.createEvent(admin, { title: "Conference" });
    const { formId } = await proposals.ensureEventProposalForm(admin, ev.id);
    const [submission] = await db.insert(schema.formSubmissions).values({ formId }).returning({ id: schema.formSubmissions.id });
    const decidedAt = new Date("2027-01-02T10:00:00Z");
    const [p] = await db
      .insert(schema.eventProposals)
      .values({ eventId: ev.id, submissionId: submission!.id, guestName: "Bella Byrne", guestEmail: BOUNCING, title: "Silence", summary: "Silence, read.", sessionKind: "workshop", decision: "accepted", decidedAt })
      .returning({ id: schema.eventProposals.id });

    await expect(proposals.sendProposalReceipt(p!.id)).resolves.toMatchObject({ sent: false });
    await expect(proposals.sendProposalDecision(p!.id, decidedAt.toISOString())).resolves.toMatchObject({ sent: false });
    expect(sent).toEqual([]);
  });

  const enquiry = (route: (context: never) => unknown, params: Record<string, string>) => {
    const body = new FormData();
    for (const [k, v] of Object.entries({ name: "A Visitor", email: "visitor@example.org", message: "Do you have room on Tuesdays?", slug: "conference" })) body.set(k, v);
    return route({
      params,
      request: new Request("http://localhost/api", { method: "POST", body }),
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      clientAddress: "203.0.113.9",
      locals: { member: null },
    } as never) as Promise<Response>;
  };

  it("answers an enquiry to a listed therapist like any other, and sends it to the office", async () => {
    const route = await import("../../src/pages/api/directory/[slug]/enquire.js");
    const { OFFICE_EMAIL } = await import("../../src/lib/contact-topics.js");
    const { eq } = await import("drizzle-orm");
    const [tier] = await db.insert(schema.membershipTiers).values({ name: "UK member", slug: "uk-member", pricePennies: 9000 }).returning({ id: schema.membershipTiers.id });
    await db.update(schema.members).set({ slug: "bella", directoryOptIn: true, postcode: "N5 1AA" }).where(eq(schema.members.id, bouncingId));
    await db.insert(schema.memberships).values({ memberId: bouncingId, tierId: tier!.id, status: "active" });

    const res = await enquiry(route.POST, { slug: "bella" });

    expect(res.headers.get("location")).toContain("enquiry=sent");
    expect(sent).toEqual([[OFFICE_EMAIL.toLowerCase()]]);
    expect(bodies[0]).toContain("Do you have room on Tuesdays?");
    expect(bodies[0]).toContain("Bella Byrne");
    const [row] = await db.select({ outcome: schema.directoryEnquiries.outcome }).from(schema.directoryEnquiries);
    expect(row!.outcome).toBe("send_failed");
  });

  it("sends an event enquiry to the office when an organiser cannot be reached", async () => {
    const route = await import("../../src/pages/api/events/[id]/enquire.js");
    const { OFFICE_EMAIL } = await import("../../src/lib/contact-topics.js");
    const startsAt = new Date(Date.now() + 30 * 86_400_000);
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Conference", slug: "conference", startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), published: true, contactFormEnabled: true })
      .returning({ id: schema.events.id });
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: ev!.id, memberId: bouncingId, position: 0 });

    const res = await enquiry(route.POST, { id: ev!.id });
    expect(res.headers.get("location")).toContain("enquiry=sent");
    expect(sent).toEqual([[OFFICE_EMAIL.toLowerCase()]]);

    // Two organisers, one reached: the office still hears about the other.
    sent = [];
    const [other] = await db.insert(schema.members).values({ email: "orla@example.org", firstName: "Orla", lastName: "Ganiser" }).returning({ id: schema.members.id });
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: ev!.id, memberId: other!.id, position: 1 });
    await enquiry(route.POST, { id: ev!.id });
    expect(sent).toEqual([["orla@example.org"], [OFFICE_EMAIL.toLowerCase()]]);
  });

  it("sends the cut-over welcome past a Mailchimp-only failure, once, and never past our own", async () => {
    const onboarding = await import("../../src/services/onboarding.js");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning();
    const addresses = ["old@example.org", "bounced@example.org", "complained@example.org", "both@example.org"];
    for (const address of addresses) {
      const [m] = await db.insert(schema.members).values({ email: address, firstName: address.split("@")[0]!, lastName: "Test" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    }
    await db.insert(schema.emailSuppressions).values([
      { email: "old@example.org", reason: "bounce", detail: "Mailchimp cleaned (import)" },
      { email: "bounced@example.org", reason: "bounce" },
      { email: "complained@example.org", reason: "complaint" },
      { email: "both@example.org", reason: "bounce", detail: "Mailchimp cleaned (import)" },
      { email: "Both@example.org", reason: "bounce" },
    ]);

    const { wave, misses } = await onboarding.welcomeWave({ only: addresses });
    expect(wave.map((c) => c.email)).toEqual(["old@example.org"]);
    expect(misses).toEqual(addresses.slice(1).map((address) => ({ email: address, reason: "suppressed" })));

    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 1, sent: 1, failed: 0 });
    expect(await onboarding.runWelcomeSend()).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toEqual([["old@example.org"]]);
    // Bulk email still skips it.
    expect(await email.sendEmail({ to: "old@example.org", subject: "News", text: "News", bulk: true })).toMatchObject({ ok: false });
    expect(sent).toHaveLength(1);
  });
});
