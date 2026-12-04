import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 THE KILL SWITCH STOPS EVERY SEND, NOT ONLY THE TRANSACTIONAL ONES.
 *
 * The SES keys are present and `EMAIL_SENDING_ENABLED` is not "true": the state
 * of a box during the switch-on order in docs/email-crm.md (keys first, switch
 * last), and of an emergency stop. The campaign drain and the two test sends
 * call `sendSes` directly rather than `sendEmail`, so a switch only `sendEmail`
 * asked would let a campaign, and the journal and conference calls that ride
 * one, reach every member.
 *
 * `globalThis.fetch` is replaced, so nothing reaches SES whatever happens; what
 * is asserted is that nothing was even attempted.
 */

const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  // Off, in the form a person types when they mean on: only the literal `true`
  // switches it on.
  EMAIL_SENDING_ENABLED: "1",
  UNSUBSCRIBE_SECRET: "kill-switch-integration-secret",
} as const;

describe.skipIf(!hasDb)("the email kill switch (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let systemEmails: typeof import("../../src/services/system-emails.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c9", role: "superadmin" as const };
  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sends: number;

  beforeAll(async () => {
    // Set BEFORE the services are imported: services/ses.ts reads the keys and
    // the switch once, at module load.
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    systemEmails = await import("../../src/services/system-emails.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(ENV)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k]!;
    }
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sends = 0;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v2/email/account")) {
        return new Response(JSON.stringify({ SendQuota: { MaxSendRate: 1000 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      sends += 1;
      return new Response(JSON.stringify({ MessageId: `msg-${sends}` }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("the keys alone do not configure email", async () => {
    const { isEmailConfigured } = await import("../../src/services/email.js");
    const { isSesConfigured, isSendingEnabled } = await import("../../src/services/ses.js");
    expect(isSesConfigured(), "the keys are present, so this test is not passing vacuously").toBe(true);
    expect(isSendingEnabled()).toBe(false);
    expect(isEmailConfigured()).toBe(false);
  });

  it("🛑 a campaign drain sends nothing and leaves every recipient queued", async () => {
    const settings = await import("../../src/services/settings.js");
    await settings.updateSettings(admin, { email: { bulkSendCountdownSeconds: 0 } });
    for (let i = 0; i < 3; i += 1) {
      await db.insert(schema.members).values({ email: `p${i}@folk.test`, firstName: "P", lastName: String(i), marketingOptIn: true });
    }
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    const { id } = await campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
    await campaigns.sendCampaign(admin, id);

    await campaigns.drainCampaign(id);

    expect(sends).toBe(0);
    const rows = await db.select({ status: schema.emailRecipients.status }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id));
    expect(rows.map((r) => r.status)).toEqual(["queued", "queued", "queued"]);
    // Still `sending`, so the drain finishes the list once the switch is on.
    const [camp] = await db.select({ status: schema.emailCampaigns.status }).from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id));
    expect(camp!.status).toBe("sending");
  });

  it("a campaign test send is refused as not configured", async () => {
    const res = await campaigns.sendTestCampaign(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }] });
    expect(res).toMatchObject({ ok: false, reason: "not_configured" });
    expect(sends).toBe(0);
  });

  it("a system email test send is refused as not configured", async () => {
    const res = await systemEmails.sendSystemEmailTest(admin, "membership-renewal-due");
    expect(res).toMatchObject({ ok: false, reason: "not_configured" });
    expect(sends).toBe(0);
  });
});
