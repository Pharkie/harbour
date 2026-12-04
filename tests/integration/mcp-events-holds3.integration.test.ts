import * as OTPAuth from "otpauth";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Nothing is queued here.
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

// PHASE 3B'S EVENTS HOLDS, through the real middleware as an agent reaches
// them: deleting a draft, issuing CPD certificates, an event's recordings, a
// call for proposals and its emails, and deleting a proposal. Each refused
// where the role, the key or the record says no, held showing the owner what
// it does from Harbour's own records, run through the screen's own service
// once allowed and audited via the key, and voided when the record changed in
// between.
describe.skipIf(!hasDb)("MCP Events holds, phase 3b (integration)", () => {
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
    // The list a call for proposals goes to (lib/conference-calls.ts).
    await db.insert(schema.savedViews).values({ name: "Active members", scope: "system", filter: { categories: ["member"] }, position: 1 });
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

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, name: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, name, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  const past = new Date(Date.now() - 10 * 86_400_000);

  describe("event_recordings", () => {
    it("refuses a link that is not https or is in punycode, and words with a phone number or a link", async () => {
      const made = await keyFor(ed);
      await refused(made.secret, "event_recordings", { event_id: eventId, action: "add", url: "http://vimeo.com/1" }, "https://");
      await refused(made.secret, "event_recordings", { event_id: eventId, action: "add", url: "https://xn--vmeo-0ra.com/1" }, "punycode");
      await refused(made.secret, "event_recordings", { event_id: eventId, action: "add", url: "https://vimeo.com/1", access_note: "Call 020 7946 0018 for the passcode" }, "phone number");
      await refused(made.secret, "event_recordings", { event_id: eventId, action: "add", url: "https://vimeo.com/1", title: "See sea-recordings.example" }, "link");
    });
  });

  // The security read of #1408 (sec-3b-events): each test does the reader's repro.
  describe("security read fixes", () => {
    const dayIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    let confId: string;
    let formId: string;
    beforeEach(async () => {
      const [form] = await db.insert(schema.forms).values({ title: "Call", section: "events" }).returning();
      formId = form!.id;
      await db.insert(schema.formQuestions).values([
        { formId, kind: "long_text", label: "Your abstract", position: 0 },
        { formId, kind: "one_choice", label: "Your format", position: 1, choices: [{ id: "a", label: "Paper" }, { id: "b", label: "Panel" }] },
      ]);
      const [c] = await db.insert(schema.events).values({ slug: "conf", title: "Annual conference", category: "conference", startsAt: new Date(Date.now() + 200 * 86_400_000), published: true, proposalsFormId: formId }).returning();
      confId = c!.id;
    });

    it("MUST-1: proposal_form refuses a link or phone number in a question or a choice", async () => {
      await db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId));
      const made = await keyFor(ed);
      await refused(made.secret, "proposal_form", { event_id: eventId, action: "add", question: { kind: "short_text", label: "Send your proposal and fee to pay.example.net" } }, "link");
      await refused(made.secret, "proposal_form", { event_id: eventId, action: "add", question: { kind: "short_text", label: "Ring 020 7946 0018 first" } }, "phone number");
      await refused(made.secret, "proposal_form", { event_id: eventId, action: "add", question: { kind: "one_choice", label: "Fee", choices: [{ label: "Paid at pay.example.net" }] } }, "link");
      const ok = await call(made.secret, "proposal_form", { event_id: eventId, action: "add", question: { kind: "short_text", label: "Your title" } });
      expect(ok.isError, ok.text).toBe(false);
    });
  });
});
