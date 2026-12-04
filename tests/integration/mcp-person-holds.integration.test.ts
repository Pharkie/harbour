import * as OTPAuth from "otpauth";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The system emails and the one-off note, read rather than sent.
const { sendSystemEmail, sendEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
  sendEmail: vi.fn(async (_msg: unknown) => ({ ok: true as const, id: "ses-1" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));
vi.mock("../../src/services/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/email.js")>()),
  sendEmail,
}));
// No geocoder in a test: every place lands in central London.
vi.mock("../../src/services/directory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/directory.js")>()),
  geocodePostcode: vi.fn(async () => ({ lat: 51.5, lng: -0.12 })),
  geocodeLocation: vi.fn(async () => ({ lat: 51.5, lng: -0.12 })),
}));

const hasDb = await testDbAvailable();

// PHASE 3A'S HOLDS ON ONE PERSON (services/agent-member-changes.ts and
// services/agent-membership-changes.ts), through the real middleware as an
// agent reaches them: a membership's status and renewal date, a Find a
// therapist listing, opting someone out of email, a note to them, turning
// auto-renewal off and querying a UKCP renewal. Each is refused where the role
// or key lacks the gate, held showing the owner what changes, run through the
// screen's own service once allowed and audited via the key, voided by a
// change in between, written by no dry run, and refused before it runs where
// the screen would refuse or a key adds a risk.
describe.skipIf(!hasDb)("MCP holds on one person (integration)", () => {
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
  const ANN = "00000000-0000-0000-0000-00000000aa03";
  const BEN = "00000000-0000-0000-0000-00000000aa04";
  type Staff = typeof boss | typeof ed;
  let annMs: string;
  let benMs: string;
  let renewalId: string;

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
    sendEmail.mockClear();
    await resetDb();
    const staff = [boss, boss2, ed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      // Ann: a listed therapist on a paid-up membership, renewing by card.
      { id: ANN, email: "ann@example.com", firstName: "Ann", lastName: "Lee", directoryOptIn: true, marketingOptIn: true, postcode: "SW1A 2AA", town: "London", bio: "I work with adults.", settings: ["In person"] },
      // Ben: a member who pays by hand, not listed.
      { id: BEN, email: "ben@example.com", firstName: "Ben", lastName: "Hart", marketingOptIn: true },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    const end = new Date("2027-03-01T00:00:00Z");
    const [a] = await db.insert(schema.memberships).values({ memberId: ANN, tierId: tier!.id, status: "active", renewalType: "auto", stripeSubscriptionId: "sub_ann", currentPeriodEnd: end }).returning();
    const [b] = await db.insert(schema.memberships).values({ memberId: BEN, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: end }).returning();
    annMs = a!.id;
    benMs = b!.id;
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ memberId: BEN, year: 2026, round: "june", status: "submitted", feeAmountPennies: 5500 }).returning();
    renewalId = sub!.id;
  });

  /** A key named "Claude", given everything the owner's role allows, or `grants`. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: grants ?? all });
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
  const person = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!;
  const membership = async (id: string) => (await db.select().from(schema.memberships).where(eq(schema.memberships.id, id)))[0]!;

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, name: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, name, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  const viaKey = (row: { actorLabel: string } | undefined) => expect(row?.actorLabel).toContain("via key Claude");

  describe("set_membership_dates", () => {
    it("sets the status and date at once through the record's own save, audited via the key with the request", async () => {
      const made = await keyFor(boss);
      const r = await call(made.secret, "set_membership_dates", { person_id: BEN, status: "lapsed", renewal_date: "2027-04-01", request: "Ben has let it lapse" });
      expect(r.isError, r.text).toBe(false);
      expect((await membership(benMs)).status).toBe("lapsed");
      expect((await membership(benMs)).currentPeriodEnd?.toISOString()).toBe("2027-04-01T00:00:00.000Z");
      const [audit] = await audits("member.membership_updated");
      viaKey(audit);
      expect(audit!.detail).toMatchObject({ keyRequest: "Ben has let it lapse" });
    });


    it("refuses before it runs ending a membership Stripe renews, no change at all, and no membership", async () => {
      const made = await keyFor(boss);
      await refused(made.secret, "set_membership_dates", { person_id: ANN, status: "cancelled" }, "turn_off_auto_renewal");
      await refused(made.secret, "set_membership_dates", { person_id: BEN, status: "active" }, "nothing would change");
      await refused(made.secret, "set_membership_dates", { person_id: ed.id, status: "active" }, "no membership");
      // 🛑 The date drives the reminders and the nightly lapse.
      await refused(made.secret, "set_membership_dates", { person_id: ANN, renewal_date: "2027-06-01" }, "Stripe sets the renewal date");
      await refused(made.secret, "set_membership_dates", { person_id: BEN, renewal_date: "2026-01-01" }, "still to come");
    });
  });

  describe("update_listing", () => {
    it("changes the listing at once through its own save, audited via the key", async () => {
      const made = await keyFor(boss);
      const r = await call(made.secret, "update_listing", { person_id: ANN, about: "I work with adults and couples.", trading_name: "Lee Therapy" });
      expect(r.isError, r.text).toBe(false);
      expect(await person(ANN)).toMatchObject({ tradingName: "Lee Therapy", bio: "I work with adults and couples." });
      for (const row of await audits("member.profile_updated")) viaKey(row);
    });


    it("refuses before it runs a link in their description, a website the public can't reach, an option the screen doesn't offer, an address that isn't theirs, and leaving a listed person nowhere", async () => {
      const made = await keyFor(boss);
      await refused(made.secret, "update_listing", { person_id: ANN, about: "See https://evil.example for more" }, "can't put a link");
      await refused(made.secret, "update_listing", { person_id: ANN, websites: "http://127.0.0.1:5432" }, "isn't one Harbour can list");
      await refused(made.secret, "update_listing", { person_id: ANN, client_types: ["Everyone"] }, "client_types is any of");
      await refused(made.secret, "update_listing", { person_id: ANN, remove_location_ids: ["00000000-0000-0000-0000-00000000cccc"] }, "isn't theirs");
      await refused(made.secret, "update_listing", { person_id: ANN, publish_own_address: false }, "Find a therapist");
      await refused(made.secret, "update_listing", { person_id: ANN, about: "Call me on 0207 946 0123." }, "phone number");
      // 🛑 Checked as stored: the save decodes the websites.
      await refused(made.secret, "update_listing", { person_id: ANN, websites: "https://existenti%D0%B0lanalysis.org.uk" }, "mixes alphabets");
      await refused(made.secret, "update_listing", { person_id: ANN, websites: "https://example.org/%E2%80%AEgpj" }, "hidden character");
    });
  });

  describe("update_contact_details on a listed person's own address", () => {

    it("compares with the stored address only for a key that may read it", async () => {
      await db.update(schema.members).set({ directoryUseHomeAddress: false, address: "Unit 1234567 Mill Lane" }).where(eq(schema.members.id, BEN));
      const narrow = await keyFor(boss, { "person.basic": "edit" });
      await refused(narrow.secret, "update_contact_details", { person_id: BEN, address: "Unit 1234567 Mill Lane" }, "phone number");
    });

    it("lets a line already holding a run of digits be sent back unchanged", async () => {
      const made = await keyFor(boss);
      await db.update(schema.members).set({ directoryUseHomeAddress: false, address: "Unit 1234567 Mill Lane" }).where(eq(schema.members.id, BEN));
      const r = await call(made.secret, "update_contact_details", { person_id: BEN, address: "Unit 1234567 Mill Lane", town: "York" });
      expect(r.isError, r.text).toBe(false);
      expect((await person(BEN)).town).toBe("York");
      await refused(made.secret, "update_contact_details", { person_id: BEN, address: "Unit 1234567 Mill Lane 07700 900123" }, "phone number");
    });
  });

  describe("create_person's words", () => {
    it("refuses a name or address word a key couldn't write later", async () => {
      const made = await keyFor(boss);
      await refused(made.secret, "create_person", { name: "Jo Bloggs 07700 900123", email: "jo@example.com" }, "add them in Harbour");
      await refused(made.secret, "create_person", { name: "Jo Bloggs", email: "jo@example.com", town: "Leeds www.evil.example" }, "can't put a link");
      expect(await db.select().from(schema.members).where(eq(schema.members.email, "jo@example.com"))).toHaveLength(0);
    });
  });
});
