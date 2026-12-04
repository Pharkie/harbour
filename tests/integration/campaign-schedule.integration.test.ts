import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Campaign scheduling: the worker body (runScheduledSend) and its guards against
// stale jobs, plus scheduleCampaign's validation. We exercise runScheduledSend
// directly so we never start pg-boss in the test.
describe.skipIf(!hasDb)("campaign scheduling (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // The scheduler must be staff so the deferred send runs under emails authority.
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    await grantRoles(admin.id, ["superadmin"]);
  });

  // A sendable draft (subject + content + a saved-view audience with one opted-in member).
  async function sendableDraft(): Promise<{ id: string }> {
    await db.insert(schema.members).values({ email: "in@folk.test", firstName: "In", lastName: "Opt", marketingOptIn: true });
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    return campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
  }

  const schedule = (id: string, when: Date) => db.update(schema.emailCampaigns).set({ scheduledAt: when, scheduledBy: admin.id }).where(eq(schema.emailCampaigns.id, id));
  const statusOf = async (id: string) => (await db.select({ s: schema.emailCampaigns.status, sa: schema.emailCampaigns.scheduledAt }).from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id)))[0]!;
  const recipientCount = async (id: string) => (await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id))).length;

  // 20s, not the 5s default: this one actually sends — resolving an audience,
  // writing a recipient row per member and draining the queue — under a
  // full-suite run where every integration file shares one Postgres. It passes in
  // well under a second alone.
  it("sends a due scheduled campaign and clears the schedule", { timeout: 20_000 }, async () => {
    const { id } = await sendableDraft();
    const when = new Date(Date.now() - 1000); // due
    await schedule(id, when);

    await campaigns.runScheduledSend(id, when.getTime());

    const st = await statusOf(id);
    // 🛑 `starting`, NOT `sending`. Every live send opens with a countdown, and
    // the scheduler's job goes through the same `sendCampaign` as everything
    // else rather than round a side door. The wait is harmless here — the fire
    // time it was scheduled for has already passed, so the countdown is the
    // only thing left between the decision and the first message, and it is
    // the same wait a hand-clicked send gets. Which wait is a setting
    // (0/10/30/60); this asserts the default, and the scheduler deliberately
    // gets no exemption from it. With the delay set to Off the status here
    // would be `sending`, for the same reason and by the same code path.
    // Recipients are queued either way; SES is dormant in this test.
    expect(st.s).toBe("starting");
    expect(st.sa).toBeNull(); // schedule cleared so it can't double-fire
    expect(await recipientCount(id)).toBe(1);
  });

  it("no-ops when the schedule was cleared (unscheduled)", async () => {
    const { id } = await sendableDraft(); // scheduledAt left null
    await campaigns.runScheduledSend(id, Date.now());
    expect((await statusOf(id)).s).toBe("draft");
    expect(await recipientCount(id)).toBe(0);
  });

  it("no-ops a stale job after a reschedule (time no longer matches)", async () => {
    const { id } = await sendableDraft();
    const when = new Date(Date.now() - 1000);
    await schedule(id, when);
    await campaigns.runScheduledSend(id, when.getTime() + 5000); // job carries the OLD time
    expect((await statusOf(id)).s).toBe("draft");
    expect(await recipientCount(id)).toBe(0);
  });

  it("rejects a past time and a non-sendable draft before queuing", async () => {
    const { id } = await sendableDraft();
    await expect(campaigns.scheduleCampaign(admin, id, new Date(Date.now() - 1000).toISOString())).rejects.toMatchObject({ code: "invalid" });

    // A draft with no audience can't be scheduled (same gate as send).
    const { id: bare } = await campaigns.saveDraft(admin, { subject: "No audience", blocks: [{ type: "text", text: "x" }] });
    await expect(campaigns.scheduleCampaign(admin, bare, new Date(Date.now() + 3600_000).toISOString())).rejects.toMatchObject({ code: "invalid" });
  });

  // Nothing in the product could delete a campaign at all — no service function,
  // no route, no control — so a draft saved by mistake stayed for good.
  describe("deleting a draft", () => {
    it("removes a draft", async () => {
      const { id } = await sendableDraft();
      await campaigns.deleteCampaign(admin, id);
      expect(await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id))).toHaveLength(0);
    });

    it("REFUSES a sent campaign — it is the record of what members received", async () => {
      const { id } = await sendableDraft();
      await campaigns.sendCampaign(admin, id);
      expect((await statusOf(id)).s).not.toBe("draft");

      await expect(campaigns.deleteCampaign(admin, id)).rejects.toThrow(/record of what members received/);
      expect(await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id))).toHaveLength(1);
    });

    it("lets a SCHEDULED draft go, and the queued job then does nothing", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() + 60 * 60 * 1000);
      await schedule(id, when);

      await campaigns.deleteCampaign(admin, id);

      // The pg-boss job is still out there. It must no-op rather than throw or
      // send: runScheduledSend's own "sent / unscheduled / gone" guard.
      await expect(campaigns.runScheduledSend(id, when.getTime())).resolves.toBeUndefined();
      expect(await recipientCount(id)).toBe(0);
    });

    it("REFUSES a cancelled send that got even one message out", async () => {
      const { id } = await sendableDraft();
      await campaigns.sendCampaign(admin, id);
      await campaigns.startCampaignNow(admin, id);
      await campaigns.cancelCampaign(admin, id);
      // One member really did receive this. `sent_at` is what the sender writes
      // when SES accepts a message (schema/email.ts), so it is the only honest
      // answer to "did anything leave" — and one is enough to make the campaign
      // a record worth keeping.
      const [row] = await db.select({ id: schema.emailRecipients.id }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id)).limit(1);
      await db.update(schema.emailRecipients).set({ status: "sent", sentAt: new Date() }).where(eq(schema.emailRecipients.id, row!.id));

      await expect(campaigns.deleteCampaign(admin, id)).rejects.toThrow(/record of what members received/);
      expect(await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id))).toHaveLength(1);
    });

  });

  // : "Pause holds them, delete cancels." An email an API key
  // scheduled goes only while the key could still ask for it.
  describe("an email a key scheduled", () => {
    const mia = "00000000-0000-0000-0000-0000000000e2";
    const keyed = async (id: string, when: Date, owner = admin.id) => {
      const [k] = await db.insert(schema.apiKeys).values({ memberId: owner, name: "Claude", prefix: "hbk_t", secretHash: `h${Math.random()}`, grants: { emails: "edit" } }).returning();
      await db.update(schema.emailCampaigns).set({ scheduledAt: when, scheduledBy: owner, scheduledByKey: k!.id }).where(eq(schema.emailCampaigns.id, id));
      return k!;
    };
    /** Mia, an Emails admin with AI access, whose key scheduled `id`. */
    const miaKeyed = async (id: string, when: Date) => {
      await db.insert(schema.members).values({ id: mia, email: "mia@example.com", firstName: "Mia", lastName: "Calder" });
      await grantRoles(mia, ["emails_admin"]);
      await db.insert(schema.aiAccess).values({ memberId: mia });
      return keyed(id, when, mia);
    };
    const row = async (id: string) => (await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id)))[0]!;
    const sentByKey = async (keyId: string) => (await db.insert(schema.emailCampaigns).values({ subject: "Sent", status: "sent", scheduledByKey: keyId }).returning())[0]!.id;
    const filed = async (action: string) => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action as never))).map((r) => r.detail);

    it("records the key that scheduled it, and none for a person", async () => {
      const { id } = await sendableDraft();
      const [k] = await db.insert(schema.apiKeys).values({ memberId: admin.id, name: "Claude", prefix: "hbk_t", secretHash: "h" }).returning();
      const when = new Date(Date.now() + 3600_000).toISOString();
      await campaigns.scheduleCampaign({ ...admin, viaKey: { id: k!.id, name: "Claude", grants: { emails: "edit" } } }, id, when);
      expect((await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id)))[0]!.scheduledByKey).toBe(k!.id);
      expect((await keys.ownKeysState(admin)).keys[0]).toMatchObject({ scheduledSends: 1 });
      // Rescheduled by a person, signed in: it is theirs now.
      await campaigns.scheduleCampaign(admin, id, when);
      expect((await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id)))[0]!.scheduledByKey).toBeNull();
    });

    it("is not sent while its key is paused, and goes back to a draft; resuming sends nothing late", { timeout: 20_000 }, async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      await keys.setApiKeyPaused(admin, k.id, true);
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await recipientCount(id)).toBe(0);
      expect(await filed("campaign.scheduled_send_held_key_paused")).toEqual([{ campaignId: id, key: "Claude" }]);
      await keys.setApiKeyPaused(admin, k.id, false);
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await recipientCount(id)).toBe(0);
    });

    it("is not sent while every key is paused", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      await keyed(id, when);
      await db.update(schema.appSettings).set({ apiKeysPausedAt: new Date() });
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await recipientCount(id)).toBe(0);
    });

    it("is not sent when its key has expired by its time, and goes back to a draft", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      await db.update(schema.apiKeys).set({ expiresAt: new Date(Date.now() - 500) }).where(eq(schema.apiKeys.id, k.id));
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await recipientCount(id)).toBe(0);
      expect(await filed("campaign.scheduled_send_held_key_expired")).toEqual([{ campaignId: id, key: "Claude" }]);
    });

    it("goes at its time when its key was paused and resumed before then", { timeout: 20_000 }, async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      await keys.setApiKeyPaused(admin, k.id, true);
      await keys.setApiKeyPaused(admin, k.id, false);
      await campaigns.runScheduledSend(id, when.getTime());
      expect((await statusOf(id)).s).toBe("starting");
      expect(await recipientCount(id)).toBe(1);
    });

    it("deleting the key cancels it at once, back to a draft, filed in Activity", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() + 3600_000);
      const k = await keyed(id, when);
      await keys.deleteApiKey(admin, k.id);
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await filed("campaign.schedule_cancelled_key_deleted")).toEqual([{ campaignId: id, key: "Claude" }]);
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await recipientCount(id)).toBe(0);
    });

    it("a send firing between the key's end and the cancelling is refused, and filed once", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      // Its key ended, the cancelling not yet run (a path that missed it).
      await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, k.id));
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await recipientCount(id)).toBe(0);
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await campaigns.cancelKeySends(db, k.id, k.name)).toBe(0);
      expect(await filed("campaign.schedule_cancelled_key_deleted")).toHaveLength(1);
    });

    it("leaves a person's own schedule alone when their key is paused or deleted", { timeout: 20_000 }, async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      await schedule(id, when);
      const [k] = await db.insert(schema.apiKeys).values({ memberId: admin.id, name: "Claude", prefix: "hbk_t", secretHash: "h", grants: { emails: "edit" } }).returning();
      await keys.setApiKeyPaused(admin, k!.id, true);
      await keys.deleteApiKey(admin, k!.id);
      await campaigns.runScheduledSend(id, when.getTime());
      expect((await statusOf(id)).s).toBe("starting");
      expect(await recipientCount(id)).toBe(1);
    });

    it("is not sent once its key's Emails access is taken away", async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      await db.update(schema.apiKeys).set({ grants: { emails: "read" } }).where(eq(schema.apiKeys.id, k.id));
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await statusOf(id)).toEqual({ s: "draft", sa: null });
      expect(await recipientCount(id)).toBe(0);
      expect(await filed("campaign.scheduled_send_held_key_narrowed")).toEqual([{ campaignId: id, key: "Claude" }]);
    });

    it("keeps the key's stamp through the send, and pausing the key stops it: a countdown back to a draft, a running send paused", { timeout: 20_000 }, async () => {
      const { id } = await sendableDraft();
      const when = new Date(Date.now() - 1000);
      const k = await keyed(id, when);
      await campaigns.runScheduledSend(id, when.getTime());
      expect(await row(id)).toMatchObject({ status: "starting", scheduledByKey: k.id });
      await keys.setApiKeyPaused(admin, k.id, true);
      expect(await row(id)).toMatchObject({ status: "draft", scheduledByKey: null, sendsAt: null });
      expect(await recipientCount(id)).toBe(0);
      // Sending already: paused, for a person to resume or cancel.
      await db.update(schema.emailCampaigns).set({ status: "sending", scheduledByKey: k.id }).where(eq(schema.emailCampaigns.id, id));
      await keys.setAllKeysPaused(admin, true);
      expect((await row(id)).status).toBe("paused");
      // A person resuming makes the send theirs.
      await campaigns.resumeCampaign(admin, id);
      expect(await row(id)).toMatchObject({ status: "sending", scheduledByKey: null });
    });

    it("a person sending a key's draft live makes it theirs", { timeout: 20_000 }, async () => {
      const { id } = await sendableDraft();
      const k = await keyed(id, new Date(Date.now() + 3600_000));
      await campaigns.unscheduleCampaign(admin, id);
      await db.update(schema.emailCampaigns).set({ scheduledByKey: k.id }).where(eq(schema.emailCampaigns.id, id));
      await campaigns.sendCampaign(admin, id);
      expect(await row(id)).toMatchObject({ status: "starting", scheduledByKey: null });
    });

    it("erasing the key's owner takes its email off the schedule and completes, a sent one's stamp included", async () => {
      const { id } = await sendableDraft();
      const k = await miaKeyed(id, new Date(Date.now() + 3600_000));
      const sent = await sentByKey(k.id);
      const erase = await import("../../src/services/member-erase.js");
      expect(await erase.eraseMember(admin, mia, "Mia Calder")).toEqual({ ok: true });
      expect(await row(id)).toMatchObject({ status: "draft", scheduledAt: null, scheduledByKey: null });
      expect(await row(sent)).toMatchObject({ status: "sent", scheduledByKey: null });
      expect(await db.select().from(schema.members).where(eq(schema.members.id, mia))).toHaveLength(0);
    });

    it("merging the key's owner away takes its email off the schedule, never sending it as the survivor's", async () => {
      const { id } = await sendableDraft();
      const k = await miaKeyed(id, new Date(Date.now() + 3600_000));
      const sent = await sentByKey(k.id);
      const [survivor] = await db.insert(schema.members).values({ email: "mia.c@example.com", firstName: "Mia", lastName: "Calder" }).returning();
      const merge = await import("../../src/services/member-merge.js");
      await merge.mergeMembers(admin, survivor!.id, mia);
      expect(await row(id)).toMatchObject({ status: "draft", scheduledAt: null, scheduledByKey: null });
      expect((await row(sent)).scheduledByKey).toBeNull();
    });

    it("merging the owner away takes off the schedule an email of a key deleted earlier, never sending it as the survivor's", async () => {
      const { id } = await sendableDraft();
      const k = await miaKeyed(id, new Date(Date.now() + 3600_000));
      // Deleted, its cancelling lost (a restart between the two, before they shared a transaction).
      await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, k.id));
      const [survivor] = await db.insert(schema.members).values({ email: "mia.c@example.com", firstName: "Mia", lastName: "Calder" }).returning();
      const merge = await import("../../src/services/member-merge.js");
      await merge.mergeMembers(admin, survivor!.id, mia);
      expect(await row(id)).toMatchObject({ status: "draft", scheduledAt: null, scheduledByKey: null });
    });

    it("losing the Emails role pauses the key's send already going", async () => {
      const roles = await import("../../src/services/staff-roles.js");
      const { id } = await sendableDraft();
      const k = await miaKeyed(id, new Date(Date.now() + 3600_000));
      await db.update(schema.emailCampaigns).set({ status: "sending", scheduledAt: null, scheduledByKey: k.id }).where(eq(schema.emailCampaigns.id, id));
      await roles.setStaffRoles(db, mia, ["events_admin"]);
      expect((await row(id)).status).toBe("paused");
    });

    it("archiving the owner, unticking AI access or losing the last staff role takes the key's emails off the schedule", async () => {
      const archive = await import("../../src/services/member-archive.js");
      const roles = await import("../../src/services/staff-roles.js");
      const { id } = await sendableDraft();
      await miaKeyed(id, new Date(Date.now() + 3600_000));
      expect(await archive.archiveMember(admin, mia)).toEqual({ ok: true });
      expect((await row(id)).scheduledAt).toBeNull();
      const audienceKey = `view:${(await row(id)).audienceViewId}`;

      const { id: second } = await campaigns.saveDraft(admin, { subject: "Second", blocks: [{ type: "text", text: "Body" }], audienceKey });
      await keyed(second, new Date(Date.now() + 3600_000), admin.id);
      await db.insert(schema.aiAccess).values({ memberId: admin.id }).onConflictDoNothing();
      await keys.setAiAccess(admin, admin.id, false);
      expect((await row(second)).scheduledAt).toBeNull();

      const { id: third } = await campaigns.saveDraft(admin, { subject: "Third", blocks: [{ type: "text", text: "Body" }], audienceKey });
      const [other] = await db.insert(schema.members).values({ email: "ruth@example.com", firstName: "Ruth", lastName: "Elliott" }).returning();
      await grantRoles(other!.id, ["emails_admin"]);
      await keyed(third, new Date(Date.now() + 3600_000), other!.id);
      await roles.setStaffRoles(db, other!.id, []);
      expect((await row(third)).scheduledAt).toBeNull();
      expect(await filed("campaign.schedule_cancelled_key_deleted")).toHaveLength(3);
    });
  });
});
