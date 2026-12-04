import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The system emails read rather than sent, and email switched on, so a
// supervisor can be asked.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));
// Stripe's answer about a Checkout Session started for a fee, set per test.
// Whether Stripe is set up, and the Checkout a member's Pay opens, set per
// test where a test needs them.
const { closeEarlierCheckout, isStripeConfigured, createContributionCheckout } = vi.hoisted(() => ({
  closeEarlierCheckout: vi.fn(async (_id: string): Promise<"clear" | "paid" | "unknown"> => "clear"),
  isStripeConfigured: vi.fn(() => false),
  createContributionCheckout: vi.fn(async (_id: string, _opts: unknown): Promise<{ ok: true; url: string } | { ok: false; reason: "stripe_error" }> => ({ ok: false, reason: "stripe_error" })),
}));
vi.mock("../../src/services/stripe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/stripe.js")>()),
  closeEarlierCheckout,
  isStripeConfigured,
  createContributionCheckout,
}));
// A hook run as the key's register change takes the fees' lock, so a test
// can start a renewal in the seconds between its check and its save.
const { beforeFeeLock } = vi.hoisted(() => ({ beforeFeeLock: vi.fn(async (_ids: string[]) => {}) }));
vi.mock("../../src/services/accreditation-officer.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/accreditation-officer.js")>();
  return {
    ...real,
    withFeeLock: async <T>(ids: string[], fn: () => Promise<T>) => {
      await beforeFeeLock(ids);
      return real.withFeeLock(ids, fn);
    },
  };
});
vi.mock("../../src/services/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/email.js")>()),
  isEmailConfigured: () => true,
}));

const hasDb = await testDbAvailable();

