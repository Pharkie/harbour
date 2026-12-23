import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const hasDb = await testDbAvailable();

// THE RECORD OF WHAT AGENTS CHANGE, AND UNDO (services/agent-record.ts,
// services/agent-undo.ts): every write a key makes is one row with the
// person's ask, read by the key's owner and a superadmin and nobody else; Undo
// puts it back through the same services, and is refused once the record has
// changed since, naming what changed.
describe.skipIf(!hasDb)("By an agent: the record and Undo (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let record: typeof import("../../src/services/agent-record.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const sec = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const sec2 = { id: "00000000-0000-0000-0000-0000000000c2", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const PAT = "00000000-0000-0000-0000-00000000aa01";
  type Staff = typeof boss | typeof sec;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    record = await import("../../src/services/agent-record.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(async () => {
    await resetDb();
    const staff = [boss, boss2, sec, sec2];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: `${s.role}${i}` })),
      { id: PAT, email: "pat@example.com", firstName: "Patrick", lastName: "Doyle", phone: "01632 960123" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  const keyFor = async (who: Staff) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: all });
  };

  const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
  async function call(secret: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: body.result.isError === true, text: body.result.content[0]!.text };
  }
  const phone = async () => (await db.select({ phone: schema.members.phone }).from(schema.members).where(eq(schema.members.id, PAT)))[0]!.phone;
  const ASK = "Patrick's new number is 07700 900123";

  it("records a key's edit for its owner and a superadmin only, and Undo puts it back once", async () => {
    const made = await keyFor(sec);
    const r = await call(made.secret, "update_contact_details", { person_id: PAT, phone: "07700 900123", request: ASK });
    expect(r.isError, r.text).toBe(false);
    expect(await phone()).toBe("07700 900123");

    // A dry run is not a change.
    await call(made.secret, "update_contact_details", { person_id: PAT, phone: "000", dry_run: true });

    // Their account page says how many since they last looked, until they look.
    expect(await record.unseenAgentChanges(sec)).toBe(1);
    await record.markAgentChangesSeen(sec);
    expect(await record.unseenAgentChanges(sec)).toBe(0);

    const mine = await record.agentRuns(sec);
    expect(mine.runs).toHaveLength(1);
    const [change] = mine.runs[0]!.changes;
    expect(change).toMatchObject({ kind: "change", tool: "update_contact_details", keyName: "Claude", request: ASK, target: "Patrick Doyle", undoable: true, ownerName: null });
    expect(change!.line).toContain("Phone");
    expect(change!.line).toContain("07700 900123");

    // 🛑 Another member of staff reads none of it, and can't undo it; a superadmin reads it, naming whose key.
    expect((await record.agentRuns(sec2)).runs).toEqual([]);
    await expect(record.undoAgentChange(sec2, change!.id)).rejects.toThrow("not in the record");
    expect((await record.agentRuns(boss)).runs[0]!.ownerName).toContain("Staff");

    await record.undoAgentChange(sec, change!.id);
    expect(await phone()).toBe("01632 960123");
    await expect(record.undoAgentChange(sec, change!.id)).rejects.toThrow("undone already");
    expect((await record.agentRuns(sec)).runs[0]!.changes[0]).toMatchObject({ undoable: false, undoneAt: expect.any(String) });
  });

  it("refuses Undo, naming the field, once the record changed since", async () => {
    const made = await keyFor(sec);
    await call(made.secret, "update_contact_details", { person_id: PAT, phone: "07700 900123", request: ASK });
    const { updateMember } = await import("../../src/services/members.js");
    await updateMember(sec2, PAT, { phone: "020 7946 0000" });
    const [change] = (await record.agentRuns(sec)).runs[0]!.changes;
    await expect(record.undoAgentChange(sec, change!.id)).rejects.toThrow("Phone changed since");
    expect(await phone()).toBe("020 7946 0000");
    // Refused, it stays undoable for a later try.
    expect((await record.agentRuns(sec)).runs[0]!.changes[0]!.undoable).toBe(true);
  });

  it("undoes a draft page the key made by deleting it, and an erasure takes the person's values out of the record", async () => {
    const made = await keyFor(boss);
    const r = await call(made.secret, "create_page_draft", { slug: "about/agent-draft", heading: "Draft by an agent", request: "Start a page about us" });
    expect(r.isError, r.text).toBe(false);
    const [page] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.slug, "about/agent-draft"));
    const changes = (await record.agentRuns(boss)).runs[0]!.changes;
    const drafted = changes.find((c) => c.tool === "create_page_draft")!;
    expect(drafted).toMatchObject({ undoable: true, request: "Start a page about us" });
    await record.undoAgentChange(boss, drafted.id);
    expect(await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, page!.id))).toEqual([]);

    await call(made.secret, "update_contact_details", { person_id: PAT, phone: "07700 900123", request: ASK });
    await record.eraseFromAgentRecord(PAT);
    const [row] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.subjectId, PAT));
    expect(row).toMatchObject({ target: "An erased person", line: null, undo: null, request: null });
  });

  it("keeps to Harbour what no undo reaches: one line naming where, listed for the owner, nothing done; its dry run says the same", async () => {
    const made = await keyFor(sec);
    const from = (await import("../../src/lib/email-senders.js")).EMAIL_SENDERS[0]!.address;
    const LINE = "Harbour keeps this to itself: an agent can't email a person. Do it in Harbour, signed in: On their record in Harbour, People, Email.";
    const dry = await call(made.secret, "message_person", { person_id: PAT, from, subject: "Hello", message: "A note", dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(JSON.parse(dry.text)).toMatchObject({ dry_run: true, written: false, harbours_alone: true, would_be_refused: LINE });
    const refused = await call(made.secret, "message_person", { person_id: PAT, from, subject: "Hello", message: "A note", request: "Tell Pat about the AGM" });
    expect(refused).toEqual({ isError: true, text: LINE });
    expect(await db.select().from(schema.memberCommunications)).toEqual([]);
    const [row] = (await record.agentRuns(sec)).runs[0]!.changes;
    expect(row).toMatchObject({ kind: "refused", tool: "message_person", request: "Tell Pat about the AGM", line: LINE, undoable: false });
  });

  it("refuses every call Harbour keeps to itself before anything else, whatever its arguments", async () => {
    const guard = await import("../../src/services/api-key-guard.js");
    const { MCP_TOOL_ROUTES } = await import("../../src/lib/mcp-tools.js");
    const { classifyKeyRequest } = await import("../../src/lib/api-key-limits.js");
    const made = await keyFor(boss);
    const key = { id: made.key.id, name: "Claude", memberId: boss.id, ownerName: "Staff superadmin" };
    const actor = { ...boss, viaKey: { id: made.key.id, name: "Claude", grants: {} } };
    const ID = "00000000-0000-4000-8000-000000000000";
    let n = 0;
    for (const [tool, t] of Object.entries(MCP_TOOL_ROUTES)) {
      const path = t.route.replace("[id]", ID);
      const c = classifyKeyRequest(t.method, path, {});
      if (c.refused || !c.alone) continue;
      n++;
      const verdict = await guard.screenKeyRequest(key, actor, t.method, path, {}, "{}");
      expect(verdict, tool).toMatchObject({ ok: false, status: 403, alone: true, error: expect.stringMatching(/^Harbour keeps this to itself: an agent can't .+\. Do it in Harbour, signed in: .+\.$/) });
    }
    expect(n).toBeGreaterThan(25);
  });

  it("says once how many of the owner's requests the approvals list showed when holds ended, and never another owner's", async () => {
    const mine = await keyFor(sec);
    const theirs = await keyFor(sec2);
    const [open] = await db.insert(schema.apiKeyJobs).values({ keyId: mine.key.id, title: "Open", purpose: "p" }).returning();
    const [sent] = await db.insert(schema.apiKeyJobs).values({ keyId: mine.key.id, title: "Sent", purpose: "p", status: "submitted", submittedAt: new Date() }).returning();
    const hold = { method: "POST", path: "/api/mcp/tools/x", bodyHash: "b", reason: "r" };
    await db.insert(schema.apiKeyHolds).values([
      { ...hold, keyId: mine.key.id, status: "pending" },
      { ...hold, keyId: mine.key.id, status: "pending", jobId: sent!.id },
      // Not shown on the old list: a job the agent never sent, and a run already under way or done.
      { ...hold, keyId: mine.key.id, status: "pending", jobId: open!.id },
      { ...hold, keyId: mine.key.id, status: "released" },
      { ...hold, keyId: mine.key.id, status: "used" },
      { ...hold, keyId: theirs.key.id, status: "pending" },
    ]);
    expect(await record.droppedHolds(sec)).toBe(2);
    // Said once.
    expect(await record.droppedHolds(sec)).toBe(0);
    // A revoked key's requests were never on the list.
    await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, theirs.key.id));
    expect(await record.droppedHolds(sec2)).toBe(0);
    expect(await record.droppedHolds(boss)).toBe(0);
  });

  describe("a tier move, and its Undo", () => {
    let tiers: (typeof schema.membershipTiers.$inferSelect)[];
    beforeEach(async () => {
      tiers = await db
        .insert(schema.membershipTiers)
        .values([
          { slug: "student", name: "Student", pricePennies: 4000, billingInterval: "year", sortOrder: 1 },
          { slug: "uk-member", name: "UK member", pricePennies: 9500, billingInterval: "year", sortOrder: 2 },
          { slug: "intl", name: "International", pricePennies: 9000, billingInterval: "year", sortOrder: 3 },
        ])
        .returning();
      await db.insert(schema.memberships).values({ memberId: PAT, tierId: tiers[0]!.id, status: "active", renewalType: "manual", currentPeriodEnd: new Date("2027-05-03T00:00:00Z") });
    });
    const tierNow = async () =>
      (await db.select({ slug: schema.membershipTiers.slug }).from(schema.memberships).innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId)).where(eq(schema.memberships.memberId, PAT)))[0]!.slug;
    const move = async () => {
      const made = await keyFor(boss);
      const r = await call(made.secret, "change_membership_tier", { person_id: PAT, tier: "UK member", request: "Patrick works in the UK now" });
      expect(r.isError, r.text).toBe(false);
      expect(await tierNow()).toBe("uk-member");
      const [change] = (await record.agentRuns(boss)).runs[0]!.changes;
      return change!;
    };

    it("Undo moves them back through the same move", async () => {
      const change = await move();
      expect(change).toMatchObject({ undoable: true, target: "Patrick Doyle" });
      expect(change.line).toContain("UK member");
      await record.undoAgentChange(boss, change.id);
      expect(await tierNow()).toBe("student");
    });

    it("🛑 refuses Undo once the tier has moved again, or a renewal moved the date", async () => {
      const change = await move();
      const { changeMembershipTier } = await import("../../src/services/membership.js");
      await changeMembershipTier(boss, PAT, { toSlug: "intl" });
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("Their tier changed since");
      await changeMembershipTier(boss, PAT, { toSlug: "uk-member" });
      await db.update(schema.memberships).set({ currentPeriodEnd: new Date("2028-05-03T00:00:00Z") }).where(eq(schema.memberships.memberId, PAT));
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("Their renewal date changed since");
      expect(await tierNow()).toBe("uk-member");
    });

    it("🛑 refuses Undo while a renewal at the agent's price is failing or waits on the member", async () => {
      const change = await move();
      await db.update(schema.memberships).set({ paymentFailedAt: new Date() }).where(eq(schema.memberships.memberId, PAT));
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("A renewal has been billed since");
      await db.update(schema.memberships).set({ paymentFailedAt: null, paymentActionRequiredAt: new Date() }).where(eq(schema.memberships.memberId, PAT));
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("A renewal has been billed since");
      await db.update(schema.memberships).set({ paymentActionRequiredAt: null }).where(eq(schema.memberships.memberId, PAT));
      await record.undoAgentChange(boss, change.id);
      expect(await tierNow()).toBe("student");
    });
  });

  describe("🛑 an email due within 24 hours is Harbour's alone", () => {
    const HOUR = 3_600_000;
    const ALONE = /^Harbour keeps this to itself: an agent can't have Harbour send an email within 24 hours\. Do it in Harbour, signed in: Events, on the event/;
    const event = async (startsIn: number, published: boolean, attend = true) => {
      const [ev] = await db.insert(schema.events).values({ slug: `ev-${startsIn}-${published}`, title: "An evening seminar", startsAt: new Date(Date.now() + startsIn * HOUR), published }).returning();
      if (attend) await db.insert(schema.eventReminders).values({ eventId: ev!.id, kind: "attend", audienceLabel: "Booked attendees", offsetDays: 1, sendAt: new Date(Date.now() + (startsIn - 24) * HOUR) });
      return ev!;
    };
    const published = async (id: string) => (await db.select({ p: schema.events.published }).from(schema.events).where(eq(schema.events.id, id)))[0]!.p;

    it("refuses publishing an event whose reminder would go within the day, listed for the owner; one a day away runs", async () => {
      const made = await keyFor(boss);
      const soon = await event(46, false);
      const dry = await call(made.secret, "publish_event", { event_id: soon.id, dry_run: true });
      expect(JSON.parse(dry.text)).toMatchObject({ dry_run: true, written: false, harbours_alone: true, would_be_refused: expect.stringMatching(ALONE) });
      const refused = await call(made.secret, "publish_event", { event_id: soon.id, request: "Put the seminar on the site" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(ALONE);
      expect(await published(soon.id)).toBe(false);
      expect((await record.agentRuns(boss)).runs[0]!.changes[0]).toMatchObject({ kind: "refused", tool: "publish_event", request: "Put the seminar on the site" });

      const later = await event(50, false);
      const ran = await call(made.secret, "publish_event", { event_id: later.id });
      expect(ran.isError, ran.text).toBe(false);
      expect(await published(later.id)).toBe(true);
    });

    it("refuses turning on the reminder to those booked when it would go within the day, on an event on the site only", async () => {
      const made = await keyFor(boss);
      const soon = await event(46, true, false);
      const refused = await call(made.secret, "event_reminders", { event_id: soon.id, action: "attend_on" });
      expect(refused.text).toMatch(ALONE);
      const dry = await call(made.secret, "event_reminders", { event_id: soon.id, action: "attend_on", dry_run: true });
      expect(JSON.parse(dry.text)).toMatchObject({ harbours_alone: true });
      const reminders = () => db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, soon.id));
      expect(await reminders()).toEqual([]);
      // A draft sends nothing until it is published, which asks again.
      const draft = await event(46, false, false);
      expect((await call(made.secret, "event_reminders", { event_id: draft.id, action: "attend_on" })).isError).toBe(false);
      const later = await event(50, true, false);
      const ran = await call(made.secret, "event_reminders", { event_id: later.id, action: "attend_on" });
      expect(ran.isError, ran.text).toBe(false);
    });

    it("refuses bringing an event's end so near that the feedback email would go within the day, while it is on and unsent", async () => {
      // A fixed clock at midday UTC today, so "minutes from now" never crosses a London midnight.
      const noon = new Date(); noon.setUTCHours(12, 0, 0, 0);
      vi.useFakeTimers({ toFake: ["Date"], now: noon });
      const made = await keyFor(boss);
      const ev = await event(-2, true, false);
      await db.update(schema.events).set({ endsAt: new Date(Date.now() + 5 * 24 * HOUR) }).where(eq(schema.events.id, ev.id));
      const { londonDayKey, londonTime } = await import("../../src/lib/format.js");
      const local = (inHours: number) => {
        const at = new Date(Date.now() + inHours * HOUR);
        return `${londonDayKey(at)}T${londonTime(at)}`;
      };
      // Ends in minutes: the email goes the next London day, under a day away.
      const refused = await call(made.secret, "change_live_event", { event_id: ev.id, ends_at: local(0.1) });
      expect(refused.text).toMatch(ALONE);
      expect(JSON.parse((await call(made.secret, "change_live_event", { event_id: ev.id, ends_at: local(0.1), dry_run: true })).text)).toMatchObject({ harbours_alone: true });
      // Ends in four days: it goes in five.
      const ran = await call(made.secret, "change_live_event", { event_id: ev.id, ends_at: local(4 * 24) });
      expect(ran.isError, ran.text).toBe(false);
      // With the feedback email off, nothing would go.
      await db.insert(schema.eventFeedback).values({ eventId: ev.id, emailEnabled: false });
      const off = await call(made.secret, "change_live_event", { event_id: ev.id, ends_at: local(0.1) });
      expect(off.isError, off.text).toBe(false);
    });

    it("refuses moving an event's start so a reminder would go within the day", async () => {
      // A fixed clock at midday UTC today, so "minutes from now" never crosses a London midnight.
      const noon = new Date(); noon.setUTCHours(12, 0, 0, 0);
      vi.useFakeTimers({ toFake: ["Date"], now: noon });
      const made = await keyFor(boss);
      const ev = await event(10 * 24, true);
      const { londonDayKey, londonTime } = await import("../../src/lib/format.js");
      const local = (inHours: number) => {
        const at = new Date(Date.now() + inHours * HOUR);
        return `${londonDayKey(at)}T${londonTime(at)}`;
      };
      const refused = await call(made.secret, "change_live_event", { event_id: ev.id, starts_at: local(46) });
      expect(refused.text).toMatch(ALONE);
      const ran = await call(made.secret, "change_live_event", { event_id: ev.id, starts_at: local(50) });
      expect(ran.isError, ran.text).toBe(false);
    });
  });

  it("🛑 keeps removing a recording, or showing one to the public, to Harbour, refused before its own check runs", async () => {
    const made = await keyFor(boss);
    const [ev] = await db.insert(schema.events).values({ slug: "recorded", title: "A recorded talk", startsAt: new Date("2026-01-10T10:00:00Z"), published: true }).returning();
    const LINE = /^Harbour keeps this to itself: an agent can't remove a recording, or show one to the public\. Do it in Harbour, signed in: Events, on the event, Recordings\.$/;
    // No such recording: refused as Harbour's, before the check could say so.
    const NONE = "00000000-0000-4000-8000-000000000000";
    for (const args of [
      { action: "remove", recording_id: NONE },
      { action: "change", recording_id: NONE, visibility: "public" },
      { action: "add", url: "https://example.com/recording", title: "The talk", visibility: "public" },
    ]) {
      expect((await call(made.secret, "event_recordings", { event_id: ev!.id, ...args })).text, args.action).toMatch(LINE);
      const dry = await call(made.secret, "event_recordings", { event_id: ev!.id, ...args, dry_run: true });
      expect(JSON.parse(dry.text)).toMatchObject({ harbours_alone: true, would_be_refused: expect.stringMatching(LINE) });
    }
    expect(await db.select().from(schema.eventRecordings)).toEqual([]);
  });

  it("🛑 keeps a recording already public to Harbour, but for taking it back to members", async () => {
    const made = await keyFor(boss);
    const [ev] = await db.insert(schema.events).values({ slug: "public-talk", title: "A public talk", startsAt: new Date("2026-01-10T10:00:00Z"), published: true }).returning();
    const [rec] = await db.insert(schema.eventRecordings).values({ eventId: ev!.id, url: "https://example.com/talk", label: "The talk", visibility: "public" }).returning();
    const LINE = /^Harbour keeps this to itself: an agent can't remove a recording, or show one to the public\./;
    const change = { event_id: ev!.id, action: "change", recording_id: rec!.id, title: "The talk, with the passcode" };
    expect((await call(made.secret, "event_recordings", change)).text).toMatch(LINE);
    expect(JSON.parse((await call(made.secret, "event_recordings", { ...change, dry_run: true })).text)).toMatchObject({ harbours_alone: true });
    const back = await call(made.secret, "event_recordings", { event_id: ev!.id, action: "change", recording_id: rec!.id, visibility: "members" });
    expect(back.isError, back.text).toBe(false);
    expect((await db.select().from(schema.eventRecordings).where(eq(schema.eventRecordings.id, rec!.id)))[0]!.visibility).toBe("members");
  });

  it("🛑 keeps to Harbour a renewal date that would bring a reminder due within the day; one further off runs", async () => {
    const made = await keyFor(boss);
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    await db.insert(schema.memberships).values({ memberId: PAT, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: new Date(Date.now() + 200 * 86_400_000) });
    const { londonDayKey } = await import("../../src/lib/format.js");
    const inDays = (n: number) => londonDayKey(new Date(Date.now() + n * 86_400_000));
    // Ten days out: the 30-day reminder to a member who renews by hand is due at once.
    const refused = await call(made.secret, "set_membership_dates", { person_id: PAT, renewal_date: inDays(10) });
    expect(refused.text).toMatch(/^Harbour keeps this to itself: an agent can't have Harbour send an email within 24 hours\. Do it in Harbour, signed in: On their record in Harbour, People, Membership\.$/);
    expect(JSON.parse((await call(made.secret, "set_membership_dates", { person_id: PAT, renewal_date: inDays(10), dry_run: true })).text)).toMatchObject({ harbours_alone: true });
    // Ninety days out: no window opens tomorrow.
    const ran = await call(made.secret, "set_membership_dates", { person_id: PAT, renewal_date: inDays(90) });
    expect(ran.isError, ran.text).toBe(false);
  });

  // A call runs in `screened` as these do here: Undo's plan read before, the
  // service, then the row.
  const identity = async (who: Staff) => {
    const mine = () => db.select().from(schema.apiKeys).where(eq(schema.apiKeys.memberId, who.id));
    if ((await mine()).length === 0) await keyFor(who);
    const [k] = await mine();
    return { id: k!.id, name: k!.name, memberId: who.id, ownerName: "Staff" };
  };
  async function ran(who: Staff, tool: Parameters<typeof record.undoBefore>[1], args: Record<string, unknown>, act: () => Promise<unknown>, ask = "As asked") {
    const key = await identity(who);
    const plan = await record.undoBefore(who, tool, args);
    const out = await act();
    await record.recordAgentChange(who, key, tool, args, ask, out, plan);
    const [change] = (await record.agentRuns(who)).runs[0]!.changes;
    return change!;
  }

  describe("a page put on the site", () => {
    let pages: typeof import("../../src/services/site-pages.js");
    const OLD = "The words on the site.";
    const NEW = "The agent's new words.";
    const body = async (slug: string) => (await pages.getPublishedPage(slug))?.body ?? null;
    const save = async (id: string, words: string) => {
      const page = (await pages.getPage(boss, id))!;
      await pages.saveDraft(boss, id, { content: { ...page.draft, body: `<p>${words}</p>` } });
    };
    const livePage = async (slug: string, heading: string) => {
      const made = await pages.createPage(boss, { slug, title: heading, heading });
      await save(made.id, OLD);
      await pages.publishPage(boss, made.id);
      return made.id;
    };
    let about: string;

    beforeEach(async () => {
      pages = await import("../../src/services/site-pages.js");
      // About on the site, with Governance on the site under it.
      about = await livePage("about", "About");
      const governance = await livePage("about/governance", "Governance");
      const [top] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: null, position: 0, kind: "page", pageId: about, label: "About" }).returning();
      await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: top!.id, position: 0, kind: "page", pageId: governance, label: "Governance" });
    });

    it("🛑 Undo of publishing a page already on the site puts its old words back, and leaves it and the pages under it on the site", async () => {
      await save(about, NEW);
      const change = await ran(boss, "publish_page", { page_id: about }, () => pages.publishPage(boss, about));
      expect(await body("about")).toContain(NEW);
      expect(change.undoable).toBe(true);
      await record.undoAgentChange(boss, change.id);
      expect(await body("about")).toContain(OLD);
      expect(await body("about/governance")).toContain(OLD);
    });

    it("Undo of publishing a page that was not on the site takes it off", async () => {
      const made = await pages.createPage(boss, { slug: "notes", title: "Notes", heading: "Notes" });
      const change = await ran(boss, "publish_page", { page_id: made.id }, () => pages.publishPage(boss, made.id));
      expect(await body("notes")).not.toBeNull();
      await record.undoAgentChange(boss, change.id);
      expect(await body("notes")).toBeNull();
    });

    it("🛑 Undo of putting an offline page back takes off the pages it put back with it, never one put on the site by itself", async () => {
      const [gov] = await db.select({ id: schema.sitePages.id }).from(schema.sitePages).where(eq(schema.sitePages.slug, "about/governance"));
      await pages.unpublishPage(boss, about);
      const back = await ran(boss, "publish_page", { page_id: about }, () => pages.publishPage(boss, about, "last-published"));
      expect(await body("about/governance")).toContain(OLD);
      await record.undoAgentChange(boss, back.id);
      expect(await body("about")).toBeNull();
      expect(await body("about/governance")).toBeNull();

      // Governance goes on the site by itself while About is off.
      await pages.publishPage(boss, gov!.id, "last-published");
      const again = await ran(boss, "publish_page", { page_id: about }, () => pages.publishPage(boss, about, "last-published"));
      await expect(record.undoAgentChange(boss, again.id)).rejects.toThrow("A page under it on the site changed since");
      expect(await body("about")).not.toBeNull();
      expect(await body("about/governance")).toContain(OLD);
    });

    it("🛑 refuses Undo of a live page change once someone saved a newer draft, and keeps that draft", async () => {
      const change = await ran(boss, "change_live_page", { page_id: about }, async () => {
        await save(about, NEW);
        return pages.publishPage(boss, about);
      });
      await save(about, "Somebody's newer draft.");
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("The page's draft changed since");
      expect((await pages.getPage(boss, about))!.draft.body).toContain("Somebody's newer draft.");
      expect(await body("about")).toContain(NEW);
    });
  });

  describe("committee appointments", () => {
    let committee: typeof import("../../src/services/committee.js");
    let post: string;
    let appointment: string;
    beforeEach(async () => {
      committee = await import("../../src/services/committee.js");
      post = (await db.insert(schema.committeePositions).values({ title: "Treasurer" }).returning())[0]!.id;
      appointment = (await committee.addAppointment(boss, post, { memberId: PAT }))!.id;
    });
    const end = () => ran(boss, "end_committee_appointment", { appointment_id: appointment }, () => committee.deleteAppointment(boss, appointment), "Patrick has stepped down");

    it("records an ended appointment against the person, so an erasure clears it", async () => {
      const change = await end();
      expect(change).toMatchObject({ target: "Patrick Doyle", undoable: true });
      await record.eraseFromAgentRecord(PAT);
      const [row] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.id, change.id));
      expect(row).toMatchObject({ subjectId: PAT, target: "An erased person", request: null, undo: null });
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("Change it in Harbour");
    });

    it("leaves an ended appointment's record alone when a co-holder is erased, and Undo still puts them back", async () => {
      const [ben] = await db.insert(schema.members).values({ email: "ben@example.com", firstName: "Ben", lastName: "Okafor" }).returning();
      await committee.addAppointment(boss, post, { memberId: ben!.id });
      const change = await end();
      const erase = await import("../../src/services/member-erase.js");
      expect(await erase.eraseMember(boss, ben!.id, "Ben Okafor")).toEqual({ ok: true });
      const [row] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.id, change.id));
      expect(row).toMatchObject({ target: "Patrick Doyle", request: "Patrick has stepped down" });
      expect(row!.undo).not.toBeNull();
      // Undo puts Patrick back, and nobody else.
      await record.undoAgentChange(boss, change.id);
      expect(await db.select().from(schema.committeeAppointments).where(eq(schema.committeeAppointments.memberId, PAT))).toHaveLength(1);
    });

    it("🛑 refuses Undo of an ended appointment when they hold the post again, or their record has gone", async () => {
      const change = await end();
      const again = (await committee.addAppointment(boss, post, { memberId: PAT }))!.id;
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("They hold that post again already");
      await committee.deleteAppointment(boss, again);
      await db.update(schema.members).set({ deletedAt: new Date() }).where(eq(schema.members.id, PAT));
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("That person no longer exists");
      await db.update(schema.members).set({ deletedAt: null }).where(eq(schema.members.id, PAT));
      await record.undoAgentChange(boss, change.id);
      expect(await db.select().from(schema.committeeAppointments).where(eq(schema.committeeAppointments.memberId, PAT))).toHaveLength(1);
    });

    it("🛑 refuses Undo of an ended appointment once someone else holds the post", async () => {
      const change = await end();
      await committee.addAppointment(boss, post, { memberId: sec.id });
      await expect(record.undoAgentChange(boss, change.id)).rejects.toThrow("Who holds the post changed since");
      expect(await db.select().from(schema.committeeAppointments).where(eq(schema.committeeAppointments.memberId, PAT))).toEqual([]);
    });
  });

  it("🛑 names the person on calls whose arguments carry no person_id: a person added, and a merge's kept record", async () => {
    const made = await keyFor(boss);
    const r = await call(made.secret, "create_person", { name: "Jo Bloggs", email: "jo@example.com", request: "Add Jo Bloggs, who emailed" });
    expect(r.isError, r.text).toBe(false);
    const [jo] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, "jo@example.com"));
    const [added] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.tool, "create_person"));
    expect(added).toMatchObject({ subjectId: jo!.id, target: "Jo Bloggs" });

    const merged = await ran(boss, "merge_people", { keep_id: PAT, merge_id: jo!.id }, async () => ({ merged: true, id: PAT, name: "Patrick Doyle" }));
    const [row] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.id, merged.id));
    expect(row!.subjectId).toBe(PAT);

    await record.eraseFromAgentRecord(jo!.id);
    expect((await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.id, added!.id)))[0]).toMatchObject({ target: "An erased person", request: null });
  });

  it("🛑 names the proposer on a proposal's triage, as the call left it", async () => {
    const [ev] = await db.insert(schema.events).values({ slug: "spring", title: "Spring Conference", startsAt: new Date("2027-03-13T10:00:00Z"), published: true }).returning();
    const [form] = await db.insert(schema.forms).values({ title: "Proposals", section: "events" }).returning({ id: schema.forms.id });
    const [sub] = await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning({ id: schema.formSubmissions.id });
    const [proposal] = await db.insert(schema.eventProposals).values({ eventId: ev!.id, submissionId: sub!.id, guestName: "Pat", guestEmail: "pat@example.com", title: "A talk", summary: "About being", sessionKind: "talk" }).returning();
    const args = { event_id: ev!.id, proposal_id: proposal!.id, action: "link_to_member" };
    const linked = await ran(boss, "triage_proposal", args, () =>
      db.update(schema.eventProposals).set({ memberId: PAT, guestName: null, guestEmail: null }).where(eq(schema.eventProposals.id, proposal!.id)),
    );
    const [row] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.id, linked.id));
    expect(row).toMatchObject({ subjectId: PAT, target: "Patrick Doyle" });
  });

  it("🛑 refuses Undo past 30 days though the nightly housekeeping has not cleared it yet", async () => {
    const [old] = await db
      .insert(schema.agentChanges)
      .values({ at: new Date(Date.now() - 31 * 86_400_000), keyName: "Claude", ownerId: boss.id, tool: "update_person", request: "Old ask", target: "Patrick Doyle", subjectId: PAT, undo: { kind: "fields", id: PAT, changes: [] } })
      .returning();
    expect((await record.agentRuns(boss)).runs[0]!.changes[0]).toMatchObject({ undoable: false });
    await expect(record.undoAgentChange(boss, old!.id)).rejects.toThrow("That change is too old to undo here");
  });

  it("🛑 the nightly housekeeping clears what Undo keeps after 30 days, and keeps the row", async () => {
    const old = new Date(Date.now() - 31 * 86_400_000);
    await db.insert(schema.agentChanges).values([
      { at: old, keyName: "Claude", ownerId: sec.id, tool: "update_person", request: "Old ask", target: "Patrick Doyle", subjectId: PAT, line: "Access needs: “x” to “y”", undo: { kind: "fields" } },
      { keyName: "Claude", ownerId: sec.id, tool: "update_person", request: "New ask", target: "Patrick Doyle", subjectId: PAT, line: "Pronouns: “a” to “b”", undo: { kind: "fields" } },
    ]);
    const jobs = await import("../../src/services/jobs.js");
    // Its other steps are not this test's; each runs past one that throws.
    await jobs.dailyHousekeeping().catch(() => {});
    const rows = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.ownerId, sec.id));
    expect(rows.find((r) => r.request === "Old ask")).toMatchObject({ undo: null, line: null, target: "Patrick Doyle" });
    expect(rows.find((r) => r.request === "New ask")).toMatchObject({ undo: { kind: "fields" } });
  });
});
