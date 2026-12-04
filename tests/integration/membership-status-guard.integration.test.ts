import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 THE RECORD'S STATUS SAVE MUST NOT FIGHT STRIPE.
//
// Save membership writes `memberships.status` and calls nobody. On a membership
// Stripe is still charging, "Auto-renewal off" left the subscription running,
// and on the renewal date the paid invoice set the row back to Active with a new
// year and a receipt; "Former member (lapsed)" ended access at once while the
// card kept being charged. So the save refuses both there (`stripeCollects`),
// through the ROUTE, and the refusal is the whole save.
//
// And what the save does change, it now writes to Activity.
describe.skipIf(!hasDb)("the record's membership save (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let route: typeof import("../../src/pages/api/members/[id].js");
  let schema: typeof import("../../src/db/schema/index.js");
  let lib: typeof import("../../src/lib/member-status.js");
  let eq: typeof import("drizzle-orm").eq;

  const ACTOR_ID = "00000000-0000-4000-8000-00000000a001";
  const actor = { id: ACTOR_ID, role: "superadmin" } as unknown as Parameters<typeof import("../../src/services/members.js").updateMember>[0];
  const DAY = 86_400_000;
  let tierId = "";

  const aMember = async (email: string, ms: { stripeSubscriptionId?: string | null; renewalType?: "auto" | "manual"; cancelAt?: Date | null }) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Ola", lastName: email.split("@")[0]! }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: ms.renewalType ?? "auto",
      stripeSubscriptionId: ms.stripeSubscriptionId ?? null,
      cancelAt: ms.cancelAt ?? null,
      startedAt: new Date(Date.now() - 60 * DAY),
      currentPeriodEnd: new Date(Date.now() + 300 * DAY),
    });
    return m!.id;
  };
  const rowOf = async (memberId: string) => (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId)))[0]!;
  const entries = async (memberId: string) =>
    (await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId))).filter((r) => r.action === "member.membership_updated");

  const patch = (id: string, body: unknown) =>
    route.PATCH({
      params: { id },
      request: new Request(`http://localhost/api/members/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
      locals: { actor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    route = await import("../../src/pages/api/members/[id].js");
    schema = await import("../../src/db/schema/index.js");
    lib = await import("../../src/lib/member-status.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: ACTOR_ID, email: "office@example.org", firstName: "Office", lastName: "Staff" });
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  it("refuses Auto-renewal off and Former member on a membership Stripe is still charging, naming why", async () => {
    const id = await aMember("charged@example.org", { stripeSubscriptionId: "sub_charging" });
    for (const storedStatus of ["cancelled", "lapsed"]) {
      const res = await patch(id, { storedStatus });
      expect(res.status, storedStatus).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(lib.STATUS_FOLLOWS_STRIPE);
    }
    expect((await rowOf(id)).status).toBe("active");
    expect(await entries(id)).toEqual([]);
  });

  it("refuses the WHOLE save, so nothing else on the tab is half-written", async () => {
    const id = await aMember("whole@example.org", { stripeSubscriptionId: "sub_whole" });
    const res = await patch(id, { ukcpRegistered: true, storedStatus: "cancelled", renewalDate: "2031-01-01" });
    expect(res.status).toBe(400);
    const [m] = await db.select({ ukcp: schema.members.ukcpRegistered }).from(schema.members).where(eq(schema.members.id, id));
    expect(m!.ukcp).toBe(false);
    expect((await rowOf(id)).currentPeriodEnd?.toISOString().slice(0, 10)).not.toBe("2031-01-01");
  });

  it("says so on the record, which offers the ending only where nobody is charging", async () => {
    const charged = await aMember("record-charged@example.org", { stripeSubscriptionId: "sub_rec" });
    const manual = await aMember("record-manual@example.org", { renewalType: "manual" });
    expect((await members.getMemberForAdmin(actor, charged))!.stripeCollects).toBe(true);
    expect((await members.getMemberForAdmin(actor, manual))!.stripeCollects).toBe(false);
  });

  it("lets the office end a membership nobody bills, and one whose cancel Stripe already has", async () => {
    const manual = await aMember("manual@example.org", { renewalType: "manual" });
    const ending = await aMember("ending@example.org", { stripeSubscriptionId: "sub_ending", cancelAt: new Date(Date.now() + 300 * DAY) });
    expect((await patch(manual, { storedStatus: "cancelled" })).status).toBe(200);
    expect((await patch(ending, { storedStatus: "lapsed" })).status).toBe(200);
    expect((await rowOf(manual)).status).toBe("cancelled");
    expect((await rowOf(ending)).status).toBe("lapsed");
  });

  it("writes a status or renewal-date change to Activity, by field, and an untouched save writes nothing", async () => {
    const id = await aMember("audited@example.org", { renewalType: "manual" });
    const shown = (await members.getMemberForAdmin(actor, id))!.renewalDate!;

    // What Save membership sends when nothing was changed.
    await members.updateMember(actor, id, { ukcpRegistered: false, storedStatus: "active", renewalDate: shown });
    expect(await entries(id)).toEqual([]);

    await members.updateMember(actor, id, { ukcpRegistered: false, storedStatus: "cancelled", renewalDate: shown });
    await members.updateMember(actor, id, { ukcpRegistered: false, storedStatus: "cancelled", renewalDate: "2031-01-01" });
    const written = await entries(id);
    expect(written.map((e) => e.detail).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { fields: ["currentPeriodEnd"] },
      { fields: ["status"] },
    ]);
    expect(written.every((e) => e.actorId === ACTOR_ID)).toBe(true);
  });
});
