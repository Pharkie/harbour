import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// THE PUBLIC DIRECTORY LISTS CURRENT MEMBERS, NOT FORMER ONES. The opt-in alone
// is not enough: archiving, which clears it, happens two years after a lapse.
//
// The directory is the Society telling the public these people are its members.
// A former member listed there is a claim the Society is making on their behalf
// that is no longer true.

describe.skipIf(!hasDb)("the public directory checks membership (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let dir: typeof import("../../src/services/directory.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    dir = await import("../../src/services/directory.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** An opted-in, placeable, listable person holding a membership of `status`. */
  const listed = async (
    last: string,
    status: "active" | "pending" | "lapsed" | "cancelled" | null,
    opts: { membership?: Record<string, unknown>; member?: Record<string, unknown> } = {},
  ) => {
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `${last.toLowerCase()}@example.org`,
        firstName: "Dana",
        lastName: last,
        slug: last.toLowerCase(),
        directoryOptIn: true,
        town: "Bristol",
        country: "United Kingdom",
        latitude: 51.4545,
        longitude: -2.5879,
        ...opts.member,
      })
      .returning({ id: schema.members.id });
    if (status) await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status, ...opts.membership });
    return m!.id;
  };

  const YEAR_AHEAD = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  const YEAR_AGO = new Date(Date.now() - 365 * 24 * 3600 * 1000);

  const listedNames = async () => (await dir.listDirectory()).entries.map((e) => e.last);

  it("lists a current member, and no lapsed, cancelled, pending or membership-less person, in the list, count or search", async () => {
    await listed("Active", "active");
    await listed("Lapsed", "lapsed");
    await listed("Cancelled", "cancelled");
    // The first payment has not landed.
    await listed("Pending", "pending");
    // An event attendee or contact who has an opt-in from somewhere.
    await listed("Attendee", null);

    expect(await listedNames()).toEqual(["Active"]);
    // The count and the name search share the rule, so they cannot disagree.
    expect(await dir.listedTherapistCount()).toBe(1);
    expect(await dir.hasNameMatch("Active")).toBe(true);
    expect(await dir.hasNameMatch("Lapsed"), "a former member must not surface in search either").toBe(false);
  });

  /**
   * 🛑 "CANCELLED" IS NOT THE SAME QUESTION AS "OVER": paid-through counts. A
   * real cancellation sets `status = 'cancelled'` on the day of the click and
   * `cancel_at` to the end of the period already paid for. The member's
   * /account page says their listing is live until then, and this is the query
   * that has to agree with it.
   */
  it("keeps a cancelled membership listed until the date it was paid up to, in the list, count and search", async () => {
    await listed("Paidthrough", "cancelled", { membership: { cancelAt: YEAR_AHEAD, currentPeriodEnd: YEAR_AHEAD } });
    await listed("Ranout", "cancelled", { membership: { cancelAt: YEAR_AGO, currentPeriodEnd: YEAR_AGO } });
    // No cancel_at: the period end decides.
    await listed("Periodonly", "cancelled", { membership: { currentPeriodEnd: YEAR_AHEAD } });

    expect((await listedNames()).sort()).toEqual(["Paidthrough", "Periodonly"]);
    expect(await dir.listedTherapistCount()).toBe(2);
    expect(await dir.hasNameMatch("Paidthrough")).toBe(true);
    expect(await dir.hasNameMatch("Ranout")).toBe(false);
  });

  // 🛑 Archived and erased are refused on their own terms, not by the
  // membership half happening to say no: a record archived by an import or an
  // older path need not carry a cleared opt-in.
  it("does not list an archived or erased record, whatever the membership says", async () => {
    await listed("Filedaway", "cancelled", {
      membership: { cancelAt: YEAR_AHEAD, currentPeriodEnd: YEAR_AHEAD },
      member: { filingState: "archived", archivedAt: new Date() },
    });
    await listed("Merged", "cancelled", {
      membership: { cancelAt: YEAR_AHEAD, currentPeriodEnd: YEAR_AHEAD },
      member: { deletedAt: new Date() },
    });
    await listed("Stillhere", "cancelled", { membership: { cancelAt: YEAR_AHEAD, currentPeriodEnd: YEAR_AHEAD } });

    const names = await listedNames();
    expect(names).toContain("Stillhere");
    expect(names, "archived is out, opt-in or no opt-in").not.toContain("Filedaway");
    expect(names).not.toContain("Merged");
    expect(await dir.listedTherapistCount()).toBe(1);
  });
});
