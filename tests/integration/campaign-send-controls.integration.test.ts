import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * The countdown, Pause, Resume and Cancel — against the real database, through
 * the real services.
 *
 * 🛑 NOTHING REACHES SES. `globalThis.fetch` is replaced for each test, and the
 * AWS credentials below are strings. What is asserted is the STATE: which rows
 * are queued, sent or cancelled, and what status the campaign holds — because
 * every one of these controls is a promise about rows, and a promise about rows
 * is exactly what a mock of the transport cannot check.
 *
 * Why it matters: a send of thousands going to the wrong audience must be
 * stoppable, and an SES throttle mid-run must not mark a recipient `failed`
 * for ever.
 */

const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  UNSUBSCRIBE_SECRET: "send-controls-integration-secret",
} as const;

describe.skipIf(!hasDb)("campaign send controls (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  /** Every outbound SEND (not the quota read) this test saw. */
  let sends: number;
  /** What the mocked account reports as its MaxSendRate. High by default so the
   *  limiter is never what a test is measuring; lowered by the pause test,
   *  which needs the run to outlast the control's 250 ms cache. */
  let accountRate: number;

  beforeAll(async () => {
    // 🛑 SET BEFORE THE SERVICES ARE IMPORTED. services/ses.ts reads the AWS keys
    // once, at module load, so an assignment after the import would leave
    // `isSesConfigured()` false and every assertion here would pass vacuously
    // against a send that never happened.
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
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
    accountRate = 1000;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      // The rate read the sender makes once per run.
      if (url.endsWith("/v2/email/account")) {
        return new Response(JSON.stringify({ SendQuota: { Max24HourSend: 50000, MaxSendRate: accountRate, SentLast24Hours: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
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

  /** A sendable draft aimed at `n` opted-in people. */
  async function draftFor(n: number): Promise<string> {
    for (let i = 0; i < n; i += 1) {
      await db.insert(schema.members).values({ email: `p${i}@folk.test`, firstName: "P", lastName: String(i), marketingOptIn: true });
    }
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    const { id } = await campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
    return id;
  }

  /** The sender's clock at a fifth of real time: a five-a-second send keeps
   *  its spacing and its quarter-second control cache, and each wait still
   *  gives a pause written mid-send real time to land before the next ask. */
  const quickClock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; await new Promise((r) => setTimeout(r, ms / 5)); } };
  };

  const campaignRow = async (id: string) => (await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id)).limit(1))[0]!;
  const recipientStatuses = async (id: string) => {
    const rows = await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id));
    return rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
  };
  /** The campaign's rows on members' timelines, by the address each went to. */
  const timeline = async (id: string) =>
    (
      await db
        .select({ email: schema.members.email })
        .from(schema.memberCommunications)
        .innerJoin(schema.members, eq(schema.members.id, schema.memberCommunications.memberId))
        .where(eq(schema.memberCommunications.campaignId, id))
    )
      .map((r) => r.email)
      .sort();

  // ── The countdown ──────────────────────────────────────────────────────────

  it("only offers Undo once the entire audience can be removed", async () => {
    const id = await draftFor(2);
    const audience = await import("../../src/services/campaigns-audience.js");
    const resolve = audience.audienceForFilter;
    const during = vi.spyOn(audience, "audienceForFilter").mockImplementationOnce(async (...args) => {
      expect((await campaigns.activeSends(admin)).some((row) => row.id === id)).toBe(false);
      return resolve(...args);
    });
    await campaigns.sendCampaign(admin, id);
    expect(during).toHaveBeenCalled();
    await campaigns.cancelCampaign(admin, id);
    expect(await recipientStatuses(id)).toEqual({});
    await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.email, "p1@folk.test"));
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await campaigns.drainCampaign(id);
    expect(await timeline(id)).toEqual(["p0@folk.test"]);
  });

  it("discards the resolved audience if someone edited the draft during lookup", async () => {
    const id = await draftFor(2);
    const audience = await import("../../src/services/campaigns-audience.js");
    const resolve = audience.audienceForFilter;
    vi.spyOn(audience, "audienceForFilter").mockImplementationOnce(async (...args) => {
      await db.update(schema.emailCampaigns).set({ subject: "Revised" }).where(eq(schema.emailCampaigns.id, id));
      return resolve(...args);
    });
    await expect(campaigns.sendCampaign(admin, id)).rejects.toThrow(/draft changed/i);
    expect(await campaignRow(id)).toMatchObject({ status: "draft", subject: "Revised" });
    expect(await recipientStatuses(id)).toEqual({});
  });

  it.each(["delivered", "clicked", "failed"] as const)("tallies a restarted drain with one %s and one failure", async (status) => {
    const id = await draftFor(2);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    const recipients = schema.emailRecipients;
    await db.update(recipients).set({ status: "failed" }).where(eq(recipients.campaignId, id));
    await db.update(recipients).set({ status }).where(eq(recipients.email, "p0@folk.test"));
    await campaigns.drainCampaign(id);
    expect((await campaignRow(id)).status).toBe(status === "failed" ? "failed" : "sent");
    expect(sends).toBe(0);
  });

  it("holds everything for the default 30 seconds — a send starts as 'starting', not 'sending'", async () => {
    const id = await draftFor(4);
    const res = await campaigns.sendCampaign(admin, id);

    const row = await campaignRow(id);
    expect(row.status).toBe("starting");
    expect(row.sendsAt).not.toBeNull();
    // 30 s ahead, give or take the time the send itself took.
    expect(row.sendsAt!.getTime() - Date.now()).toBeGreaterThan(25_000);
    expect(new Date(res.sendsAt).getTime()).toBe(row.sendsAt!.getTime());
    expect(res.recipientCount).toBe(4);
    // Queued, and nothing has left.
    expect(await recipientStatuses(id)).toEqual({ queued: 4 });
    expect(sends).toBe(0);
  });

  // ── The countdown is a SETTING ──────────────────────────────────────────────

  describe("the length of the wait comes from Email settings", () => {
    /** Put a value in `app_settings` the way the settings screen would. */
    const setWait = async (seconds: number) => {
      const settings = await import("../../src/services/settings.js");
      await settings.updateSettings(admin, { email: { bulkSendCountdownSeconds: seconds } });
    };

    it("waits 10 seconds when the office has chosen 10", async () => {
      await setWait(10);
      const id = await draftFor(2);
      const res = await campaigns.sendCampaign(admin, id);

      const row = await campaignRow(id);
      expect(row.status).toBe("starting");
      const ahead = row.sendsAt!.getTime() - row.sentAt!.getTime();
      // Both stamps are written in ONE update, so the gap between them is the
      // wait exactly — no allowance for how long the send took. That is also
      // what the header ring measures the arc against (lib/send-progress.ts).
      expect(ahead).toBe(10_000);
      expect(new Date(res.sendsAt).getTime()).toBe(row.sendsAt!.getTime());
      expect(await recipientStatuses(id)).toEqual({ queued: 2 });
      expect(sends).toBe(0);
    });

    /**
     * 🛑 ZERO IS NOT A COUNTDOWN OF NO LENGTH — IT IS NO COUNTDOWN AT ALL.
     *
     * The campaign never enters `starting`, which is the state Send now and
     * Cancel are offered in. With the delay off the office has deliberately
     * given up the undo, and a campaign that passed through `starting` for zero
     * milliseconds would flicker a pair of buttons nobody can hit and leave the
     * next two-second poll showing a countdown that had already expired.
     */
    it("🛑 with the delay OFF, the send skips 'starting' entirely and there is no undo", async () => {
      await setWait(0);
      const id = await draftFor(3);
      await campaigns.sendCampaign(admin, id);

      const row = await campaignRow(id);
      expect(row.status, "0 must claim the draft straight into 'sending'").toBe("sending");

      // The undo is genuinely gone: both controls claim `status = 'starting'`
      // in their WHERE, so they refuse rather than quietly doing nothing.
      await expect(campaigns.startCampaignNow(admin, id)).rejects.toThrow();
      await expect(campaigns.cancelCampaign(admin, id)).resolves.toBeTruthy();
    });

    it("🛑 and the drain dispatches at once, rather than being held back", async () => {
      // The guard in `drainCampaign` is "starting AND sends_at in the future".
      // A 0-second send is neither, so a worker that picks it up sends — which
      // is the whole point of turning the delay off.
      await setWait(0);
      const id = await draftFor(3);
      await campaigns.sendCampaign(admin, id);

      await campaigns.drainCampaign(id);

      expect(sends).toBe(3);
      expect(await recipientStatuses(id)).toEqual({ sent: 3 });
      expect((await campaignRow(id)).status).toBe("sent");
    });

  });

  it("🛑 two drains of one campaign at once send each person one copy", async () => {
    // A pg-boss retry beside a run still going, or a job re-run after it
    // expired: both drains read the same queued rows, and only the per-row claim
    // stops each sending all of them.
    const settings = await import("../../src/services/settings.js");
    await settings.updateSettings(admin, { email: { bulkSendCountdownSeconds: 0 } });
    const id = await draftFor(6);
    await campaigns.sendCampaign(admin, id);

    await Promise.all([campaigns.drainCampaign(id), campaigns.drainCampaign(id)]);

    expect(sends).toBe(6);
    expect(await recipientStatuses(id)).toEqual({ sent: 6 });
    const rows = await db.select({ messageId: schema.emailRecipients.providerMessageId }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id));
    expect(rows.every((r) => r.messageId?.startsWith("msg-")), "every claimed row records its message id").toBe(true);
    expect(await timeline(id), "one timeline row each, not two").toHaveLength(6);
  });

  it("🛑 a member's timeline gains a row only for a message SES accepted", async () => {
    // A row there is an email somebody received. Written for every recipient
    // at the click, it claimed mail SES refused, mail a cancel stopped, and mail
    // still queued while email was off.
    const settings = await import("../../src/services/settings.js");
    await settings.updateSettings(admin, { email: { bulkSendCountdownSeconds: 0 } });
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);
    expect(await timeline(id), "nothing at the click").toEqual([]);

    const accepting = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.endsWith("/v2/email/account")) {
        const raw = typeof input !== "string" && !(input instanceof URL) ? await input.clone().text() : String(init?.body ?? "");
        const to = (JSON.parse(raw) as { Destination?: { ToAddresses?: string[] } }).Destination?.ToAddresses ?? [];
        if (to.includes("p1@folk.test")) {
          return new Response(JSON.stringify({ message: "Email address is not verified." }), { status: 400, headers: { "x-amzn-errortype": "MessageRejected" } });
        }
      }
      return accepting(input as RequestInfo, init);
    }) as typeof globalThis.fetch;

    await campaigns.drainCampaign(id);

    expect(await recipientStatuses(id)).toEqual({ sent: 2, failed: 1 });
    expect(await timeline(id), "the refused one has no row").toEqual(["p0@folk.test", "p2@folk.test"]);
  });

  it("DISPATCHES NOTHING while the countdown is still running, even if the drain wakes early", async () => {
    // 🛑 THE GUARD THAT MATTERS. The job is queued to wake at `sendsAt`, but a
    // pg-boss retry, a worker started mid-countdown or a restart can all run the
    // drain early — and an email cannot be recalled.
    const id = await draftFor(4);
    await campaigns.sendCampaign(admin, id);

    await campaigns.drainCampaign(id);

    expect(sends).toBe(0);
    expect(await recipientStatuses(id)).toEqual({ queued: 4 });
    expect((await campaignRow(id)).status).toBe("starting");
  });

  it("sends once the countdown has passed", async () => {
    const id = await draftFor(4);
    await campaigns.sendCampaign(admin, id);
    // Wind the clock back on the row rather than waiting 30 s.
    await db.update(schema.emailCampaigns).set({ sendsAt: new Date(Date.now() - 1000) }).where(eq(schema.emailCampaigns.id, id));

    await campaigns.drainCampaign(id);

    expect(sends).toBe(4);
    expect(await recipientStatuses(id)).toEqual({ sent: 4 });
    expect((await campaignRow(id)).status).toBe("sent");
  });

  it("start-now skips the wait and dispatches at once", async () => {
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);

    const res = await campaigns.startCampaignNow(admin, id);
    expect(res.status).toBe("sending");
    await campaigns.drainCampaign(id);

    expect(sends).toBe(3);
    expect(await recipientStatuses(id)).toEqual({ sent: 3 });
  });

  it("refuses start-now on a send that is not counting down", async () => {
    const id = await draftFor(2);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await expect(campaigns.startCampaignNow(admin, id)).rejects.toThrow(/not counting down/i);
  });

  // ── Cancel during the countdown is an UNDO ─────────────────────────────────

  it("cancelling during the countdown gives the DRAFT back, with no trace of a send", async () => {
    // 🛑 NOT A DEAD `cancelled` CAMPAIGN WITH 0 SENT. The countdown exists so a
    // typo spotted on the click can be fixed and sent again; leaving a corpse
    // behind would mean rebuilding the campaign from scratch, which defeats it.
    const id = await draftFor(5);
    await campaigns.sendCampaign(admin, id);

    const res = await campaigns.cancelCampaign(admin, id);
    expect(res).toEqual({ status: "draft", cancelled: 0 });

    const row = await campaignRow(id);
    expect(row.status).toBe("draft");
    expect(row.sendsAt).toBeNull();
    expect(row.sentAt).toBeNull();
    expect(row.recipientCount).toBe(0);
    // The queued rows AND the "we emailed you" entries both described a send
    // that never happened. Both must be gone, or the next attempt doubles them.
    expect(await recipientStatuses(id)).toEqual({});
    const comms = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.campaignId, id));
    expect(comms).toHaveLength(0);
    expect(sends).toBe(0);
  });

  // ── Pause, resume, cancel mid-send ─────────────────────────────────────────

  it("pause stops new dispatch and leaves the rest QUEUED", async () => {
    // 🛑 A REAL RATE, NOT THE FAST ONE THE OTHER TESTS USE. `shouldContinue` is
    // cached for 250 ms inside the sender — a quarter-second is far below the
    // time it takes an operator to notice their own click, and far above the
    // send rate. At 800/sec a six-message run finishes INSIDE that window, so
    // the pause would land after the last message and the test would go green
    // having proved nothing. Five a second is the shape of a real send.
    accountRate = 5;
    const id = await draftFor(6);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);

    // Pause after the second message leaves. The drain asks before each
    // dispatch, so this lands mid-run.
    let seen = 0;
    const realFetchStub = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.endsWith("/v2/email/account")) {
        seen += 1;
        if (seen === 2) await campaigns.pauseCampaign(admin, id);
      }
      return realFetchStub(input as RequestInfo, init);
    }) as typeof globalThis.fetch;

    await campaigns.drainCampaign(id, { clock: quickClock() });

    const row = await campaignRow(id);
    expect(row.status, "the drain must not stamp 'sending' back over the pause").toBe("paused");
    const statuses = await recipientStatuses(id);
    expect(statuses.queued, "the rest stay queued for a resume").toBeGreaterThan(0);
    expect(statuses.sent).toBeGreaterThan(0);
    expect((statuses.sent ?? 0) + (statuses.queued ?? 0)).toBe(6);
    expect(statuses.cancelled).toBeUndefined();
    expect(statuses.failed).toBeUndefined();
    expect(await timeline(id), "a timeline row for each message that left, none for the queued").toHaveLength(statuses.sent ?? 0);
  });

  it("resume picks the queued rows up and finishes the send", async () => {
    const id = await draftFor(4);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await campaigns.pauseCampaign(admin, id);
    await campaigns.drainCampaign(id); // stops immediately, nothing sent

    expect(await recipientStatuses(id)).toEqual({ queued: 4 });

    expect((await campaigns.resumeCampaign(admin, id)).status).toBe("sending");
    await campaigns.drainCampaign(id);

    expect(await recipientStatuses(id)).toEqual({ sent: 4 });
    expect((await campaignRow(id)).status).toBe("sent");
  });

  it("cancel mid-send settles the rest as CANCELLED, never as failed", async () => {
    // 🛑 THE WORD IS THE POINT. "412 sent, 268 cancelled" is what happened;
    // "268 failed" accuses SES of losing 268 emails, and a week later nobody can
    // tell the two apart.
    const id = await draftFor(6);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await campaigns.cancelCampaign(admin, id);
    await campaigns.drainCampaign(id);

    const statuses = await recipientStatuses(id);
    expect(statuses).toEqual({ cancelled: 6 });
    expect(statuses.failed).toBeUndefined();
    expect((await campaignRow(id)).status).toBe("cancelled");
    expect(sends).toBe(0);
    expect(await timeline(id), "nobody's timeline says they got it").toEqual([]);
  });

  it("a cancelled send cannot be resumed", async () => {
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await campaigns.cancelCampaign(admin, id);

    await expect(campaigns.resumeCampaign(admin, id)).rejects.toThrow(/cannot be resumed/i);
    await expect(campaigns.cancelCampaign(admin, id)).rejects.toThrow(/nothing to cancel/i);
    // And a drain that arrives afterwards does nothing at all.
    await campaigns.drainCampaign(id);
    expect(sends).toBe(0);
    expect((await campaignRow(id)).status).toBe("cancelled");
  });

  it("RECORDS who stopped a send, and really writes the row", async () => {
    // 🛑 THIS TEST EXISTS BECAUSE THE FIRST VERSION WROTE NOTHING. `recordAudit`
    // swallows its own failures by design, and `audit_log.subject_id` is a
    // foreign key to MEMBERS — so passing the campaign id there failed the
    // constraint, logged to stderr and dropped the entry, while every other
    // assertion in this file stayed green. An accountability control with no
    // record is the one thing worse than no control.
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);
    await campaigns.startCampaignNow(admin, id);
    await campaigns.pauseCampaign(admin, id);
    await campaigns.resumeCampaign(admin, id);
    await campaigns.cancelCampaign(admin, id);

    const entries = await db.select().from(schema.auditLog);
    const actions = entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["campaign.started", "campaign.paused", "campaign.resumed", "campaign.cancelled"]));
    const paused = entries.find((e) => e.action === "campaign.paused")!;
    expect(paused.subjectLabel).toBe("Hello");
    expect(paused.subjectId, "a campaign is not a member — the FK would reject it").toBeNull();
    expect(paused.detail).toMatchObject({ campaignId: id });
    expect(paused.actorId).toBe(admin.id);
  });

  // ── A send undone, or its key stopped, while its drain is on the way ──────

  /** A live key of the admin's, stamped on `id` as the key whose send it is. */
  const keyFor = async (id: string) => {
    const [k] = await db.insert(schema.apiKeys).values({ memberId: admin.id, name: "Claude", prefix: "hbk_t", secretHash: `h${Math.random()}`, grants: { emails: "edit" } }).returning();
    await db.update(schema.emailCampaigns).set({ scheduledByKey: k!.id }).where(eq(schema.emailCampaigns.id, id));
    return k!;
  };

  it("a send undone in its countdown stays a draft when its drain wakes, by Cancel or by its key stopping", async () => {
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);
    await campaigns.cancelCampaign(admin, id);
    await campaigns.drainCampaign(id);
    expect(await campaignRow(id), "never 'sent' to nobody").toMatchObject({ status: "draft", sentAt: null });

    await campaigns.sendCampaign(admin, id);
    const k = await keyFor(id);
    await keys.setApiKeyPaused(admin, k.id, true);
    await campaigns.drainCampaign(id);
    expect(await campaignRow(id)).toMatchObject({ status: "draft", sentAt: null });
    expect(await recipientStatuses(id)).toEqual({});
    expect(sends).toBe(0);
  });

  /** Six people, sending at five a second, with `stop` run as the second message leaves. */
  async function stoppedMidSend(stop: (id: string, keyId: string) => Promise<unknown>): Promise<string> {
    accountRate = 5;
    const id = await draftFor(6);
    await campaigns.sendCampaign(admin, id);
    const k = await keyFor(id);
    await campaigns.startCampaignNow(admin, id);
    let seen = 0;
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.endsWith("/v2/email/account")) {
        seen += 1;
        if (seen === 2) await stop(id, k.id);
      }
      return stub(input as RequestInfo, init);
    }) as typeof globalThis.fetch;
    await campaigns.drainCampaign(id, { clock: quickClock() });
    globalThis.fetch = stub;
    return id;
  }

  it("a key's send paused with its key mid-send: resumed, nobody gets two", { timeout: 20_000 }, async () => {
    const id = await stoppedMidSend((_, keyId) => keys.setApiKeyPaused(admin, keyId, true));
    expect((await campaignRow(id)).status).toBe("paused");
    const statuses = await recipientStatuses(id);
    expect(statuses.queued).toBeGreaterThan(0);
    expect((statuses.sent ?? 0) + (statuses.queued ?? 0)).toBe(6);

    await campaigns.resumeCampaign(admin, id);
    await campaigns.drainCampaign(id, { clock: quickClock() });
    expect(await recipientStatuses(id)).toEqual({ sent: 6 });
    expect(sends, "one message each").toBe(6);
    expect((await campaignRow(id)).status).toBe("sent");
  });

  it("a key expiring mid-send pauses its send between messages", { timeout: 20_000 }, async () => {
    const id = await stoppedMidSend((_, keyId) => db.update(schema.apiKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiKeys.id, keyId)));
    expect((await campaignRow(id)).status).toBe("paused");
    expect((await recipientStatuses(id)).queued).toBeGreaterThan(0);
  });

  // ── What the office's widget reads ─────────────────────────────────────────

  it("activeSends reports a countdown, and the counts a progress bar needs", async () => {
    const id = await draftFor(5);
    await campaigns.sendCampaign(admin, id);

    const [live] = await campaigns.activeSends(admin);
    expect(live).toBeDefined();
    expect(live!).toMatchObject({ id, subject: "Hello", status: "starting", total: 5, sent: 0, failed: 0, queued: 5, cancelled: 0 });
    expect(live!.sendsAt).not.toBeNull();
    // No drain is running in this process, so there is no rate to report — and
    // saying so is more honest than a number left over from a finished send.
    expect(live!.ratePerSec).toBeNull();
  });
});
