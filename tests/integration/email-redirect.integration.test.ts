import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * EMAIL_REDIRECT_TO, end to end: a system email and a campaign, through the real
 * services, against the real database.
 *
 * 🛑 NOTHING HERE REACHES SES, AND THE PROOF IS THE POINT OF THE FILE. The AWS
 * credentials below are strings; `globalThis.fetch` is replaced for the length
 * of each test with a function that records the request and answers with SES's
 * own success shape. So what is asserted is the exact JSON that WOULD have gone
 * to `email.eu-west-2.amazonaws.com` — the Destination, the Subject and the
 * Body — which is the only place the redirect can be observed and the one thing
 * a unit test of the pure rewrite cannot show.
 */

const TESTERS = "alan@example.org, erin@example.org";

// 🛑 SET BEFORE THE SERVICES ARE IMPORTED, and that is why they are imported in
// beforeAll rather than at the top of the file: services/ses.ts reads the AWS
// keys ONCE, at module load, so an assignment after the import would leave
// `isSesConfigured()` false and every assertion below would pass vacuously
// against a send that never happened.
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_REDIRECT_TO: TESTERS,
  // Needed because sending is ON here: services/unsubscribe.ts fails CLOSED
  // without it, so the campaign drain throws while building its footer. Exactly
  // what `email:check`'s Gate row warns about, met in the wild.
  UNSUBSCRIBE_SECRET: "redirect-integration-secret",
} as const;

type SesRequest = {
  FromEmailAddress?: string;
  Destination?: { ToAddresses?: string[]; CcAddresses?: string[]; BccAddresses?: string[] };
  Content?: { Simple?: { Subject?: { Data?: string }; Body?: { Text?: { Data?: string }; Html?: { Data?: string } } } };
};

