import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Nothing is queued here.
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueScheduledEmail: async () => undefined, enqueueScheduledSend: async () => undefined, enqueueCampaignDrain: async () => undefined };
});

// The superadmins' alerts and the booking emails, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

// The event notes, caught as they go.
const sent = vi.hoisted(() => [] as { to: string | string[]; subject: string; text: string }[]);
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[]; subject: string; text: string }) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

// The account's send rate, read: unread, the sender paces at its one-a-second
// floor, and a note to three people took five seconds.
vi.mock("../../src/services/ses.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/ses.js")>();
  return { ...actual, isSesConfigured: () => true, sesSendRate: async () => 1000 };
});

// Whether Stripe is connected, as a test sets it. No money moves here: a run
// that would refund is never allowed with Stripe on.
const stripeOn = vi.hoisted(() => ({ value: false }));
vi.mock("../../src/services/stripe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/stripe.js")>();
  return { ...actual, isStripeConfigured: () => stripeOn.value };
});

const hasDb = await testDbAvailable();

// PHASE 3A'S EVENTS HOLDS (services/agent-events-changes.ts), through the real
// middleware as an agent reaches them: changing an event on the site,
// cancelling one booking, and emailing the people on an event. Each is refused
// where the role or the key lacks Events at Edit, held showing the owner what
// it does from Harbour's own records, run through the event screen's own
// service once allowed and audited via the key, voided when the record changed
// in between, and written by no dry run. A key never adds an organiser.
describe.skipIf(!hasDb)("MCP Events holds (integration)", () => {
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
  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  const PAT = "00000000-0000-0000-0000-00000000aa01";
  const ANN = "00000000-0000-0000-0000-00000000aa02";
  const ORG = "00000000-0000-0000-0000-00000000aa03";
  const OUT = "00000000-0000-0000-0000-00000000aa04";
  type Staff = typeof boss | typeof ed | typeof jed;
  const future = new Date(Date.now() + 30 * 86_400_000);
  let eventId: string;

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
    sent.length = 0;
    stripeOn.value = false;
    await resetDb();
    const staff = [boss, boss2, ed, jed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: PAT, email: "pat@example.com", firstName: "Patrick", lastName: "Doyle" },
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee" },
      { id: ORG, email: "olu@example.com", firstName: "Olu", lastName: "Ade" },
      // A sign-up anyone could make from the site, at their own address.
      { id: OUT, email: "outsider@example.com", firstName: "Out", lastName: "Sider" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const [ev] = await db.insert(schema.events).values({ slug: "leeds", title: "Leeds workshop", category: "workshop", startsAt: future, published: true, bookingOpen: true, capacity: 30, contactFormEnabled: true }).returning();
    eventId = ev!.id;
    await db.insert(schema.eventPeople).values([
      { role: "host" as const, eventId, memberId: ORG, position: 0 },
    ]);
    await db.insert(schema.eventPeople).values({ eventId, memberId: ANN, role: "speaker", position: 0 });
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

  const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => JSON.stringify((c as unknown[])[2]));
  const sentTo = (key: string) => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === key).map((c) => (c as unknown[])[1] as string);
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const event = async () => (await db.select().from(schema.events).where(eq(schema.events.id, eventId)))[0]!;

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, name: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, name, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  describe("change_live_event", () => {
    it("refuses a role without Events, a draft and a cancelled event, holding nothing", async () => {
      const noRole = await keyFor(jed);
      expect((await call(noRole.secret, "change_live_event", { event_id: eventId, title: "New" })).isError).toBe(true);
      const made = await keyFor(ed);
      await db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId));
      await refused(made.secret, "change_live_event", { event_id: eventId, title: "New" }, "update_event_draft");
      await db.update(schema.events).set({ published: true, cancelledAt: new Date() }).where(eq(schema.events.id, eventId));
      await refused(made.secret, "change_live_event", { event_id: eventId, title: "New" }, "cancelled");
      expect((await event()).title).toBe("Leeds workshop");
    });

    it("refuses nothing to change, a hidden character, and too many places for a ticket type", async () => {
      const made = await keyFor(ed);
      await refused(made.secret, "change_live_event", { event_id: eventId, title: "Leeds workshop" }, "at least one thing");
      await refused(made.secret, "change_live_event", { event_id: eventId, title: "Leeds‮workshop" }, "hidden character");
      await db.insert(schema.eventTicketTypes).values({ eventId, label: "Standard", pricePennies: 2500, maxPlaces: 25 });
      await refused(made.secret, "change_live_event", { event_id: eventId, capacity: 20 }, "Standard can’t have more than");
    });

    it("says booking can't open on an event that is over, even with the switch on", async () => {
      const made = await keyFor(ed);
      await db.insert(schema.eventTicketTypes).values({ eventId, label: "Standard", pricePennies: 2500 });
      await db.update(schema.events).set({ startsAt: new Date(Date.now() - 30 * 60_000), bookingOpen: true }).where(eq(schema.events.id, eventId));
      await db.update(schema.events).set({ endsAt: new Date(Date.now() - 10 * 60_000), bookingOpen: false }).where(eq(schema.events.id, eventId));
      await refused(made.secret, "change_live_event", { event_id: eventId, booking_open: true }, "This event is over, so booking can't open.");
    });
  });

  it("🛑 refuses a key's reorder or removal of the programme while anybody on the published event has not had their details (S1)", async () => {
    const made = await keyFor(ed);
    await db.insert(schema.eventPeople).values({ eventId, memberId: PAT, role: "speaker", position: 1 });
    // Nobody added: a removal alone would still send the unsent briefings.
    await refused(made.secret, "change_live_event", { event_id: eventId, speakers: [{ person_id: ANN, role: "speaker" }] }, "send an email within");
    await refused(made.secret, "change_live_event", { event_id: eventId, speakers: [{ person_id: PAT, role: "speaker" }, { person_id: ANN, role: "speaker" }] }, "send an email within");
    // Everyone briefed: the same change runs and sends nothing.
    await db.insert(schema.eventSpeakerEmails).values([ORG, ANN, PAT].map((m) => ({ eventId, kind: "briefing", recipientKey: m })));
    const ran = await call(made.secret, "change_live_event", { event_id: eventId, speakers: [{ person_id: PAT, role: "speaker" }, { person_id: ANN, role: "speaker" }] });
    expect(ran.isError, ran.text).toBe(false);
  });

  describe("change_live_event, after the security read", () => {
    // 🛑 A GUEST SPEAKER WITH A PERSON IS KEPT BY THE SAVE: never on the card as a member link.
    it("leaves a guest speaker linked to a person off the card, and refuses naming one", async () => {
      const made = await keyFor(ed);
      await db.insert(schema.eventPeople).values({ eventId, memberId: PAT, role: "speaker", name: "Dr P. Doyle", position: 1 });
      await refused(made.secret, "change_live_event", { event_id: eventId, speakers: [{ person_id: ANN, role: "speaker" }, { person_id: PAT, role: "speaker" }] }, "guest speaker");
      await refused(made.secret, "change_live_event", { event_id: eventId, speakers: [{ person_id: ANN, role: "speaker" }] }, "at least one thing");
    });

    it("refuses a venue on an online event, a venue with hidden words, and the dietary question without catering", async () => {
      const made = await keyFor(ed);
      const [v] = await db.insert(schema.venues).values({ name: "Hall\u202E", address: "1 Road", city: "Leeds" }).returning();
      await refused(made.secret, "change_live_event", { event_id: eventId, format: "in_person", venue_id: v!.id }, "hidden character");
      const [ok] = await db.insert(schema.venues).values({ name: "Leeds Hall", address: "1 Road", city: "Leeds" }).returning();
      await refused(made.secret, "change_live_event", { event_id: eventId, format: "online", venue_id: ok!.id }, "An online event has no venue");
      await refused(made.secret, "change_live_event", { event_id: eventId, asks_dietary: true }, "turn catering on too");
    });

    it("refuses opening booking with no ticket types through the event's own save", async () => {
      await db.update(schema.events).set({ bookingOpen: false }).where(eq(schema.events.id, eventId));
      const { updateEvent } = await import("../../src/services/events.js");
      await expect(updateEvent(ed as never, eventId, { bookingOpen: true })).rejects.toThrow("ticket type");
      expect((await event()).bookingOpen).toBe(false);
    });
  });

});
