import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The inbound half is what makes this integration SAFE: an unsubscribe made inside
// Mailchimp must land in Harbour's own consent record, or the two systems drift and
// Harbour eventually emails someone who opted out. These pin that, and the two
// refusals that stop the webhook doing damage.
describe.skipIf(!hasDb)("mailchimp extension (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let sync: typeof import("../../src/services/mailchimp-sync.js");
  let ext: typeof import("../../src/services/extensions.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    sync = await import("../../src/services/mailchimp-sync.js");
    ext = await import("../../src/services/extensions.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // extension_settings.updated_by is a real FK, so the acting admin must exist.
    await db.insert(schema.members).values({ id: admin.id, email: "ext-admin@example.com", firstName: "Ext", lastName: "Admin" });
  });

  const aMember = async (email: string, optIn = true) => {
    // Opted out means a recorded no; somebody never asked has no date (`NEVER_ASKED`).
    const [m] = await db.insert(schema.members).values({ email, firstName: "Test", lastName: "Person", marketingOptIn: optIn, unsubscribedAt: optIn ? null : new Date() }).returning();
    return m!;
  };

  // In a selected field Drizzle drops the table from a column, so a subquery
  // naming an outer one that way reads its own table's instead.
  it("names every outer column in full inside a selected subquery", async () => {
    const { newsletterSql } = await import("../../src/services/people-facets.js");
    for (const field of [sync.saidNoSql(), sync.yesForThisAddressSql(), sync.provedSql(admin.id), newsletterSql()]) {
      const query = db.select({ field }).from(schema.members).toSQL().sql;
      for (let from = query.indexOf("(select"); from !== -1; from = query.indexOf("(select", from + 1)) {
        let depth = 0;
        let to = from;
        do depth += query[to] === "(" ? 1 : query[to] === ")" ? -1 : 0;
        while (depth && ++to < query.length);
        expect(query.slice(from, to + 1)).not.toMatch(/(?<![.\w"])"\w+"(?!\.)/);
      }
    }
  });

  it("an unsubscribe in Mailchimp opts them out of the NEWSLETTER, not everything", async () => {
    const m = await aMember("unsub@example.com");
    const res = await sync.applyMailchimpEvent({ type: "unsubscribe", data: { email: "unsub@example.com" } });
    expect(res.applied).toBe("unsubscribed-newsletter");

    const prefs = await import("../../src/services/email-prefs.js");
    const after = (await prefs.getMemberMarketing(admin, m.id))?.categories ?? null;
    expect(after).not.toBeNull();
    if (!after) return;
    expect(after.newsletter).toBe(false);
    // They left a newsletter — that is not a statement that they no longer want to
    // hear about events or announcements, so those must survive.
    expect(after.announcements).toBe(true);
    expect(after["event-reminders"]).toBe(true);

    // And the master switch stays ON — throwing it would discard consent they
    // never withdrew.
    const [row] = await db.select().from(schema.members).where(eq(schema.members.id, m.id));
    expect(row!.marketingOptIn).toBe(true);
  });

  it("a Mailchimp 'cleaned' address is suppressed, so Harbour's own sends skip it too", async () => {
    await aMember("bounced@example.com");
    const res = await sync.applyMailchimpEvent({ type: "cleaned", data: { email: "bounced@example.com", reason: "hard" } });
    expect(res.applied).toBe("suppressed");

    const rows = await db.select().from(schema.emailSuppressions).where(eq(schema.emailSuppressions.email, "bounced@example.com"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("bounce");
  });

  it("a Mailchimp 'subscribe' does NOT grant consent in Harbour", async () => {
    // Consent is granted in Harbour. A signup inside Mailchimp must never silently
    // flip our master switch on for someone who opted out with us.
    const m = await aMember("optedout@example.com", false);
    const res = await sync.applyMailchimpEvent({ type: "subscribe", data: { email: "optedout@example.com" } });
    expect(res.applied).toMatch(/^ignored:/);

    const [after] = await db.select().from(schema.members).where(eq(schema.members.id, m.id));
    expect(after!.marketingOptIn).toBe(false); // untouched
  });

  it("REFUSES to rewrite the sign-in email from a webhook, and flags it instead", async () => {
    // members.email IS the login. This endpoint is authenticated by a secret in the
    // URL (Mailchimp can't send custom headers), so following an email change would
    // let anyone holding that URL repoint a member's login at an address they
    // control and then use "forgot password" to take the account. It also inverts
    // the architecture: Mailchimp is a PROJECTION of Harbour, not an authority on
    // identity. So it records a note for staff and changes nothing.
    const m = await aMember("old@example.com");
    const res = await sync.applyMailchimpEvent({ type: "upemail", data: { old_email: "old@example.com", new_email: "new@example.com" } });
    expect(res.applied).toBe("flagged:email-change");

    const [after] = await db.select().from(schema.members).where(eq(schema.members.id, m.id));
    expect(after!.email).toBe("old@example.com"); // untouched

    const notes = await db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, m.id));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain("new@example.com");
    // The note has to say what to DO, and warn about the sync consequence.
    expect(notes[0]!.body).toMatch(/only ever changed here, by staff/i);
    expect(notes[0]!.body).toMatch(/two contacts/i);
  });

  it("ignores an event for an address we don't know", async () => {
    const res = await sync.applyMailchimpEvent({ type: "unsubscribe", data: { email: "stranger@example.com" } });
    expect(res.applied).toBe("ignored:unknown-email");
  });

  it("refuses to switch the extension on while its API key is missing", async () => {
    // Otherwise it would look enabled in the admin while doing nothing at all.
    //
    // Asserted on the REFUSAL, not on how the missing credential is named: that
    // wording depends on whether this box can store credentials at rest, which is
    // a process-wide env var another test file in the same worker may already have
    // set (`isolate` gives each file a fresh module registry, not a fresh
    // process.env). Both namings are pinned in extension-secrets.integration.test.ts,
    // which controls that variable deliberately. What belongs here is that a
    // missing key stops the switch, and that the API still reports it by name.
    await expect(ext.setExtensionEnabled(admin, "mailchimp", true)).rejects.toThrow(/must be set before Mailchimp can be turned on/);
    const status = await ext.extensionStatus("mailchimp");
    expect(status!.enabled).toBe(false);
    expect(status!.configured).toBe(false);
    expect(status!.missingEnv).toContain("MAILCHIMP_API_KEY");
  });

  it("stores non-secret settings, ignoring keys the registry doesn't declare", async () => {
    await ext.setExtensionSettings(admin, "mailchimp", { audienceId: "abc123", campaignsFrom: "2026-09-01", rogueField: "nope" });
    const cfg = await ext.extensionConfig("mailchimp");
    expect(cfg.audienceId).toBe("abc123");
    expect(cfg.campaignsFrom).toBe("2026-09-01");
    expect(cfg.rogueField).toBeUndefined();
  });

  it("the sync no-ops while the extension is off, rather than half-running", async () => {
    await aMember("someone@example.com");
    const res = await sync.syncMailchimpAudience();
    expect(res.skipped).toBe(true);
    expect(res.synced).toBe(0);
  });

  it("imports NO campaigns while the cut-over date is unset", async () => {
    // Campaign sends are recorded against members from cut-over onwards only.
    // An unset date is ambiguous, and the safe reading of an ambiguous boundary
    // is to import nothing — a skipped run shows up in the admin, whereas rows
    // written across the boundary have to be deleted by hand afterwards.
    // The key is captured at import time and the rest of this file needs it ABSENT,
    // so stub it and re-import just for this test. Without a working key the import
    // would bail at the dormant check and never reach the cut-over gate, and the
    // test would pass for entirely the wrong reason.
    vi.resetModules();
    // One dash only: the datacentre is `split("-")[1]`, so "a-b-us17" would parse as "b".
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    const live = await import("../../src/services/mailchimp-sync.js");

    await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "abc123" }, updatedBy: admin.id });

    const res = await live.importMailchimpCampaigns();
    expect(res.skipped).toBe(true);
    expect(res.campaigns).toBe(0);
    expect(res.rows).toBe(0);

    // And it says WHY, rather than looking like a quiet success. This assertion is
    // the point of the test: it proves we stopped at the cut-over gate specifically.
    const status = await ext.extensionStatus("mailchimp");
    expect(status!.lastError).toMatch(/cut-over date/i);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("a campaign imports once: a second run skips it before fetching its recipients", async () => {
    vi.resetModules();
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    const sent = { id: "mc-autumn", title: "Autumn bulletin", subject: "News and opportunities", sentAt: "2026-09-10T09:00:00Z" };
    const earlier = { id: "mc-summer", title: "Summer bulletin", subject: "Summer news", sentAt: "2026-08-01T09:00:00Z" };
    const campaignRecipients = vi.fn(async (_campaignId: string) => ({ ok: true as const, emails: ["Reader.One@example.com", "reader.two@example.com", "not-a-member@example.com"] }));
    vi.doMock("../../src/services/mailchimp.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/services/mailchimp.js")>()),
      listSentCampaigns: async () => ({ ok: true as const, campaigns: [sent, earlier] }),
      campaignRecipients,
    }));
    try {
      const live = await import("../../src/services/mailchimp-sync.js");
      await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "abc123", campaignsFrom: "2026-09-01" }, updatedBy: admin.id });
      const one = await aMember("reader.one@example.com");
      const two = await aMember("reader.two@example.com");

      const first = await live.importMailchimpCampaigns();
      expect(first).toEqual({ campaigns: 1, rows: 2, skipped: false });

      const second = await live.importMailchimpCampaigns();
      expect(second).toEqual({ campaigns: 0, rows: 0, skipped: false });
      // Only the post-cut-over campaign was ever fetched, and only by the first run.
      expect(campaignRecipients).toHaveBeenCalledTimes(1);
      expect(campaignRecipients).toHaveBeenCalledWith("mc-autumn");

      const imported = await db.select().from(schema.mailchimpCampaigns);
      expect(imported.map((r) => [r.id, r.recipientsImported])).toEqual([["mc-autumn", 2]]);
      const timeline = await db
        .select({ memberId: schema.memberCommunications.memberId, subject: schema.memberCommunications.subject })
        .from(schema.memberCommunications)
        .where(eq(schema.memberCommunications.externalRef, "mailchimp:mc-autumn"));
      expect(timeline.map((r) => r.memberId).sort()).toEqual([one.id, two.id].sort());
      expect(timeline.every((r) => r.subject === "News and opportunities")).toBe(true);
    } finally {
      vi.doUnmock("../../src/services/mailchimp.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("nightly opt-out reconciliation refuses any audience that isn't the LIVE one", async () => {
    // Consent truth only flows back from the live audience. The test audience holds
    // throwaway state — including a deliberately-unsubscribed contact for a real
    // person — so reconciling from it would write fiction into real consent records
    // the moment someone re-enabled the add-on for a demo.
    vi.resetModules();
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    const live = await import("../../src/services/mailchimp-sync.js");
    await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "db4666701c" }, updatedBy: admin.id });

    const res = await live.nightlyReconcileOptOuts();
    expect(res.skipped).toBe(true);
    expect(res.applied).toBe(0);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe("archiving the outbound audience", () => {
    const AUDIENCE = "offline-archive";
    const addressUrl = (email: string) => `https://us17.api.mailchimp.com/3.0/lists/${AUDIENCE}/members/${subscriberHash(email)}`;
    let subscriberHash: typeof import("../../src/services/mailchimp.js").subscriberHash;
    const provider = vi.fn(async (url: string, init: RequestInit) => providerResponse(url, init));
    function providerResponse(url: string, init: RequestInit): Response {
      if (!init.method && url.includes("/members?")) return Response.json({ members: [], total_items: 0 });
      if (!init.method && url.includes("/lists?")) return Response.json({ lists: [{ stats: { member_count: 0, unsubscribe_count: 0 } }], total_items: 1 });
      if (init.method === "PUT" || init.method === "PATCH") return Response.json({ status: "subscribed" });
      return new Response(null, { status: 204 });
    }
    const requests = (method: string) => provider.mock.calls.filter(([, init]) => init.method === method).map(([url]) => url);

    beforeEach(async () => {
      ({ subscriberHash } = await import("../../src/services/mailchimp.js"));
      vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
      provider.mockImplementation(async (url, init) => providerResponse(url, init));
      vi.stubGlobal("fetch", provider);
      await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: AUDIENCE }, updatedBy: admin.id });
    });

    afterEach(() => {
      provider.mockReset();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("spares an address that changes hands while the first candidate is being archived", async () => {
      const one = await aMember("opt-out-one@example.com", false);
      const two = await aMember("opt-out-two@example.com", false);
      const firstArchive = Promise.withResolvers<string>();
      const resume = Promise.withResolvers<void>();
      provider.mockImplementation(async (url, init) => {
        if (init.method === "DELETE") {
          firstArchive.resolve(url);
          await resume.promise;
        }
        return providerResponse(url, init);
      });

      const syncing = sync.syncMailchimpAudience();
      let firstUrl: string;
      try {
        firstUrl = await Promise.race([
          firstArchive.promise,
          syncing.then(() => { throw new Error("The sync finished before archiving its first candidate."); }),
        ]);
        expect([addressUrl(one.email), addressUrl(two.email)]).toContain(firstUrl);
        const other = firstUrl === addressUrl(one.email) ? two : one;
        await db.transaction(async (tx) => {
          await tx.update(schema.members).set({ email: "former-holder@example.com" }).where(eq(schema.members.id, other.id));
          await tx.insert(schema.members).values({ email: other.email, firstName: "New", lastName: "Holder", marketingOptIn: true });
        });
      } finally {
        resume.resolve();
        await syncing;
      }
      expect((await syncing).archived).toBe(1);
      expect(requests("DELETE")).toEqual([firstUrl]);
    });

    it("archives a suppressed address even when its holder opted in", async () => {
      const suppressed = await aMember("suppressed@example.com");
      await db.insert(schema.emailSuppressions).values({ email: suppressed.email, reason: "bounce" });

      const result = await sync.syncMailchimpAudience();
      expect(result).toMatchObject({ archived: 1, failed: 0, skipped: false });
      expect(requests("DELETE")).toEqual([addressUrl(suppressed.email)]);
      expect(requests("PUT")).not.toContain(addressUrl(suppressed.email));
    });

    it("spares a consenting holder across legacy casing and archives each subscriber hash at most once", async () => {
      await aMember("Shared@example.com", false);
      await aMember("shared@example.com");
      await aMember("Duplicate@example.com", false);
      await aMember("duplicate@example.com", false);

      const result = await sync.syncMailchimpAudience();
      expect(result).toMatchObject({ archived: 1, failed: 0, skipped: false });
      expect(requests("DELETE")).toEqual([addressUrl("duplicate@example.com")]);
    });

    it("pauses new additions at the account-wide peak, even with confirmation and later archives", async () => {
      await aMember("existing@example.com");
      await aMember("new@example.com");
      await aMember("opted-out@example.com", false);
      provider.mockImplementation(async (url, init) => {
        if (!init.method && url.includes("/members?")) return Response.json({ members: [
          { email_address: "existing@example.com", status: "unsubscribed" },
          { email_address: "opted-out@example.com", status: "subscribed" },
          { email_address: "ext-admin@example.com", status: "subscribed" },
        ], total_items: 3 });
        if (!init.method && url.includes("/lists?")) return Response.json({ lists: [
          { stats: { member_count: 2, unsubscribe_count: 1 } },
          { stats: { member_count: 1497, unsubscribe_count: 0 } },
        ], total_items: 2 });
        return providerResponse(url, init);
      });
      const notice = vi.spyOn(await import("../../src/services/staff-change-notice.js"), "sendStaffNotice").mockResolvedValue(true);
      try {
        const result = await sync.syncMailchimpAudience({ confirmedBulkAdd: true });
        expect(result).toMatchObject({ synced: 2, failed: 1, archived: 1, skipped: false });
        expect(requests("PUT")).toEqual([]);
        expect(requests("PATCH")).toEqual(expect.arrayContaining([addressUrl("existing@example.com"), addressUrl("ext-admin@example.com")]));
        expect(requests("DELETE")).toContain(addressUrl("opted-out@example.com"));
        expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain("additions paused");
        expect(notice).toHaveBeenCalledTimes(1);
      } finally {
        notice.mockRestore();
      }
    });

    it.each([
      ["archived", true],
      ["unsubscribed", false],
    ])("reads a 405 on archiving by the contact's status (%s)", async (status, ok) => {
      const { archiveMember } = await import("../../src/services/mailchimp.js");
      provider.mockImplementation(async (_url, init) => (init.method === "DELETE" ? new Response(null, { status: 405 }) : Response.json({ status })));

      expect((await archiveMember(AUDIENCE, "gone@example.com")).ok).toBe(ok);
    });

    it("fails closed for an individual addition and still archives an opt-out", async () => {
      const person = await aMember("new@example.com");
      const optedOut = await aMember("opted-out@example.com", false);
      provider.mockImplementation(async (url, init) => {
        if (!init.method && url.includes("/lists?")) return new Response(null, { status: 503 });
        return providerResponse(url, init);
      });
      const notice = vi.spyOn(await import("../../src/services/staff-change-notice.js"), "sendStaffNotice").mockResolvedValue(true);
      try {
        await sync.syncMailchimpMember(person.id);
        await sync.syncMailchimpMember(optedOut.id);
        expect(requests("PUT")).toEqual([]);
        expect(requests("DELETE")).toEqual([addressUrl(optedOut.email)]);
        expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain("additions paused");
        expect(notice).toHaveBeenCalledTimes(1);
      } finally {
        notice.mockRestore();
      }
    });

    it.each(["bulk", "individual"])("rechecks consent after reading the plan in the %s sync", async (kind) => {
      const person = await aMember("changes-during-read@example.com");
      provider.mockImplementation(async (url, init) => {
        if (!init.method && url.includes("/lists?")) {
          await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, person.id));
        }
        return providerResponse(url, init);
      });
      if (kind === "bulk") await sync.syncMailchimpAudience({ onlyEmails: [person.email] });
      else await sync.syncMailchimpMember(person.id);
      expect(requests("PUT")).not.toContain(addressUrl(person.email));
      expect(requests("PATCH")).not.toContain(addressUrl(person.email));
    });

    it("uses only PATCH when the audience membership cannot be read", async () => {
      const person = await aMember("unknown@example.com");
      provider.mockImplementation(async (url, init) => {
        if (!init.method && url.includes("/members?")) return new Response(null, { status: 503 });
        return providerResponse(url, init);
      });
      const notice = vi.spyOn(await import("../../src/services/staff-change-notice.js"), "sendStaffNotice").mockResolvedValue(true);
      try {
        await sync.syncMailchimpMember(person.id);
        expect(requests("PUT")).toEqual([]);
        expect(requests("PATCH")).toEqual([addressUrl(person.email)]);
        const patch = provider.mock.calls.find(([, init]) => init.method === "PATCH");
        expect(JSON.parse(String(patch?.[1].body))).not.toHaveProperty("status_if_new");
      } finally {
        notice.mockRestore();
      }
    });

    it.each([
      { onlyEmails: ["selected@example.com"] },
      { limit: 1 },
      { limit: 0 },
    ])("keeps archives out of a bounded sync (%j)", async (selection) => {
      await aMember("selected@example.com");
      await aMember("opted-out@example.com", false);
      await db.insert(schema.emailSuppressions).values({ email: "bounce@example.com", reason: "bounce" });

      const result = await sync.syncMailchimpAudience(selection);
      expect(result).toEqual({ synced: selection.limit === 0 ? 0 : 1, archived: 0, leftArchived: 0, failed: 0, skipped: false });
      expect(requests("DELETE")).toEqual([]);
    });
  });

  // Who is archived: only somebody who has said no. Each kind of record through
  // the nightly run, the one-person sync, the queued retry and the preview.
  describe("who is archived", () => {
    const AUDIENCE = "offline-refusals";
    const EMAIL = "them@example.com";
    let held: string[];
    let heldAs = "subscribed";
    let lastChanged: string | undefined;
    let unreadable = false;
    let contactUnreadable = false;
    // The hashes Mailchimp fails to archive while it takes the rest.
    let refusedOnly: string[] = [];
    const provider = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
      // As the real one: archived contacts are left out of the listing, and a PUT
      // or PATCH answers 200 with their status, unchanged.
      const listed = url.includes("status=archived") === (heldAs === "archived") ? held : [];
      if (!init.method && url.includes("/members?") && unreadable) return new Response(null, { status: 503 });
      if (init.method === "DELETE" && refusedOnly.some((hash) => url.endsWith(hash))) return new Response(null, { status: 503 });
      if (!init.method && url.includes("/members?")) return Response.json({ members: listed.map((email_address) => ({ email_address, status: heldAs, last_changed: lastChanged })), total_items: listed.length });
      if (init.method === "PUT" || init.method === "PATCH") {
        if ((JSON.parse(String(init.body)) as { status?: string }).status) return Response.json({ status: (heldAs = "subscribed") });
        const { subscriberHash } = await import("../../src/services/mailchimp.js");
        return Response.json({ status: held.some((email) => url.endsWith(subscriberHash(email))) ? heldAs : "subscribed" });
      }
      if (!init.method && url.includes("/lists?")) return Response.json({ lists: [{ stats: { member_count: 0, unsubscribe_count: 0 } }], total_items: 1 });
      if (!init.method && url.includes("/members/")) {
        const { subscriberHash } = await import("../../src/services/mailchimp.js");
        if (contactUnreadable) return new Response(null, { status: 503 });
        return held.some((email) => url.includes(subscriberHash(email))) ? Response.json({ status: heldAs, last_changed: lastChanged }) : new Response(null, { status: 404 });
      }
      if (!init.method) return Response.json({ name: "Test", stats: { member_count: held.length, unsubscribe_count: 0, cleaned_count: 0 } });
      return new Response(null, { status: 204 });
    });
    const archived = () => provider.mock.calls.filter(([, init]) => init.method === "DELETE").length;

    beforeEach(async () => {
      held = [EMAIL];
      heldAs = "subscribed";
      lastChanged = undefined;
      unreadable = false;
      contactUnreadable = false;
      refusedOnly = [];
      provider.mockClear();
      vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
      vi.stubGlobal("fetch", provider);
      await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: AUDIENCE }, updatedBy: admin.id });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    type Row = Partial<typeof import("../../src/db/schema/index.js").members.$inferInsert>;
    const record = async (row: Row) => {
      const [m] = await db.insert(schema.members).values({ email: EMAIL, firstName: "Test", lastName: "Person", marketingOptIn: false, ...row }).returning();
      return m!;
    };
    const newsletterOff = (memberId: string) => db.insert(schema.memberEmailPrefs).values({ memberId, category: "newsletter" });

    const outcome = async (id: string) => {
      const preview = await sync.previewMailchimpSync();
      expect(preview.ok).toBe(true);
      await sync.syncMailchimpAudience();
      const nightly = archived();
      provider.mockClear();
      await sync.syncMailchimpMember(id);
      const single = archived();
      provider.mockClear();
      await sync.retryMailchimpArchive(EMAIL, false);
      return { preview: preview.ok ? preview.preview.wouldArchive : -1, nightly, single, retry: archived() };
    };
    const gone = { preview: 1, nightly: 1, single: 1, retry: 1 };
    const kept = { preview: 0, nightly: 0, single: 0, retry: 0 };

    it.each<[string, Row]>([
      ["a recorded unsubscribe", { unsubscribedAt: new Date() }],
      ["an archived record", { filingState: "archived" }],
    ])("%s is archived", async (_kind, row) => {
      expect(await outcome((await record(row)).id)).toEqual(gone);
    });

    it.each([true, false])("Newsletter off (marketing on: %s) is archived", async (marketingOptIn) => {
      const m = await record({ marketingOptIn });
      await newsletterOff(m.id);
      expect(await outcome(m.id)).toEqual(gone);
    });

    it.each(["bounce", "complaint", "manual"] as const)("an address on the failed list (%s) is archived, whatever its record says", async (reason) => {
      const m = await record({ marketingOptIn: true });
      await db.insert(schema.emailSuppressions).values({ email: EMAIL, reason });
      expect(await outcome(m.id)).toEqual(gone);
    });

    it.each<[string, Row]>([
      ["a contact staff added, a speaker or an event booker", { filingState: "contact" }],
      ["a member never asked", { filingState: "member" }],
      ["an imported person the old site held no answer for", { marketingOptInSource: "import:wordpress:no-consent-record" }],
      ["a tick from a join never paid for", { marketingOptIn: true, marketingOptInSource: "join:unproven" }],
    ])("%s stays", async (_kind, row) => {
      expect(await outcome((await record(row)).id)).toEqual(kept);
    });

    it("archives nobody past the limit, says so, and does it when a person confirms", async () => {
      const count = sync.MAX_UNCONFIRMED_ARCHIVES + 1;
      const emails = Array.from({ length: count }, (_, i) => `refuser-${i}@example.com`);
      await db.insert(schema.members).values(emails.map((email) => ({ email, firstName: "Said", lastName: "No", marketingOptIn: false, unsubscribedAt: new Date() })));
      held = emails;

      const result = await sync.syncMailchimpAudience();
      expect(result.archived).toBe(0);
      expect(archived()).toBe(0);
      expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain(`would archive ${count} Mailchimp contacts`);

      expect((await sync.syncMailchimpAudience({ confirmedBulkArchive: true })).archived).toBe(count);
      // Once archived they no longer count, however many Mailchimp still lists.
      heldAs = "archived";
      expect((await sync.syncMailchimpAudience()).archived).toBe(count);
    });

    const refusers = (from: number, n: number) => Array.from({ length: n }, (_, i) => `refuser-${from + i}@example.com`);
    const join = (emails: string[]) => db.insert(schema.members).values(emails.map((email) => ({ email, firstName: "Said", lastName: "No", marketingOptIn: false, unsubscribedAt: new Date() })));
    const storedList = async () => (await db.select().from(schema.extensionSettings).where(eq(schema.extensionSettings.key, "mailchimp")))[0]!.heldArchive;
    /** One more than the limit said no, and a run stopped and listed them. */
    const stopped = async () => {
      held = refusers(0, sync.MAX_UNCONFIRMED_ARCHIVES + 1);
      await join(held);
      await shuffle();
      await sync.syncMailchimpAudience();
      return (await sync.heldArchive())!;
    };

    /** The database promises no order: rewriting a row moves it, as freed space
     *  does to a new one. */
    const shuffle = () => db.update(schema.members).set({ firstName: "Said" }).where(eq(schema.members.email, held[25]!));
    const inAnyOrder = (emails: string[]) => [...emails].sort();

    it("archives the confirmed contacts, and stops again for anyone more", async () => {
      const count = sync.MAX_UNCONFIRMED_ARCHIVES + 1;
      const first = await stopped();
      expect(first.contacts).toHaveLength(count);
      expect(first.contacts[0]!.name).toBe("Said No");

      for (const actor of [{ ...admin, role: "staff" as const, roles: [] }, { ...admin, viaKey: { id: "k", name: "Agent", grants: {} } }]) {
        await expect(sync.confirmHeldArchive(actor as never, first.at)).rejects.toMatchObject({ code: "forbidden" });
      }
      await sync.confirmHeldArchive(admin as never, first.at);
      expect(await sync.heldArchive()).toBeNull();

      // One more said no before the sync ran.
      const late = refusers(count, 1);
      held = [...held, ...late];
      await join(late);
      const { subscriberHash } = await import("../../src/services/mailchimp.js");
      const sent = (email: string) => provider.mock.calls.some(([url, init]) => init.method === "DELETE" && url.endsWith(subscriberHash(email)));
      expect((await sync.syncMailchimpAudience()).archived).toBe(count);
      expect(sent(late[0]!)).toBe(false);
      const second = (await sync.heldArchive())!;
      expect(second.contacts.map((c) => c.email)).toEqual(late);
      expect(await sync.heldArchiveCount()).toBe(1);
      await expect(sync.confirmHeldArchive(admin as never, first.at)).rejects.toMatchObject({ code: "invalid" });

      await sync.confirmHeldArchive(admin as never, second.at);
      held = late;
      expect((await sync.syncMailchimpAudience()).failed).toBe(0);
      expect(sent(late[0]!)).toBe(true);
      expect(await storedList()).toBeNull();
      const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "extension.bulk_archive_confirmed"));
      expect(entry).toBeDefined();
    });

    it("keeps a yes to the audience it was given for", async () => {
      await sync.confirmHeldArchive(admin as never, (await stopped()).at);
      // Changed behind the settings screen, which would have dropped the list.
      await db.update(schema.extensionSettings).set({ settings: { audienceId: "another-audience" } }).where(eq(schema.extensionSettings.key, "mailchimp"));

      expect((await sync.syncMailchimpAudience()).archived).toBe(0);
      expect(archived()).toBe(0);
      expect((await sync.heldArchive())!.contacts).toHaveLength(held.length);
    });

    it("shows and confirms no list made for another audience", async () => {
      const { at } = await stopped();
      await db.update(schema.extensionSettings).set({ settings: { audienceId: "another-audience" } }).where(eq(schema.extensionSettings.key, "mailchimp"));
      expect(await sync.heldArchive()).toBeNull();
      expect(await sync.heldArchiveCount()).toBe(0);
      await expect(sync.confirmHeldArchive(admin as never, at)).rejects.toMatchObject({ code: "invalid" });
    });

    it("drops the list when the add-on goes off or its audience changes, and not for another setting", async () => {
      await stopped();
      await ext.setExtensionSettings(admin as never, "mailchimp", { audienceId: AUDIENCE });
      expect(await storedList()).not.toBeNull();
      await ext.setExtensionSettings(admin as never, "mailchimp", { audienceId: "another-audience" });
      expect(await storedList()).toBeNull();

      await sync.syncMailchimpAudience();
      expect(await storedList()).not.toBeNull();
      await ext.setExtensionEnabled(admin as never, "mailchimp", false);
      expect(await storedList()).toBeNull();
    });

    it("takes an erased person's address out of the list", async () => {
      await stopped();
      const [gone] = await db.select().from(schema.members).where(eq(schema.members.email, held[0]!));
      const { eraseMember } = await import("../../src/services/member-erase.js");
      expect(await eraseMember(admin as never, gone!.id, "Said No")).toMatchObject({ ok: true });
      expect(inAnyOrder((await storedList())!.emails)).toEqual(inAnyOrder(held.slice(1)));
    });

    it.each(["all", "one"] as const)("keeps the yes for contacts Mailchimp failed to archive: %s of them", async (which) => {
      await sync.confirmHeldArchive(admin as never, (await stopped()).at);
      const queued = vi.spyOn(await import("../../src/services/jobs.js"), "enqueueMailchimpArchiveCheck").mockResolvedValue(undefined);
      const { subscriberHash } = await import("../../src/services/mailchimp.js");
      const failing = which === "all" ? held : held.slice(1, 2);
      refusedOnly = failing.map((email) => subscriberHash(email));
      const all = held.length;
      expect(await sync.syncMailchimpAudience()).toMatchObject({ archived: all - failing.length, failed: failing.length });
      const stored = (await storedList())!;
      expect([stored.confirmed, inAnyOrder(stored.emails)]).toEqual([true, inAnyOrder(failing)]);

      refusedOnly = [];
      held = failing;
      expect(await sync.syncMailchimpAudience()).toMatchObject({ archived: all, failed: 0 });
      expect(await storedList()).toBeNull();
      queued.mockRestore();
    });

    it("lists and archives nobody when Mailchimp's own list can't be read", async () => {
      held = refusers(0, sync.MAX_UNCONFIRMED_ARCHIVES + 1);
      await join(held);
      unreadable = true;
      await sync.syncMailchimpAudience();
      expect(archived()).toBe(0);
      expect(await storedList()).toBeNull();
      expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain("Couldn’t read the Mailchimp list, so nobody was archived.");
    });

    it("refuses a sync from anyone but a superadmin", async () => {
      const queued = vi.spyOn(await import("../../src/services/jobs.js"), "enqueueMailchimpSync").mockResolvedValue(undefined as never);
      const { PATCH } = await import("../../src/pages/api/extensions/[key].js");
      const as = async (actor: unknown) =>
        (await PATCH({ params: { key: "mailchimp" }, locals: { actor }, request: new Request("https://h.test/", { method: "PATCH", body: JSON.stringify({ action: "sync" }) }) } as never)).status;
      expect(await as({ id: admin.id, role: "member" })).toBe(403);
      expect(await as({ id: admin.id, role: "staff", roles: ["events"] })).toBe(403);
      expect(queued).not.toHaveBeenCalled();
      expect(await as(admin)).toBeLessThan(300);
      expect(queued).toHaveBeenCalledOnce();
      queued.mockRestore();
    });

    const NOON = "2026-12-01T12:00:00+00:00";
    it.each<[string, string | undefined, string | null, boolean]>([
      ["a yes after the unsubscribe stands", NOON, "2026-12-01T12:00:01Z", true],
      ["a yes before the unsubscribe does not", NOON, "2026-12-01T11:59:59Z", false],
      ["a yes with no date, as an imported one, does not", NOON, null, false],
      ["nor does any yes when Mailchimp gives no date", undefined, "2026-12-01T12:00:01Z", false],
    ])("unsubscribed in Mailchimp: %s", async (_name, changed, yes, stands) => {
      const m = await record({ marketingOptIn: true, newsletterOptInAt: yes ? new Date(yes) : null });
      heldAs = "unsubscribed";
      lastChanged = changed;
      await sync.reconcileMailchimpOptOuts(AUDIENCE, { commit: true });
      expect(await db.select().from(schema.memberEmailPrefs)).toHaveLength(stands ? 0 : 1);
      if (!stands) return;

      // A write would move the contact's last change past their yes.
      provider.mockClear();
      await sync.syncMailchimpAudience();
      await sync.syncMailchimpMember(m.id);
      const { subscriberHash } = await import("../../src/services/mailchimp.js");
      expect(provider.mock.calls.filter(([url, init]) => init.method && url.includes(subscriberHash(EMAIL)))).toEqual([]);
      expect(await db.select().from(schema.memberEmailPrefs)).toHaveLength(0);
    });

    const pulled = async () => {
      heldAs = "unsubscribed";
      lastChanged = "2026-12-01T12:00:00+00:00";
      await sync.reconcileMailchimpOptOuts(AUDIENCE, { commit: true });
      return db.select().from(schema.memberEmailPrefs);
    };

    it("a yes given at another address does not beat an unsubscribe: the address was changed", async () => {
      const m = await record({ email: "old@example.com", marketingOptIn: true, newsletterOptInAt: new Date("2026-12-02T00:00:00Z") });
      const { updateMember } = await import("../../src/services/members-update.js");
      await updateMember(admin, m.id, { email: EMAIL });
      expect(await pulled()).toHaveLength(1);
    });

    it("a yes given at another address does not beat an unsubscribe: a merge carried it", async () => {
      const kept = await record({ marketingOptIn: true });
      const other = await record({ email: "other@example.com", marketingOptIn: true, newsletterOptInAt: new Date("2026-12-02T00:00:00Z") });
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(admin, kept.id, other.id);
      expect(await pulled()).toHaveLength(1);
    });

    it.each([
      ["whose own status says the yes stands", false],
      ["whose status cannot be read either", true],
    ])("writes nothing, when the list can't be read, to a contact %s", async (_name, alsoContact) => {
      const m = await record({ marketingOptIn: true, newsletterOptInAt: new Date("2026-12-02T00:00:00Z") });
      heldAs = "unsubscribed";
      lastChanged = "2026-12-01T12:00:00+00:00";
      unreadable = true;
      contactUnreadable = alsoContact;
      await sync.syncMailchimpAudience();
      await sync.syncMailchimpMember(m.id);
      const { subscriberHash } = await import("../../src/services/mailchimp.js");
      expect(provider.mock.calls.filter(([url, init]) => init.method && url.includes(subscriberHash(EMAIL)))).toEqual([]);
    });

    it("leaves the monthly job's archives to the sweep", async () => {
      const [m] = await db.insert(schema.members).values({ email: EMAIL, firstName: "Test", lastName: "Person", marketingOptIn: true }).returning();
      const { archiveMemberSystem } = await import("../../src/services/member-archive.js");
      expect(await archiveMemberSystem(m!.id, { reason: "Lapsed" })).toEqual({ ok: true });
      expect(archived()).toBe(0);

      expect((await sync.syncMailchimpAudience()).archived).toBe(1);
      expect(archived()).toBe(1);
    });

    it("leaves what the nightly import brings in to the sweep, so the limit counts it", async () => {
      heldAs = "unsubscribed";
      await db.insert(schema.members).values({ email: EMAIL, firstName: "Test", lastName: "Person", marketingOptIn: true });
      await sync.reconcileMailchimpOptOuts(AUDIENCE, { commit: true });
      expect(await db.select().from(schema.memberEmailPrefs)).toHaveLength(1);
      expect(archived()).toBe(0);
    });

    it("turning only Newsletter off archives at once, and turning it back on puts them back", async () => {
      const m = await record({ marketingOptIn: true });
      const prefs = await import("../../src/services/email-prefs.js");
      const actor = { id: m.id, role: "member" as const };
      await prefs.setOwnMarketing(actor, true, { announcements: true });
      expect(archived()).toBe(1);
      held = [EMAIL];
      heldAs = "archived";
      provider.mockClear();
      expect((await sync.syncMailchimpAudience()).synced).toBe(1); // the acting admin only

      provider.mockClear();
      await prefs.setOwnMarketing(actor, true, { newsletter: true, announcements: true });
      expect(await sync.syncMailchimpAudience()).toMatchObject({ synced: 2, leftArchived: 0, failed: 0 });
    });
  });

  describe("the public forms", () => {
    it("turns Newsletter back on once the newsletter form is confirmed", async () => {
      const list = await import("../../src/services/mailing-list.js");
      const { sealSignup } = await import("../../src/services/unsubscribe.js");
      const prefs = await import("../../src/services/email-prefs.js");
      const m = await aMember("again@example.com");
      await db.insert(schema.memberEmailPrefs).values({ memberId: m.id, category: "newsletter" });
      expect(await list.isOnMailingList(m.id)).toBe(true);

      const token = sealSignup({ email: m.email, firstName: "Test", lastName: "Person", source: "mailing-list:home" });
      expect(await list.confirmMailingListSignup(token)).toEqual({ ok: true });
      expect((await prefs.getMemberMarketing(admin, m.id))?.categories.newsletter).toBe(true);
    });

    it("dates the yes of somebody already on the list who confirms the form", async () => {
      const m = await aMember("already@example.com");
      const list = await import("../../src/services/mailing-list.js");
      const { sealSignup } = await import("../../src/services/unsubscribe.js");
      expect(await list.confirmMailingListSignup(sealSignup({ email: m.email, firstName: "Test", lastName: "Person", source: "mailing-list:home" }))).toEqual({ ok: true });
      const [after] = await db.select().from(schema.members).where(eq(schema.members.id, m.id));
      expect(after!.newsletterOptInAt).not.toBeNull();
    });

    it("takes the newsletter form as the answer of somebody whose join was never paid", async () => {
      const list = await import("../../src/services/mailing-list.js");
      const { sealSignup } = await import("../../src/services/unsubscribe.js");
      const [m] = await db.insert(schema.members).values({ email: "unpaid@example.com", firstName: "Test", lastName: "Person", marketingOptIn: true, marketingOptInSource: "join:unproven" }).returning();
      expect(await list.confirmMailingListSignup(sealSignup({ email: m!.email, firstName: "Test", lastName: "Person", source: "mailing-list:home" }))).toEqual({ ok: true });
      const [after] = await db.select().from(schema.members).where(eq(schema.members.id, m!.id));
      expect(after!.marketingOptInSource).toBe("mailing-list:home");
    });

    it.each([
      ["a box left empty is a no", false, {}, false, true],
      ["a tick is consent", true, {}, true, false],
      ["an empty box leaves a yes alone", false, { marketingOptIn: true }, true, false],
      ["a tick leaves a no alone", true, { unsubscribedAt: new Date(0) }, false, true],
    ] as const)("for somebody already on file, %s", async (_name, ticked, before, optIn, refused) => {
      const prefs = await import("../../src/services/email-prefs.js");
      const [m] = await db.insert(schema.members).values({ email: "on-file@example.com", firstName: "On", lastName: "File", marketingOptIn: false, ...before }).returning();
      await prefs.setJoinMarketing(m!.id, ticked, new Date());
      const [after] = await db.select().from(schema.members).where(eq(schema.members.id, m!.id));
      expect([after!.marketingOptIn, after!.unsubscribedAt !== null]).toEqual([optIn, refused]);
    });
  });

  // A save must not wait for a nightly run that holds the addition lock, and the
  // run must not undo an opt-out, whichever write reaches Mailchimp last.
  describe("saving preferences during a nightly run", () => {
    const AUDIENCE = "offline-held";
    let prefs: typeof import("../../src/services/email-prefs.js");
    let subscriberHash: typeof import("../../src/services/mailchimp.js").subscriberHash;
    /** Address → status, as Mailchimp would hold it. */
    const audience = new Map<string, "subscribed" | "archived">();
    const emails = new Map<string, string>();
    // Holds the next PUT, unapplied, until released: the run is mid-write and
    // still has the lock.
    let holding = false;
    // Mailchimp takes the next PUT but the call reports failure, as on a timeout;
    // and Mailchimp refuses every archive.
    let putTimesOut = false;
    let archiveFails = false;
    let queued: { mockRestore(): void };
    let held: PromiseWithResolvers<void>;
    let release: PromiseWithResolvers<void>;

    const provider = async (url: string, init: RequestInit): Promise<Response> => {
      if (!init.method && url.includes("/members?")) {
        const list = [...audience].filter(([, status]) => status === "subscribed").map(([email_address, status]) => ({ email_address, status }));
        return Response.json({ members: list, total_items: list.length });
      }
      if (!init.method) return Response.json({ lists: [{ stats: { member_count: 0, unsubscribe_count: 0 } }], total_items: 1 });
      const email = emails.get(url.split("/members/")[1]!.split("/")[0]!)!;
      if (init.method === "PUT") {
        if (holding) {
          holding = false;
          held.resolve();
          await release.promise;
        }
        // The worst case: a PUT that lands after an archive puts the contact back.
        audience.set(email, "subscribed");
        if (putTimesOut) return new Response(null, { status: 504 });
      }
      if (init.method === "DELETE") {
        if (archiveFails) return new Response(null, { status: 503 });
        audience.set(email, "archived");
      }
      if (init.method === "PUT" || init.method === "PATCH") return Response.json({ status: audience.get(email) });
      return new Response(null, { status: 204 });
    };
    const person = async (email: string) => {
      emails.set(subscriberHash(email), email);
      return aMember(email);
    };
    /** Start a run and stop it inside its first write. */
    const runHeld = async () => {
      holding = true;
      const running = sync.syncMailchimpAudience();
      await Promise.race([held.promise, running.then(() => { throw new Error("The run finished without writing."); })]);
      return { running };
    };

    beforeEach(async () => {
      ({ subscriberHash } = await import("../../src/services/mailchimp.js"));
      prefs = await import("../../src/services/email-prefs.js");
      audience.clear();
      emails.clear();
      holding = false;
      putTimesOut = false;
      archiveFails = false;
      queued = vi.spyOn(await import("../../src/services/jobs.js"), "enqueueMailchimpArchiveCheck").mockResolvedValue(undefined);
      held = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
      vi.stubGlobal("fetch", provider);
      await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: AUDIENCE }, updatedBy: admin.id });
      // The acting admin stays out of the run, so its first write is the test's.
      await db.update(schema.members).set({ marketingOptIn: false, unsubscribedAt: new Date() }).where(eq(schema.members.id, admin.id));
    });

    afterEach(() => {
      release.resolve();
      queued.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    const saves = [
      ["the email's preferences link", (id: string, optIn: boolean) => prefs.setMarketingByMember(id, optIn, { newsletter: true })],
      ["the signed-in account page", (id: string, optIn: boolean) => prefs.setOwnMarketing({ id, role: "member" }, optIn, { newsletter: true })],
    ] as const;

    it.each(saves)("a full opt-out from %s while the run is writing them is archived at once, and stays archived", async (_route, save) => {
      const m = await person("in-flight@example.com");
      const { running } = await runHeld();

      await save(m.id, false);
      expect(audience.get(m.email)).toBe("archived");

      release.resolve();
      await running;
      expect(audience.get(m.email)).toBe("archived");
    });

    it.each(saves)("a full opt-out from %s after the run has finished is archived", async (_route, save) => {
      const m = await person("afterwards@example.com");
      await sync.syncMailchimpAudience();
      expect(audience.get(m.email)).toBe("subscribed");

      await save(m.id, false);
      expect(audience.get(m.email)).toBe("archived");
    });

    it.each(saves)("a save from %s that stays opted in returns while the run holds the lock", async (_route, save) => {
      const m = await person("still-in@example.com");
      const { running } = await runHeld();

      // Waiting on the lock here would time the test out: the release is below.
      await save(m.id, true);

      release.resolve();
      await running;
      // The deferred write follows the run through the same queue.
      await sync.syncMailchimpMember(m.id);
      expect(audience.get(m.email)).toBe("subscribed");
    });

    it("an opt-out while a deferred add is in flight holds, even when the add reports failure", async () => {
      const m = await person("deferred@example.com");
      const other = await person("behind-in-the-queue@example.com");
      holding = true;
      putTimesOut = true;

      await prefs.setMarketingByMember(m.id, true, { newsletter: true });
      await held.promise;
      // Queued before the write, so a restart from here still rechecks.
      expect(queued).toHaveBeenCalledWith(m.email);
      await prefs.setMarketingByMember(m.id, false, {});
      expect(audience.get(m.email)).toBe("archived");

      release.resolve();
      // Takes the lock after the deferred add has finished.
      await sync.syncMailchimpMember(other.id);
      expect(audience.get(m.email)).toBe("archived");
    });

    it("an archive Mailchimp refuses is queued, retried, and recorded when the tries run out", async () => {
      const m = await person("refused@example.com");
      audience.set(m.email, "subscribed");
      archiveFails = true;

      await prefs.setMarketingByMember(m.id, false, {});
      expect(queued).toHaveBeenCalledWith(m.email);

      await expect(sync.retryMailchimpArchive(m.email, false)).rejects.toThrow();
      expect((await ext.extensionStatus("mailchimp"))?.lastError).toBeFalsy();
      await expect(sync.retryMailchimpArchive(m.email, true)).rejects.toThrow();
      expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain("opt-out has not reached Mailchimp");

      archiveFails = false;
      await sync.retryMailchimpArchive(m.email, false);
      expect(audience.get(m.email)).toBe("archived");
    });

    it("a queued archive still happens once nobody holds the address, as after a change or an erasure", async () => {
      const m = await person("before-the-change@example.com");
      audience.set(m.email, "subscribed");
      await db.update(schema.members).set({ marketingOptIn: false, email: "after-the-change@example.com" }).where(eq(schema.members.id, m.id));

      await sync.retryMailchimpArchive(m.email, false);
      expect(audience.get(m.email)).toBe("archived");
    });

    it("a queued archive leaves an address a consenting person holds", async () => {
      const m = await person("came-back@example.com");
      audience.set(m.email, "subscribed");

      await sync.retryMailchimpArchive(m.email, false);
      expect(audience.get(m.email)).toBe("subscribed");
    });

    it("a nightly run whose opt-outs Mailchimp refuses counts them and says so", async () => {
      emails.set(subscriberHash("ext-admin@example.com"), "ext-admin@example.com");
      const m = await person("still-there@example.com");
      await db.update(schema.members).set({ marketingOptIn: false, unsubscribedAt: new Date() }).where(eq(schema.members.id, m.id));
      archiveFails = true;

      const result = await sync.syncMailchimpAudience();
      // The acting admin is opted out too.
      expect(result).toMatchObject({ archived: 0, failed: 2 });
      expect((await ext.extensionStatus("mailchimp"))?.lastError).toContain("2 opt-outs did not reach Mailchimp");
    });

    it("a run refused for adding too many contacts sends recorded refusals, and nobody never asked", async () => {
      emails.set(subscriberHash("ext-admin@example.com"), "ext-admin@example.com");
      const out = await person("leaving@example.com");
      const unasked = await person("never-asked@example.com");
      for (const m of [out, unasked]) audience.set(m.email, "subscribed");
      await db.update(schema.members).set({ marketingOptIn: false, unsubscribedAt: new Date() }).where(eq(schema.members.id, out.id));
      await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, unasked.id));
      await db.insert(schema.members).values(Array.from({ length: 101 }, (_, i) => ({ email: `bulk-${i}@example.com`, firstName: "Bulk", lastName: "Add", marketingOptIn: true })));

      const result = await sync.syncMailchimpAudience();
      // The acting admin has said no too.
      expect(result).toMatchObject({ synced: 0, archived: 2, skipped: true });
      expect(audience.get(out.email)).toBe("archived");
      expect(audience.get(unasked.email)).toBe("subscribed");
    });

    it("an opt-out saved before the run reaches somebody keeps them out", async () => {
      const both = [await person("first@example.com"), await person("second@example.com")];
      const { running } = await runHeld();

      // The run is mid-write on one of them and has not reached the other.
      for (const m of both) await prefs.setMarketingByMember(m.id, false, {});

      release.resolve();
      await running;
      for (const m of both) expect(audience.get(m.email)).toBe("archived");
    });
  });

  // A hard rule: only production writes to the office's working list. Enforced in
  // code, not just documented, because a doc line is too easy to miss mid-task.
  //
  // Each case switches the add-on ON, pointed at the live audience, with a working
  // key and the API client mocked, so the ONLY thing between the sync and a write
  // is the guard. Arranged any thinner (the add-on off, say), the sync no-ops for
  // its own reasons and a refusal case passes with the guard deleted.
  describe("the live audience", () => {
    const LIVE = "0447d7df88";

    async function armedSync(harbourEnv: string | undefined) {
      vi.resetModules();
      vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
      vi.stubEnv("HARBOUR_ENV", harbourEnv);
      const upsertMember = vi.fn(async (_audienceId: string, _m: { email: string }) => ({ ok: true as const, status: "subscribed" }));
      vi.doMock("../../src/services/mailchimp.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("../../src/services/mailchimp.js")>()),
        upsertMember,
        contactStatus: vi.fn(async () => ({ ok: true as const, status: null })),
        setMemberTags: vi.fn(async () => ({ ok: true as const })),
        archiveMember: vi.fn(async () => ({ ok: true as const })),
        listAudienceEmails: vi.fn(async () => ({ ok: true as const, contacts: [], total: 0 })),
        accountBillableContacts: vi.fn(async () => ({ ok: true as const, billable: 0, audiences: 1 })),
      }));
      const live = await import("../../src/services/mailchimp-sync.js");
      await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: LIVE }, updatedBy: admin.id });
      return { live, upsertMember };
    }

    afterEach(() => {
      vi.doUnmock("../../src/services/mailchimp.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    it("is the real audience id", () => {
      expect(sync.LIVE_AUDIENCE_ID).toBe(LIVE);
    });

    it.each([
      ["the committee beta", "preview"],
      ["HARBOUR_ENV unset", undefined],
      ["a developer's machine", "development"],
    ])("REFUSES the nightly sync and the per-member update on %s", async (_where, harbourEnv) => {
      const m = await aMember("live-guard@example.com");
      const { live, upsertMember } = await armedSync(harbourEnv);

      const res = await live.syncMailchimpAudience();
      expect(res).toEqual({ synced: 0, archived: 0, leftArchived: 0, failed: 0, skipped: true });
      // And it says why, so the admin shows a refusal rather than a quiet success.
      expect((await ext.extensionStatus("mailchimp"))!.lastError).toMatch(/only production writes to the live Mailchimp audience/);

      await live.syncMailchimpMember(m.id);
      expect(upsertMember).not.toHaveBeenCalled();
    });

    it("off production, a run that passes confirmedLiveWrite deliberately still writes", async () => {
      await aMember("live-guard@example.com");
      const { live, upsertMember } = await armedSync("preview");

      const res = await live.syncMailchimpAudience({ confirmedLiveWrite: true });
      expect(res.skipped).toBe(false);
      expect(upsertMember).toHaveBeenCalledWith(LIVE, expect.objectContaining({ email: "live-guard@example.com" }));
    });

    it("ALLOWS the nightly sync and the per-member update in production, with no flag", async () => {
      const m = await aMember("live-guard@example.com");
      const { live, upsertMember } = await armedSync("production");

      const res = await live.syncMailchimpAudience();
      expect(res.skipped).toBe(false);
      expect(res.synced).toBeGreaterThanOrEqual(1);
      expect(upsertMember).toHaveBeenCalledWith(LIVE, expect.objectContaining({ email: "live-guard@example.com" }));

      upsertMember.mockClear();
      await live.syncMailchimpMember(m.id);
      expect(upsertMember).toHaveBeenCalledTimes(1);
      expect(upsertMember).toHaveBeenCalledWith(LIVE, expect.objectContaining({ email: "live-guard@example.com" }));
    });
  });
});
