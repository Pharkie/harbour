import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Abandoned-cart cleanup: the recurring cron's core. Self-serve `pending`
// memberships that never completed checkout get removed once stale; admin-created
// (manual) pendings, in-flight/paid ones, recent ones, and members who hold an
// active membership are all spared. The public entry no-ops while Stripe is dormant.
describe.skipIf(!hasDb)("pending-join expiry (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let membership: typeof import("../../src/services/membership.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    membership = await import("../../src/services/membership.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());

  let tierId: string;
  const DAYS = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  // Insert a member + one membership row, returning the membership id.
  async function join(email: string, ms: Partial<typeof schema.memberships.$inferInsert>): Promise<string> {
    const [m] = await db.insert(schema.members).values({ email, firstName: "T", lastName: email }).returning({ id: schema.members.id });
    const [row] = await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "pending", renewalType: "auto", createdAt: DAYS(10), ...ms }).returning({ id: schema.memberships.id });
    return row!.id;
  }
  const exists = async (id: string) => (await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.id, id))).length > 0;

  it("removes only stale self-serve abandoned carts", async () => {
    const abandoned = await join("abandoned@example.org", {}); // pending, auto, no sub, no startedAt, 10d old → GO
    const recent = await join("recent@example.org", { createdAt: DAYS(1) }); // too recent → stay
    const manual = await join("manual@example.org", { renewalType: "manual" }); // admin-created → stay
    const subbed = await join("subbed@example.org", { stripeSubscriptionId: "sub_123" }); // in-flight/paid → stay
    const activated = await join("activated@example.org", { startedAt: DAYS(9) }); // was activated → stay

    // A member who holds an ACTIVE membership AND an old pending one — spare both.
    const [withActive] = await db.insert(schema.members).values({ email: "active@example.org", firstName: "A", lastName: "X" }).returning({ id: schema.members.id });
    const stalePendingOfActive = (await db.insert(schema.memberships).values({ memberId: withActive!.id, tierId, status: "pending", renewalType: "auto", createdAt: DAYS(10) }).returning({ id: schema.memberships.id }))[0]!.id;
    await db.insert(schema.memberships).values({ memberId: withActive!.id, tierId, status: "active", renewalType: "auto", startedAt: DAYS(30) });

    const removed = await membership.expireStalePendingJoins(7);
    expect(removed).toBe(1);
    expect(await exists(abandoned)).toBe(false);
    for (const id of [recent, manual, subbed, activated, stalePendingOfActive]) expect(await exists(id)).toBe(true);
  });

  it("files somebody whose only row was the abandoned join back as a contact, and nobody else", async () => {
    const filing = async (email: string) => (await db.select({ f: schema.members.filingState }).from(schema.members).where(eq(schema.members.email, email)))[0]!.f;
    const memberOf = async (email: string) => (await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, email)))[0]!.id;

    // A first-time joiner (created `member`, as `createJoiner` creates one) and a
    // booking contact who started a join (filed `member` by the join): both never paid.
    await join("first-timer@example.org", {});
    await join("was-contact@example.org", {});
    // A lapsed member who pressed renew and closed the tab: they have held one.
    await join("lapsed@example.org", {});
    await db.insert(schema.memberships).values({ memberId: await memberOf("lapsed@example.org"), tierId, status: "lapsed", renewalType: "manual", startedAt: DAYS(800), createdAt: DAYS(800) });
    // History only in the register: a migrated member with a period and no other row.
    await join("history@example.org", {});
    await db.insert(schema.membershipPeriods).values({ memberId: await memberOf("history@example.org"), startedAt: DAYS(900), endedAt: DAYS(500), source: "wp-import" });
    // Filed away: archiving is somebody's decision, not the join's.
    await join("archived@example.org", {});
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.email, "archived@example.org"));

    expect(await membership.expireStalePendingJoins(7)).toBe(5);
    expect(await filing("first-timer@example.org")).toBe("contact");
    expect(await filing("was-contact@example.org")).toBe("contact");
    expect(await filing("lapsed@example.org")).toBe("member");
    expect(await filing("history@example.org")).toBe("member");
    expect(await filing("archived@example.org")).toBe("archived");
  });

  it("respects the grace window length", async () => {
    const id = await join("five-days@example.org", { createdAt: DAYS(5) });
    expect(await membership.expireStalePendingJoins(7)).toBe(0); // 5 < 7 → kept
    expect(await membership.expireStalePendingJoins(3)).toBe(1); // 5 > 3 → removed
    expect(await exists(id)).toBe(false);
  });

  it("expireAbandonedJoins no-ops while Stripe is dormant", async () => {
    const id = await join("would-go@example.org", {});
    expect(await membership.expireAbandonedJoins()).toEqual({ stripeLive: false, expired: 0 });
    expect(await exists(id)).toBe(true); // untouched — dormant gate
  });
});
