import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * EMAIL_ONLY_TO=staff, end to end: a reminder, a staff member's note and a
 * campaign, through the real services, against the real database.
 *
 * 🛑 NOTHING HERE REACHES SES. The AWS keys are strings and `globalThis.fetch`
 * records each request and answers with SES's own success shape, so what is
 * asserted is the exact Destination that WOULD have gone out, and, as much,
 * the messages that never went at all.
 */

// 🛑 SET BEFORE THE SERVICES ARE IMPORTED: services/ses.ts reads the AWS keys
// and the kill switch once, at module load (see email-redirect.integration.test.ts).
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_ONLY_TO: "staff",
  EMAIL_REDIRECT_TO: "",
  UNSUBSCRIBE_SECRET: "staff-only-integration-secret",
} as const;

type SesRequest = { Destination?: { ToAddresses?: string[] }; Content?: { Simple?: { Subject?: { Data?: string } } } };

describe.skipIf(!hasDb)("EMAIL_ONLY_TO=staff (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let communications: typeof import("../../src/services/communications.js");
  /** A mailbox the sender allowlist accepts, on the configured domain. */
  let MEMBERSHIP_FROM = "";
  let campaigns: typeof import("../../src/services/campaigns.js");
  let reminders: typeof import("../../src/services/renewal-reminders.js");
  let members: typeof import("../../src/services/members.js");
  let STAFF_ONLY_STAMP: string;

  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: SesRequest[] = [];

  // Mia runs the office and holds a staff role; Pia is a member and holds none.
  const admin = { id: "00000000-0000-0000-0000-00000000f501", role: "superadmin" as const, roles: ["superadmin" as const] };
  const staffId = "00000000-0000-0000-0000-00000000f502";
  const memberId = "00000000-0000-0000-0000-00000000f503";
  const campaignId = "00000000-0000-0000-0000-00000000f504";
  const STAFF = "mia.okafor@example.org";
  const MEMBER = "pia.rossi@example.org";

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    communications = await import("../../src/services/communications.js");
    MEMBERSHIP_FROM = (await import("../../src/lib/org.js")).mailbox("membership");
    campaigns = await import("../../src/services/campaigns.js");
    reminders = await import("../../src/services/renewal-reminders.js");
    members = await import("../../src/services/members.js");
    ({ STAFF_ONLY_STAMP } = await import("../../src/lib/email-only-to.js"));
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
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      // The bulk send's quota read is a GET with no body, not a message.
      if (url.endsWith("/v2/email/account")) {
        return new Response(JSON.stringify({ SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      sent.push(JSON.parse(raw) as SesRequest);
      return new Response(JSON.stringify({ MessageId: `msg-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;

    await db.insert(schema.members).values([
      { id: admin.id, email: "office@example.org", firstName: "Ben", lastName: "Hale" },
      { id: staffId, email: STAFF, firstName: "Mia", lastName: "Okafor" },
      { id: memberId, email: MEMBER, firstName: "Paula", lastName: "Rossi" },
    ]);
    await db.insert(schema.memberRoles).values([
      { memberId: admin.id, role: "superadmin" },
      { memberId: staffId, role: "events_admin" },
    ]);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.EMAIL_ONLY_TO = ENV.EMAIL_ONLY_TO;
    process.env.EMAIL_REDIRECT_TO = ENV.EMAIL_REDIRECT_TO;
  });

  const reminder = (id: string, email: string) =>
    reminders.deliverReminder({ memberId: id, email, kind: "annual-check:T-14:2026" }, { key: "membership-annual-check", vars: { first_name: "there", tier: "UK member", date: "1 June 2026" }, ctaUrl: "https://example.org/renew" });

  // ── A staff member ─────────────────────────────────────────────────────────

  it("delivers a staff member's own reminder to their own address", async () => {
    expect(await reminder(staffId, STAFF)).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.Destination?.ToAddresses).toEqual([STAFF]);
    // Unmarked: this is not the redirect, and nothing is rewritten.
    expect(sent[0]!.Content?.Simple?.Subject?.Data).not.toContain("[→");
  });

  it("counts a staff member's reminder as had, during the mode and after it is cleared", async () => {
    await reminder(staffId, STAFF);
    const [row] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, staffId));
    expect(row?.redirectedTo).toBe(STAFF_ONLY_STAMP);
    expect(await reminders.alreadySent(staffId, "annual-check:T-14:2026")).toBe(true);
    process.env.EMAIL_ONLY_TO = "";
    expect(await reminders.alreadySent(staffId, "annual-check:T-14:2026"), "theirs went: no second one after cut-over").toBe(true);
  });

  // ── Anybody else ───────────────────────────────────────────────────────────

  it("sends a member's reminder to NOBODY, and logs it against her", async () => {
    expect(await reminder(memberId, MEMBER)).toEqual({ ok: true });
    expect(sent, "not to her, and not diverted to anyone else either").toEqual([]);
    const [row] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));
    expect(row?.redirectedTo).toBe(STAFF_ONLY_STAMP);
  });

  it("🛑 does not count her withheld reminder as had once the mode is cleared, so the real one still goes", async () => {
    await reminder(memberId, MEMBER);
    // During the mode it counts: sending again would reach nobody again.
    expect(await reminders.alreadySent(memberId, "annual-check:T-14:2026")).toBe(true);
    process.env.EMAIL_ONLY_TO = "";
    expect(await reminders.alreadySent(memberId, "annual-check:T-14:2026")).toBe(false);
  });

  it("says on her record that she did not receive it, and says nothing on a staff member's", async () => {
    await reminder(memberId, MEMBER);
    await reminder(staffId, STAFF);
    const hers = (await members.getMemberHistory(admin, memberId)).filter((e) => e.group === "emails");
    const theirs = (await members.getMemberHistory(admin, staffId)).filter((e) => e.group === "emails");
    expect(hers).toHaveLength(1);
    expect(hers[0]!.detail).toContain("not sent: only staff receive email");
    expect(theirs).toHaveLength(1);
    expect(theirs[0]!.detail).not.toContain("not sent");
  });

  it("matches the staff address whatever its case", async () => {
    await reminder(staffId, "Mia.Okafor@Example.org");
    expect(sent).toHaveLength(1);
  });

  it("stops delivering to someone whose record is deleted, role or not", async () => {
    await db.update(schema.members).set({ deletedAt: new Date() }).where(eq(schema.members.id, staffId));
    await reminder(staffId, STAFF);
    expect(sent).toEqual([]);
  });

  // ── A note from the office ─────────────────────────────────────────────────

  it("withholds a staff member's note to a member, and delivers one to a colleague", async () => {
    const toMember = await communications.sendDirectMessage(admin, memberId, { from: MEMBERSHIP_FROM, subject: "Your details", body: "Dear Paula." });
    expect(toMember.delivered).toBe(true);
    expect(sent).toEqual([]);
    const toColleague = await communications.sendDirectMessage(admin, staffId, { from: MEMBERSHIP_FROM, subject: "Your details", body: "Dear Mia." });
    expect(toColleague.delivered).toBe(true);
    expect(sent.map((m) => m.Destination?.ToAddresses)).toEqual([[STAFF]]);
  });

  // ── A campaign ─────────────────────────────────────────────────────────────

  it("sends the BULK path to staff alone: one message out of two recipients", async () => {
    await db.insert(schema.emailCampaigns).values({ id: campaignId, subject: "October newsletter", segment: "All members", status: "sending", recipientCount: 2, sentBy: admin.id });
    await db.insert(schema.emailRecipients).values([
      { campaignId, memberId: staffId, email: STAFF, status: "queued" },
      { campaignId, memberId, email: MEMBER, status: "queued" },
    ]);

    await campaigns.drainCampaign(campaignId);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.Destination?.ToAddresses).toEqual([STAFF]);

    // Both rows are settled, so the drain does not come back for her, and both
    // carry the stamp that says how to read "sent".
    const rows = await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, campaignId));
    expect(rows.map((r) => r.status).sort()).toEqual(["sent", "sent"]);
    expect(rows.every((r) => r.redirectedTo === STAFF_ONLY_STAMP)).toBe(true);
    expect(rows.find((r) => r.email === MEMBER)?.providerMessageId).toBe("");

    const comms = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.campaignId, campaignId));
    expect(comms).toHaveLength(2);
    expect(comms.every((c) => c.redirectedTo === STAFF_ONLY_STAMP)).toBe(true);
  });

  // ── A list of addresses ────────────────────────────────────────────────────

  it("in list mode, sends one message to [listed, unlisted] to the listed address alone, staff role or not", async () => {
    process.env.EMAIL_ONLY_TO = ` ${MEMBER.toUpperCase()} `;
    const { sendSes } = await import("../../src/services/ses.js");
    expect(await sendSes({ to: [MEMBER, STAFF], subject: "Both", text: "x" })).toMatchObject({ ok: true });
    expect(sent.map((m) => m.Destination?.ToAddresses)).toEqual([[MEMBER]]);
    expect(await sendSes({ to: STAFF, subject: "Staff only", text: "x" }), "a staff role is not on the list").toEqual({ ok: true, messageId: "", withheld: true });
    expect(sent).toHaveLength(1);
  });

  it("in list mode, reads the record and the once-only guard by the list, after the mode is cleared", async () => {
    process.env.EMAIL_ONLY_TO = MEMBER;
    await reminder(memberId, MEMBER);
    await reminder(staffId, STAFF);
    expect(sent.map((m) => m.Destination?.ToAddresses)).toEqual([[MEMBER]]);
    const [row] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, staffId));
    expect(row?.redirectedTo).toBe(`only to: ${MEMBER}`);
    process.env.EMAIL_ONLY_TO = "";
    expect(await reminders.alreadySent(memberId, "annual-check:T-14:2026"), "hers went").toBe(true);
    expect(await reminders.alreadySent(staffId, "annual-check:T-14:2026"), "theirs did not, so the real one still goes").toBe(false);
    const theirs = (await members.getMemberHistory(admin, staffId)).filter((e) => e.group === "emails");
    const hers = (await members.getMemberHistory(admin, memberId)).filter((e) => e.group === "emails");
    expect(theirs[0]!.detail).toContain("not sent: only listed testers receive email");
    expect(hers[0]!.detail).not.toContain("not sent");
  });

  // ── One mode at a time ─────────────────────────────────────────────────────

  it("sends nothing at all, to staff included, while EMAIL_REDIRECT_TO is set beside it", async () => {
    process.env.EMAIL_REDIRECT_TO = "alan@example.org";
    const res = await reminder(staffId, STAFF);
    expect(res.ok).toBe(false);
    expect(sent).toEqual([]);
    expect(await db.select().from(schema.memberCommunications)).toEqual([]);
  });
});
