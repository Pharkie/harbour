import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A TIER THAT CARRIES NO FIND A THERAPIST LISTING: student members are not
 * qualified, so they cannot list themselves until they are.
 *
 * The rule is `membership_tiers.directory_listing_included`, read in one file
 * (services/directory-eligibility.ts) in two forms. These tests exercise BOTH
 * forms against the same fixtures, because the failure mode is the two
 * answering differently: one screen telling a member they are listed while the
 * public page cannot see them.
 */
describe.skipIf(!hasDb)("a tier can withhold a Find a therapist listing (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let directory: typeof import("../../src/services/directory.js");
  let eligibility: typeof import("../../src/services/directory-eligibility.js");
  let account: typeof import("../../src/services/account.js");
  let eq: typeof import("drizzle-orm").eq;

  /** The two tiers every case here needs: one that lists, one that does not. */
  let listingTierId: string;
  let excludedTierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    directory = await import("../../src/services/directory.js");
    eligibility = await import("../../src/services/directory-eligibility.js");
    account = await import("../../src/services/account.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    await resetDb();
  });

  /**
   * A member who would be listed on every OTHER count: opted in, placeable,
   * holding a live membership. The only variable is the tier.
   *
   * Placeable matters — `updateOwnProfile` refuses an opt-in for somebody with
   * nowhere to be found, so a fixture without a postcode would pass the "cannot
   * opt in" test for the wrong reason and prove nothing.
   */
  async function member(email: string, tierId: string, optIn: boolean): Promise<string> {
    const [m] = await db
      .insert(schema.members)
      .values({
        email,
        firstName: "Sam",
        lastName: email.split("@")[0]!,
        slug: email.split("@")[0]!,
        postcode: "N5 1AA",
        town: "London",
        directoryOptIn: optIn,
        directoryUseHomeAddress: true,
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active" });
    return m!.id;
  }

  beforeEach(async () => {
    await resetDb();
    const [listing] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", directoryListingIncluded: true })
      .returning({ id: schema.membershipTiers.id });
    const [excluded] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", directoryListingIncluded: false })
      .returning({ id: schema.membershipTiers.id });
    listingTierId = listing!.id;
    excludedTierId = excluded!.id;
  });

  it("keeps a member on an excluded tier out of the public directory, opt-in and all", async () => {
    await member("qualified@example.org", listingTierId, true);
    await member("student@example.org", excludedTierId, true);

    const { entries } = await directory.listDirectory();
    expect(entries.map((e) => e.slug)).toEqual(["qualified"]);
    expect(await directory.listedTherapistCount()).toBe(1);
    // The profile page and the enquiry route ask the same predicate, so both
    // have to agree — a listing nobody can find but everybody can link to is
    // the half-fix this would otherwise ship.
    expect(await directory.getDirectoryProfile("student")).toBeNull();
    expect(await directory.listedMemberIdBySlug("student")).toBeNull();
  });

  it("refuses the opt-in itself, so a hand-rolled POST answers the same as the hidden switch", async () => {
    const id = await member("student@example.org", excludedTierId, false);
    const actor = { id, role: "member" as const };

    const result = await account.updateOwnProfile(actor, { directoryOptIn: true });
    // The save is not discarded — the rest of a profile edit still applies, the
    // way the address refusal behaves. Only the switch is refused, and it says so.
    expect(result.ok).toBe(true);
    expect(result.ok && result.optInBlockedReason).toMatch(/qualified members/);

    const [row] = await db.select({ optIn: schema.members.directoryOptIn }).from(schema.members).where(eq(schema.members.id, id));
    expect(row!.optIn, "the column must not have been written").toBe(false);
    expect((await account.getAccountSummary(actor))!.listingAllowed).toBe(false);
    expect(await eligibility.mayListInDirectory(id)).toBe(false);
  });

  /**
   * 🛑 ONLY THE MEMBER OPTS IN. The office may take a listing
   * down, never put one up, on any tier and at creation too: listing publishes
   * a name, a town and a map pin, and that is the member's choice.
   */
  it("refuses the office listing anyone, but lets it unlist", async () => {
    const members = await import("../../src/services/members.js");
    const staff = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };
    const optIn = async (id: string) => (await db.select({ o: schema.members.directoryOptIn }).from(schema.members).where(eq(schema.members.id, id)))[0]?.o;

    const qualified = await member("qualified@example.org", listingTierId, false);
    await expect(members.updateMember(staff, qualified, { directoryOptIn: true })).rejects.toThrow(members.STAFF_LISTING_REFUSED);
    expect(await optIn(qualified)).toBe(false);
    await expect(members.createMember(staff, { name: "Born Listed", email: "born@example.org", postcode: "N5 1AA", ...({ directoryOptIn: true } as object) })).rejects.toThrow(members.STAFF_LISTING_REFUSED);

    const listed = await member("listed@example.org", listingTierId, true);
    await members.updateMember(staff, listed, { directoryOptIn: false });
    expect(await optIn(listed)).toBe(false);

    // The member themselves, signed in on the staff screen, is not "anyone else".
    const self = { id: qualified, role: "superadmin" as const };
    await members.updateMember(self, qualified, { directoryOptIn: true });
    expect(await optIn(qualified)).toBe(true);

    const student = await member("student@example.org", excludedTierId, false);
    expect((await members.getMemberForAdmin(staff, student))!.directoryListingAllowed).toBe(false);
  });
});