// PHASE 3B'S LAST PEOPLE AND MEMBERSHIP HOLDS (services/agent-people-records.ts,
// services/agent-membership-renewals.ts), through the real middleware as an
// agent reaches them: deleting a staff note, the UKCP register, deciding a
// free first year, and a UKCP renewal's own items. Each is refused where the
// role or key lacks the gate, held showing the owner what changes, run
// through the screen's own service once allowed and audited via the key,
// voided by a change in between, and written by no dry run.
describe.skipIf(!hasDb)("MCP phase 3b, People and Membership (integration)", () => {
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
  const BEN = "00000000-0000-0000-0000-00000000aa04";
  const CAT = "00000000-0000-0000-0000-00000000aa05";
  type Staff = typeof boss | typeof ed;
  let renewalId: string;
  let draftId: string;
  let noteId: string;
  let itemId: string;
  let supervisorId: string;
  let studentTier: string;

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
    closeEarlierCheckout.mockReset();
    closeEarlierCheckout.mockImplementation(async () => "clear");
    isStripeConfigured.mockReset();
    isStripeConfigured.mockImplementation(() => false);
    createContributionCheckout.mockReset();
    beforeFeeLock.mockReset();
    await resetDb();
    const staff = [boss, boss2, ed];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      // Ben: a member registered with UKCP through the Society, in the June round.
      { id: BEN, email: "ben@example.com", firstName: "Ben", lastName: "Hart", ukcpRegistered: true },
      // Cat: applied for a free first year and confirmed her address.
      { id: CAT, email: "cat@example.com", firstName: "Cat", lastName: "Moss", emailVerifiedAt: new Date("2026-10-01T09:00:00Z") },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9500, billingInterval: "year" }).returning();
    const [student] = await db.insert(schema.membershipTiers).values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", introductoryFreeMonths: 12 }).returning();
    studentTier = student!.id;
    await db.insert(schema.memberships).values([
      { memberId: BEN, tierId: tier!.id, status: "active", renewalType: "manual", currentPeriodEnd: new Date("2027-03-01T00:00:00Z") },
      { memberId: CAT, tierId: student!.id, status: "pending", renewalType: "manual", introductoryAppliedAt: new Date("2026-09-30T09:00:00Z"), introductoryCourse: "MA in Existential Psychotherapy", introductoryInstitution: "NSPC" },
    ]);
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ memberId: BEN, year: 2026, round: "june", status: "submitted", feeAmountPennies: 5500 }).returning();
    renewalId = sub!.id;
    const [draft] = await db.insert(schema.accreditationSubmissions).values({ memberId: BEN, year: 2027, round: "june", status: "draft", feeAmountPennies: 5500 }).returning();
    draftId = draft!.id;
    const [note] = await db.insert(schema.memberNotes).values({ memberId: BEN, author: "Staff superadmin", body: "Called about his renewal." }).returning();
    noteId = note!.id;
    const [item] = await db.insert(schema.accreditationAdminItems).values({ submissionId: renewalId, visibleToMember: false, body: "Certificate seen." }).returning();
    itemId = item!.id;
    const [sv] = await db
      .insert(schema.supervisionArrangements)
      .values({ submissionId: renewalId, supervisorName: "Dr Alex Rivera", supervisorEmail: "alex@example.com", totalHours: 30, confirmedAt: new Date("2026-06-10T09:00:00Z") })
      .returning();
    supervisorId = sv!.id;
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
  const submission = async (id: string) => (await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, id)))[0]!;
  const catMembership = async () => (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, CAT)))[0]!;

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, name: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, name, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  const viaKey = (row: { actorLabel: string } | undefined) => expect(row?.actorLabel).toContain("via key Claude");

  describe("ukcp_renewal_items", () => {

    it("adds a private note at once, recorded as the key's with the request", async () => {
      const made = await keyFor(boss);
      const done = await call(made.secret, "ukcp_renewal_items", { renewal_id: renewalId, action: "add_note", note: "Chased by phone.", request: "Note that I rang Ben" });
      expect(done.isError, done.text).toBe(false);
      const items = await db.select().from(schema.accreditationAdminItems).where(eq(schema.accreditationAdminItems.body, "Chased by phone."));
      expect(items).toMatchObject([{ visibleToMember: false }]);
      const [audit] = await audits("accreditation.admin_item_added");
      viaKey(audit);
      expect(audit!.detail).toMatchObject({ keyRequest: "Note that I rang Ben" });
    });
  });

  describe("the security read's repros (sec-3b-people-1104)", () => {
    const startFeePayment = async (submissionId: string, amountPennies = 5500) =>
      (await db.insert(schema.contributions).values({ memberId: BEN, type: "registration_fee", amountPennies, status: "pending", metadata: { submissionId, checkoutSessionId: "cs_test_open" } }).returning())[0]!;

    it("SHOULD-1: the signed-in screen closes it too, and records nothing when they have just paid by card", async () => {
      const { payRegistrationFee } = await import("../../src/services/accreditation-officer.js");
      const started = await startFeePayment(renewalId);
      // Paid, and Stripe's record settled it: by card, read from the renewal.
      closeEarlierCheckout.mockImplementation(async () => {
        await db.update(schema.accreditationSubmissions).set({ feePaid: true }).where(eq(schema.accreditationSubmissions.id, renewalId));
        return "paid";
      });
      expect(await payRegistrationFee(boss, renewalId)).toMatchObject({ paid: true, byCard: true });
      expect(await db.select().from(schema.contributions).where(eq(schema.contributions.source, "manual"))).toHaveLength(0);
      await db.update(schema.accreditationSubmissions).set({ feePaid: false }).where(eq(schema.accreditationSubmissions.id, renewalId));
      closeEarlierCheckout.mockImplementation(async () => "clear");
      expect(await payRegistrationFee(boss, renewalId)).toEqual({ paid: true });
      expect(closeEarlierCheckout).toHaveBeenCalledWith(started.id);
      // Closed, not deleted: a payment landing on it anyway still has its line.
      const [closed] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, started.id));
      expect([closed?.status, typeof (closed?.metadata as Record<string, unknown>).closedAt]).toEqual(["failed", "string"]);
      expect(await audits("accreditation.fee_recorded")).toHaveLength(1);
    });

    it("SHOULD-4: a payment with no Stripe page kept on it yet, made moments ago, is one still opening: the fee isn't recorded", async () => {
      const { payRegistrationFee } = await import("../../src/services/accreditation-officer.js");
      isStripeConfigured.mockImplementation(() => true);
      const [opening] = await db.insert(schema.contributions).values({ memberId: BEN, type: "registration_fee", amountPennies: 5500, status: "pending", metadata: { submissionId: renewalId } }).returning();
      await expect(payRegistrationFee(boss, renewalId)).rejects.toThrow("couldn't be closed");
      expect(closeEarlierCheckout).not.toHaveBeenCalled();
      expect([(await submission(renewalId)).feePaid, (await db.select().from(schema.contributions).where(eq(schema.contributions.id, opening!.id)))[0]?.status]).toEqual([false, "pending"]);
      // One left that way for longer was never opened: closed, and the fee recorded.
      await db.update(schema.contributions).set({ createdAt: new Date(Date.now() - 10 * 60_000) }).where(eq(schema.contributions.id, opening!.id));
      expect(await payRegistrationFee(boss, renewalId)).toEqual({ paid: true });
      expect((await db.select().from(schema.contributions).where(eq(schema.contributions.id, opening!.id)))[0]?.status).toBe("failed");
    });
  });
});
