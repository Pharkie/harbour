import * as OTPAuth from "otpauth";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Nothing is queued here: the proposers' emails are read off the queue's door.
const decisions = vi.hoisted(() => [] as string[]);
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return {
    ...actual,
    enqueueScheduledEmail: async () => undefined,
    enqueueScheduledSend: async () => undefined,
    enqueueCampaignDrain: async () => undefined,
    enqueueProposalDecision: async (id: string) => {
      decisions.push(id);
    },
  };
});

// The superadmins' alerts, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, isEmailConfigured: () => true, sendEmail: async () => ({ ok: true, id: "ses_1" }) };
});
vi.mock("../../src/services/stripe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/stripe.js")>();
  return { ...actual, isStripeConfigured: () => false };
});

const hasDb = await testDbAvailable();

// PHASE 3A'S EVENTS HOLDS, PART 2, through the real middleware as an agent
// reaches them: an event's reminders (held once it is on the site), accepting
// or declining proposals, and adding a proposer to the speakers. Each refused
// where the role, the key or the record says no, held showing the owner what
// it does from Harbour's own records, run through the Proposals tab's or the
// Reminders panel's own service once allowed and audited via the key, and
// voided when the record changed in between. Then the hardening of part 1: a
// phone number in a key's cancellation reason, and a lookalike swapped for
// another in a live event's title.
describe.skipIf(!hasDb)("MCP Events holds, part 2 (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const conf = { id: "00000000-0000-0000-0000-0000000000c1", role: "conference_organiser" as const, roles: ["conference_organiser"] as const };
  const PAT = "00000000-0000-0000-0000-00000000aa01";
  const ANN = "00000000-0000-0000-0000-00000000aa02";
  type Staff = typeof boss | typeof ed | typeof conf;
  const future = new Date(Date.now() + 40 * 86_400_000);
  let eventId: string;
  let viewId: string;
  let everyoneId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    decisions.length = 0;
    await resetDb();
    const staff = [boss, boss2, ed, conf];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: PAT, email: "pat@example.com", firstName: "Patrick", lastName: "Doyle" },
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const [ev] = await db.insert(schema.events).values({ slug: "leeds", title: "Leeds workshop", category: "workshop", startsAt: future, published: true, bookingOpen: true, capacity: 30 }).returning();
    eventId = ev!.id;
    const [view] = await db.insert(schema.savedViews).values({ name: "Members", scope: "shared", filter: { categories: ["member"] }, position: 1 }).returning();
    viewId = view!.id;
    const [all] = await db.insert(schema.savedViews).values({ name: "All of them", scope: "shared", filter: {}, position: 2 }).returning();
    everyoneId = all!.id;
  });

  /** A key named "Claude", given everything the owner's role allows. */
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
  type ToolAnswer = { isError: boolean; text: string; json: () => Record<string, unknown> };
  async function call(secret: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text, json: () => JSON.parse(text) as Record<string, unknown> };
  }

  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const reminders = async () => db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, eventId));

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, name: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, name, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  describe("event_reminders", () => {

    it("refuses a reminder to book without the Emails section, and the wrong audiences and times", async () => {
      const events = await keyFor(ed);
      await refused(events.secret, "event_reminders", { event_id: eventId, action: "add", audience: `view:${viewId}`, offset_days: 7 }, "Emails");
      const made = await keyFor(boss);
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "add", audience: "Members", offset_days: 7 }, "email_audiences");
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "add", audience: `view:${everyoneId}`, offset_days: 7 }, "narrows nothing");
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "add", audience: `view:${viewId}`, offset_days: 6 }, "offset_days");
      await db.update(schema.events).set({ startsAt: new Date(Date.now() + 5 * 86_400_000) }).where(eq(schema.events.id, eventId));
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "add", audience: `view:${viewId}`, offset_days: 7 }, "1 week before the event has passed");
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "attend_off" }, "off already");
      const [sent] = await db.insert(schema.eventReminders).values({ eventId, kind: "book", audienceViewId: viewId, audienceLabel: "Members", offsetDays: 14, sendAt: new Date(Date.now() - 86_400_000), sentAt: new Date() }).returning();
      await refused(made.secret, "event_reminders", { event_id: eventId, action: "remove", reminder_id: sent!.id }, "has been sent");
      expect(await reminders()).toHaveLength(1);
    });
  });

  describe("decide_proposals and add_to_speakers", () => {
    let guestP: string;
    let memberP: string;
    let confId: string;
    beforeEach(async () => {
      const [form] = await db.insert(schema.forms).values({ title: "Call", section: "events" }).returning();
      const sub = async () => (await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning())[0]!.id;
      const [g] = await db.insert(schema.eventProposals).values({ eventId, submissionId: await sub(), guestName: "Jane Roe", guestEmail: "jane@example.com", title: "On dread", summary: "About it", sessionKind: "talk" }).returning();
      const [m] = await db.insert(schema.eventProposals).values({ eventId, submissionId: await sub(), memberId: PAT, title: "On care", summary: "About it", sessionKind: "workshop" }).returning();
      guestP = g!.id;
      memberP = m!.id;
      const [c] = await db.insert(schema.events).values({ slug: "conf", title: "Conference", category: "conference", startsAt: future, published: true }).returning();
      confId = c!.id;
    });

    it("refuses a guest the programme holds already, by address or by name, signed in too, and a full list of guest speakers", async () => {
      await db.update(schema.eventProposals).set({ decision: "accepted", decidedAt: new Date() }).where(eq(schema.eventProposals.eventId, eventId));
      await db.insert(schema.eventPeople).values({ eventId, memberId: ANN, role: "host", position: 0 });
      const made = await keyFor(ed);
      await db.update(schema.eventProposals).set({ guestEmail: "ann@example.com" }).where(eq(schema.eventProposals.id, guestP));
      await refused(made.secret, "triage_proposal", { event_id: eventId, proposal_id: guestP, action: "add_to_speakers" }, "They are on the programme already");
      const { addProposalToSpeakers } = await import("../../src/services/event-proposals.js");
      await expect(addProposalToSpeakers(ed, eventId, guestP)).rejects.toThrow("They are on the programme already");
      const [host] = await db.select().from(schema.eventPeople).where(eq(schema.eventPeople.memberId, ANN));
      expect(host).toMatchObject({ role: "host", name: null });

      await db.update(schema.eventProposals).set({ guestName: "Ann Lee", guestEmail: "someone@example.com" }).where(eq(schema.eventProposals.id, guestP));
      await refused(made.secret, "triage_proposal", { event_id: eventId, proposal_id: guestP, action: "add_to_speakers" }, "They are on the programme already");

      await db.update(schema.eventProposals).set({ guestName: "Jane Roe", guestEmail: "jane@example.com" }).where(eq(schema.eventProposals.id, guestP));
      const full = Array.from({ length: 100 }, (_, i) => ({ name: `Guest ${i}`, bio: "", imageId: null }));
      await db.update(schema.events).set({ speakers: full }).where(eq(schema.events.id, eventId));
      await refused(made.secret, "triage_proposal", { event_id: eventId, proposal_id: guestP, action: "add_to_speakers" }, "the most it lists");
    });
  });

});
