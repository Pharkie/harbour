import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { fullDayKey, longDayKey } from "../../src/lib/format.js";
import { paidToKey } from "../../src/lib/member-admin.js";
import { AUTO_RENEWAL_OFF_REFUSED } from "../../src/lib/member-status.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

// 🛑 THE OFFICE TURNS A MEMBER'S AUTO-RENEWAL OFF FOR THEM, THROUGH THE
// MEMBER'S OWN SWITCH.
//
// Somebody rings because they cannot use the website, a member has died, the
// office made a mistake. POST /api/members/:id/auto-renewal tells Stripe to
// cancel at period end by the same call the account page's switch makes
// (`switchAutoRenewal`), so the record reads "Ends" as when the member does it,
// records the reason in Activity, and emails the member when the dialog's Email
// the member box is ticked (it starts unticked for a bereavement).
//
// Stripe is faked as stripe-billing-live.integration.test.ts fakes it for the
// member's switch: `subscriptions.update` records its argument, because the
// argument is the behaviour. Email is faked at the SES boundary, as
// lapse-notice.integration.test.ts does, so the template renders for real.

type Update = { id: string; params: Record<string, unknown> };
const updates: Update[] = [];
const updateRefused = new Set<string>();

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: Error };
    subscriptions = {
      update: async (id: string, params: Record<string, unknown>) => {
        if (updateRefused.has(id)) throw new Error("No such subscription");
        updates.push({ id, params });
        return { id };
      },
    };
  }
  return { default: FakeStripe };
});

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("Turn off auto-renewal, from the member's record (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/members/[id]/auto-renewal.js");
  let membership: typeof import("../../src/services/membership.js");
  let members: typeof import("../../src/services/members.js");
  let eq: typeof import("drizzle-orm").eq;

  const SECRETARY_ID = "00000000-0000-4000-8000-00000000b001";
  const TREASURER_ID = "00000000-0000-4000-8000-00000000b002";
  const secretary = { id: SECRETARY_ID, role: "registration_admin" } as const;
  const treasurer = { id: TREASURER_ID, role: "treasurer" } as const;
  const DAY = 86_400_000;
  const PERIOD_END = new Date(Date.now() + 300 * DAY);
  let tierId = "";
  let n = 0;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/members/[id]/auto-renewal.js");
    membership = await import("../../src/services/membership.js");
    members = await import("../../src/services/members.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    updates.length = 0;
    updateRefused.clear();
    sent.length = 0;
    await db.insert(schema.members).values([
      { id: SECRETARY_ID, email: "registrar@example.org", firstName: "Rhona", lastName: "Ellery" },
      { id: TREASURER_ID, email: "treasurer@example.org", firstName: "Tobias", lastName: "Grant" },
    ]);
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** An active membership; by default auto-renewing on a live subscription. */
  const aMember = async (ms: { stripeSubscriptionId?: string | null; renewalType?: "auto" | "manual"; cancelAt?: Date | null; currentPeriodEnd?: Date } = {}) => {
    const i = n++;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `naomi-${i}@example.org`, firstName: "Naomi", lastName: "Aldridge" })
      .returning({ id: schema.members.id });
    const sub = ms.stripeSubscriptionId === undefined ? `sub_${i}` : ms.stripeSubscriptionId;
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: ms.renewalType ?? "auto",
      stripeSubscriptionId: sub,
      cancelAt: ms.cancelAt ?? null,
      startedAt: new Date(Date.now() - 60 * DAY),
      currentPeriodEnd: ms.currentPeriodEnd ?? PERIOD_END,
    });
    return { id: m!.id, sub };
  };

  const post = (id: string, body: unknown, actor: unknown = secretary) =>
    route.POST({
      params: { id },
      request: new Request(`http://localhost/api/members/${id}/auto-renewal`, { method: "POST", body: JSON.stringify(body) }),
      locals: { actor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  const rowOf = async (memberId: string) => (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId)))[0]!;
  const entriesFor = async (memberId: string) =>
    (await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId))).filter((r) => r.action === "member.autorenewal_turned_off");
  const commsFor = async (memberId: string) => db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));

  /** Nothing moved: no Stripe call, no end date, no Activity entry, no email. */
  const untouched = async (memberId: string) => {
    expect(updates).toEqual([]);
    expect((await rowOf(memberId)).cancelAt).toBeNull();
    expect(await entriesFor(memberId)).toEqual([]);
    expect(sent).toEqual([]);
  };

  it("is refused to a role without Change tier's permission, the Treasurer's included", async () => {
    const m = await aMember();
    const res = await post(m.id, { reason: "member_asked" }, treasurer);
    expect(res.status).toBe(403);
    await untouched(m.id);
  });

  it("is refused where Stripe is not collecting: a manual renewer, and one already ending", async () => {
    const manual = await aMember({ renewalType: "manual", stripeSubscriptionId: null });
    const ending = await aMember({ cancelAt: PERIOD_END });
    for (const id of [manual.id, ending.id]) {
      const res = await post(id, { reason: "member_asked" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("Nothing is renewing this membership by card.");
    }
    expect(updates).toEqual([]);
    expect(await entriesFor(manual.id)).toEqual([]);
    expect(await entriesFor(ending.id)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("is refused without a reason, or with one it does not know", async () => {
    const m = await aMember();
    for (const body of [{}, { reason: "" }, { reason: "fancied_it" }]) {
      const res = await post(m.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("Choose a reason.");
    }
    await untouched(m.id);
  });

  it("makes the member's own switch's Stripe call, and leaves the row as that switch does", async () => {
    // The office's action and the member's switch, side by side on twin
    // memberships: one call to Stripe each, the same parameter, the same row.
    const byOffice = await aMember();
    const byMember = await aMember();

    const res = await post(byOffice.id, { reason: "member_asked" });
    expect(res.status).toBe(200);
    expect(await membership.setOwnAutoRenewal({ id: byMember.id, role: "member" }, false)).toEqual({ ok: true });

    expect(updates).toEqual([
      { id: byOffice.sub, params: { cancel_at_period_end: true } },
      { id: byMember.sub, params: { cancel_at_period_end: true } },
    ]);
    const office = await rowOf(byOffice.id);
    const own = await rowOf(byMember.id);
    expect(office.cancelAt?.toISOString()).toBe(PERIOD_END.toISOString());
    expect({ status: office.status, cancelAt: office.cancelAt?.toISOString() }).toEqual({ status: own.status, cancelAt: own.cancelAt?.toISOString() });

    // The record then reads "Ends", and offers the action no more.
    const record = (await members.getMemberForAdmin(secretary, byOffice.id))!;
    expect(record.ends).toBe(true);
    expect(record.stripeCollects).toBe(false);
  });

  it("records the reason in Activity, against the member, as the staff member", async () => {
    const m = await aMember();
    await post(m.id, { reason: "office_correction" });
    const [entry] = await entriesFor(m.id);
    expect(entry!.actorLabel).toBe("Rhona Ellery");
    expect(entry!.detail).toEqual({ reason: "Correcting an office mistake", emailed: "yes" });
  });

  it("emails the member exactly when the box is ticked, whatever the reason", async () => {
    const cases = [
      { body: { reason: "member_asked", email: true }, emails: true },
      { body: { reason: "member_asked", email: false }, emails: false },
      { body: { reason: "office_correction", email: true }, emails: true },
      { body: { reason: "bereavement", email: false }, emails: false },
      { body: { reason: "bereavement", email: true }, emails: true },
      // Left out, the box takes the reason's default: unticked for a bereavement.
      { body: { reason: "office_correction" }, emails: true },
      { body: { reason: "bereavement" }, emails: false },
    ];
    for (const { body, emails } of cases) {
      const reason = JSON.stringify(body);
      sent.length = 0;
      const m = await aMember();
      const res = await post(m.id, body);
      expect(res.status, reason).toBe(200);
      expect(((await res.json()) as { emailed: boolean }).emailed, reason).toBe(emails);
      const comms = await commsFor(m.id);
      if (emails) {
        expect(sent.map((s) => s.to), reason).toEqual([`naomi-${n - 1}@example.org`]);
        expect(sent[0]!.subject).toBe(`Auto-renewal is off for your ${ORG_SHORT_NAME} membership`);
        expect(sent[0]!.text).toContain("Dear Naomi,");
        expect(comms.map((c) => c.kind), reason).toEqual(["membership-autorenewal-off"]);
      } else {
        expect(sent, reason).toEqual([]);
        expect(comms, reason).toEqual([]);
      }
      const [entry] = await entriesFor(m.id);
      expect((entry!.detail as { emailed: string }).emailed, reason).toBe(emails ? "yes" : "no");
    }
    // Unemailed, it is still turned off, in Stripe and on the row.
    expect(updates).toHaveLength(cases.length);
  });

  it("tells the member the record's Paid to, for a period ending at London midnight in BST", async () => {
    // 00:00 on 6 May 2027 in London is 23:00 UTC on 5 May. The record reads
    // the period end by its London day, so it renews on 6 May and its Paid to
    // is 5 May, and the email (and the dialog, tests/unit/auto-renewal-off)
    // must say the same.
    const m = await aMember({ currentPeriodEnd: new Date("2027-05-05T23:00:00Z") });
    const record = (await members.getMemberForAdmin(secretary, m.id))!;
    expect(record.renewalDate).toBe("2027-05-06");
    const paidTo = paidToKey(record.renewalDate)!;
    expect(fullDayKey(paidTo)).toBe("Wed 5 May 2027");

    expect((await post(m.id, { reason: "member_asked" })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(longDayKey(paidTo)).toBe("5 May 2027");
    expect(sent[0]!.text).toContain(`your membership runs to ${longDayKey(paidTo)}.`);
  });

  it("changes nothing when Stripe refuses, says so in the dialog, and records the attempt in Activity", async () => {
    // Stripe goes on charging, so an end date on the row would be untrue, and
    // so would an email saying the card won't be charged again.
    const m = await aMember();
    updateRefused.add(m.sub!);
    const res = await post(m.id, { reason: "member_asked" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(AUTO_RENEWAL_OFF_REFUSED);

    expect((await rowOf(m.id)).cancelAt).toBeNull();
    expect(sent).toEqual([]);
    expect(await commsFor(m.id)).toEqual([]);
    expect(await entriesFor(m.id), "nothing was turned off").toEqual([]);
    const refused = (await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, m.id))).filter((r) => r.action === "member.autorenewal_not_turned_off");
    expect(refused.map((r) => ({ by: r.actorLabel, detail: r.detail }))).toEqual([{ by: "Rhona Ellery", detail: { reason: "The member asked us" } }]);

    // The record still offers the action, to try again.
    expect((await members.getMemberForAdmin(secretary, m.id))!.stripeCollects).toBe(true);
  });
});