describe.skipIf(!hasDb)("EMAIL_REDIRECT_TO (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let communications: typeof import("../../src/services/communications.js");
  /** A mailbox the sender allowlist accepts, on the configured domain. */
  let MEMBERSHIP_FROM = "";
  let campaigns: typeof import("../../src/services/campaigns.js");

  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: SesRequest[] = [];

  const admin = { id: "00000000-0000-0000-0000-00000000ed01", role: "superadmin" as const };
  const memberId = "00000000-0000-0000-0000-00000000ed02";
  const campaignId = "00000000-0000-0000-0000-00000000ed03";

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
    // Anything that is not the SES endpoint is a bug in this stub, not a call to
    // be quietly allowed through — an integration test that hits the network is
    // exactly what the rule forbids.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      // 🛑 THE QUOTA READ IS NOT A MESSAGE. A bulk send asks the account for its
      // MaxSendRate once, before its loop (services/email.ts,
      // `sendPaceMs()`) — a GET, with no body. Answering it out of the message
      // branch would `JSON.parse("undefined")` and throw, and recording it in
      // `sent` would make every "exactly one message" assertion below count a
      // send that never happened. 14/sec is what AWS granted the account, so
      // the drain paces at 143ms a message, as it will in production.
      if (url.endsWith("/v2/email/account")) {
        return new Response(JSON.stringify({ SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      sent.push(JSON.parse(raw) as SesRequest);
      return new Response(JSON.stringify({ MessageId: `msg-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;

    await db.insert(schema.members).values([
      { id: admin.id, email: "office@example.org", firstName: "Of", lastName: "Fice" },
      { id: memberId, email: "paula@members.example.org", firstName: "Paula", lastName: "Rossi" },
    ]);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // ── A system email ─────────────────────────────────────────────────────────

  it("sends a member's transactional mail to the testers, not to the member", async () => {
    const res = await communications.sendDirectMessage(admin, memberId, {
      from: MEMBERSHIP_FROM,
      subject: "Please check your details are up to date",
      body: "Dear Paula, please check your details.",
    });
    expect(res.delivered, "SES was stubbed to accept, so the send must report success").toBe(true);

    expect(sent).toHaveLength(1);
    const msg = sent[0]!;
    // ONE message, to both testers — not one message per tester, and nothing at
    // all to the member.
    expect(msg.Destination?.ToAddresses).toEqual(["alan@example.org", "erin@example.org"]);
    expect(msg.Destination?.ToAddresses).not.toContain("paula@members.example.org");
    // Nowhere else in the envelope either — a Cc or Bcc would deliver just as
    // surely as a To, and neither may survive the rewrite.
    expect(msg.Destination?.CcAddresses).toBeUndefined();
    expect(msg.Destination?.BccAddresses).toBeUndefined();

    // Her address appears in the SUBJECT, on purpose: that is how a tester holding
    // twenty of these knows which member each one was for.
    expect(msg.Content?.Simple?.Subject?.Data).toBe("[→ paula@members.example.org] Please check your details are up to date");
  });

  it("logs the send against the REAL member, and records that she did not get it", async () => {
    await communications.sendDirectMessage(admin, memberId, { from: MEMBERSHIP_FROM, subject: "Renewal", body: "Your membership renews soon." });

    const [row] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));
    // The row is the member's — the redirect must not turn a member's history
    // into a tester's.
    expect(row?.memberId).toBe(memberId);
    expect(row?.subject).toBe("Renewal");
    // …and it carries where the message actually went, stamped by the column
    // default in src/db/schema/communications.ts.
    expect(row?.redirectedTo).toBe("alan@example.org, erin@example.org");
  });

  // ── A campaign ─────────────────────────────────────────────────────────────

  it("sends the BULK path to the testers too — the path that does not go through sendEmail()", async () => {
    // 🛑 THE REASON THE REDIRECT LIVES IN services/ses.ts. drainCampaign calls
    // sendSes directly (it is allowlisted to in tests/unit/email-chokepoint.test.ts),
    // so a redirect applied in services/email.ts would have covered every send
    // in the platform except the one that writes to every member on the list.
    await db.insert(schema.emailCampaigns).values({ id: campaignId, subject: "September newsletter", segment: "All members", status: "sending", recipientCount: 1, sentBy: admin.id });
    await db.insert(schema.emailRecipients).values({ campaignId, memberId, email: "paula@members.example.org", status: "queued" });

    await campaigns.drainCampaign(campaignId);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.Destination?.ToAddresses).toEqual(["alan@example.org", "erin@example.org"]);
    expect(sent[0]!.Content?.Simple?.Subject?.Data).toBe("[→ paula@members.example.org] September newsletter");

    const [row] = await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, campaignId));
    // Still HER row — the campaign's record of who it was for is unchanged…
    expect(row?.memberId).toBe(memberId);
    expect(row?.email).toBe("paula@members.example.org");
    expect(row?.status).toBe("sent");
    // …and "sent" now carries where, so it cannot be read as "she got it".
    expect(row?.redirectedTo).toBe("alan@example.org, erin@example.org");

    // Her timeline row, written as the message left, says the same.
    const [comm] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.campaignId, campaignId));
    expect(comm?.memberId).toBe(memberId);
    expect(comm?.redirectedTo).toBe("alan@example.org, erin@example.org");
  });

  // ── Unset ──────────────────────────────────────────────────────────────────

  it("changes nothing at all when the variable is cleared", async () => {
    // Read at call time, not at import — so this needs no second module registry,
    // and an operator clearing the variable needs only a restart, not a release.
    process.env.EMAIL_REDIRECT_TO = "";
    try {
      await communications.sendDirectMessage(admin, memberId, { from: MEMBERSHIP_FROM, subject: "Renewal", body: "Your membership renews soon." });

      expect(sent[0]!.Destination?.ToAddresses).toEqual(["paula@members.example.org"]);
      expect(sent[0]!.Content?.Simple?.Subject?.Data).toBe("Renewal");
      expect(sent[0]!.Content?.Simple?.Body?.Text?.Data).not.toContain("[Redirected]");

      const [row] = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));
      expect(row?.redirectedTo).toBeNull();
    } finally {
      process.env.EMAIL_REDIRECT_TO = TESTERS;
    }
  });
});
