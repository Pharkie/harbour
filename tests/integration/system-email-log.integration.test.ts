import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The two senders are faked: these tests are about the log written beside them.
const sendEmail = vi.fn();
const sendSes = vi.fn();
vi.mock("../../src/services/email.js", async (orig) => ({ ...(await orig<typeof import("../../src/services/email.js")>()), isEmailConfigured: () => true, sendEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock("../../src/services/ses.js", async (orig) => ({ ...(await orig<typeof import("../../src/services/ses.js")>()), sendSes: (...a: unknown[]) => sendSes(...a) }));
// A campaign is a call for contributions when this says so.
let callCampaign: string | null = null;
vi.mock("../../src/services/campaigns-drafts.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/campaigns-drafts.js")>();
  return { ...real, callCampaignOf: async (id: string) => (id === callCampaign ? { kind: "journal", ownerId: "x", ownerLabel: "x", ownerCategory: null, systemEmailKey: "journal-call-for-papers" } : real.callCampaignOf(id)) };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("system email send log (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let sysmail: typeof import("../../src/services/system-emails.js");
  let reminders: typeof import("../../src/services/event-reminders.js");
  let campaigns: typeof import("../../src/services/campaigns.js");
  let drain: typeof import("../../src/services/campaigns-send.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    sysmail = await import("../../src/services/system-emails.js");
    reminders = await import("../../src/services/event-reminders.js");
    campaigns = await import("../../src/services/campaigns.js");
    drain = await import("../../src/services/campaigns-send.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sendEmail.mockReset();
    sendSes.mockReset();
    callCampaign = null;
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });
  afterEach(() => {
    delete process.env.EMAIL_ONLY_TO;
    delete process.env.EMAIL_REDIRECT_TO;
  });

  const logged = async (key: string) => (await db.select().from(schema.systemEmailSends).where(eq(schema.systemEmailSends.key, key))).length;
  const guest = [{ id: null, email: "guest@example.org" }];
  const deliver = (kind: string) => reminders.deliverEventEmail({ recipients: guest, subject: "s", render: () => ({ html: "<p>x</p>", text: "x" }), kind, sentBy: "system" });

  it("deliverEventEmail logs a catalogued reminder once, and a staff note not at all", async () => {
    sendEmail.mockResolvedValue({ ok: true, id: "m1" });
    await deliver("event-reminder");
    await vi.waitFor(async () => expect(await logged("event-reminder")).toBe(1));
    await deliver("event-message");
    await new Promise((r) => setTimeout(r, 200));
    expect((await db.select().from(schema.systemEmailSends)).length).toBe(1);
  });

  it("deliverEventEmail logs nothing for a failed or not-configured send", async () => {
    sendEmail.mockResolvedValue({ ok: false, reason: "transient", cause: "transient" });
    await deliver("event-reminder");
    sendEmail.mockResolvedValue({ ok: false, reason: "not_configured" });
    await deliver("event-reminder");
    await new Promise((r) => setTimeout(r, 200));
    expect(await logged("event-reminder")).toBe(0);
  });

  async function callDraft(): Promise<string> {
    for (let i = 0; i < 2; i += 1) await db.insert(schema.members).values({ email: `p${i}@folk.test`, firstName: "P", lastName: String(i), marketingOptIn: true });
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    const { id } = await campaigns.saveDraft(admin, { subject: "Call", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
    callCampaign = id;
    await db.update(schema.emailCampaigns).set({ status: "sending", sendsAt: new Date(Date.now() - 1000) }).where(eq(schema.emailCampaigns.id, id));
    await db.insert(schema.emailRecipients).values([{ campaignId: id, email: "p0@folk.test", status: "queued" }, { campaignId: id, email: "p1@folk.test", status: "queued" }] as never);
    return id;
  }

  it("drainCampaign logs a call for contributions under its own key, once per message sent", async () => {
    sendSes.mockResolvedValue({ ok: true, messageId: "ses-1" });
    await drain.drainCampaign(await callDraft());
    await vi.waitFor(async () => expect(await logged("journal-call-for-papers")).toBe(2));
  });

  it("drainCampaign logs nothing when the message does not go", async () => {
    sendSes.mockResolvedValue({ ok: false, reason: "not_configured" });
    await drain.drainCampaign(await callDraft());
    await new Promise((r) => setTimeout(r, 200));
    expect(await logged("journal-call-for-papers")).toBe(0);
  });

  it("drainCampaign holds a send by its withheld flag, not by an empty message id", async () => {
    // A real send SES answered without an id, then one EMAIL_ONLY_TO withheld.
    sendSes.mockResolvedValueOnce({ ok: true, messageId: "" }).mockResolvedValueOnce({ ok: true, messageId: "", withheld: true });
    await drain.drainCampaign(await callDraft());
    await vi.waitFor(async () => expect(await logged("journal-call-for-papers")).toBe(2));
    const rows = await db.select().from(schema.systemEmailSends).where(eq(schema.systemEmailSends.key, "journal-call-for-papers"));
    expect(rows.filter((r) => r.held)).toHaveLength(1);
  });

  it("holds a send only when it was withheld or redirected, not merely sent in EMAIL_ONLY_TO mode", async () => {
    process.env.EMAIL_ONLY_TO = "admin@example.com";
    sendEmail.mockResolvedValueOnce({ ok: true, id: "a" });
    await sysmail.sendSystemEmail("password-reset", "admin@example.com");
    sendEmail.mockResolvedValueOnce({ ok: true, id: "b", withheld: true });
    await sysmail.sendSystemEmail("password-reset", "other@example.com");
    await vi.waitFor(async () => expect(await logged("password-reset")).toBe(2));
    const rows = await db.select().from(schema.systemEmailSends).where(eq(schema.systemEmailSends.key, "password-reset"));
    expect(rows.filter((r) => r.held)).toHaveLength(1);
  });
});
