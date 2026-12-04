import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 SWITCHING THE LISTING ON PUBLISHES THE HOME ADDRESS, RATHER THAN REFUSING,
// when a placeable home address is the only thing missing. Both the address and
// practice-location controls live on the public profile, which renders nothing
// until the listing is on, so a refusal would name fixes the member cannot reach.
//
// Publishing it is what flicking the switch asks for; the directory shows the
// district and never the full postcode.
describe.skipIf(!hasDb)("switching the listing on with an unpublished home address (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  const actorFor = (id: string) => ({ id, role: "member" as const });

  const read = async (id: string) => {
    const [m] = await db
      .select({ optIn: schema.members.directoryOptIn, useHome: schema.members.directoryUseHomeAddress })
      .from(schema.members)
      .where(eq(schema.members.id, id));
    return m!;
  };

  const member = async (values: Record<string, unknown>) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: `m${Math.floor(performance.now() * 1000)}@example.org`, firstName: "A", lastName: "Member", ...values })
      .returning({ id: schema.members.id });
    return m!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("🛑 publishes the home address instead of refusing, when that is the only thing missing", async () => {
    const id = await member({ postcode: "N5 1AA", directoryOptIn: false, directoryUseHomeAddress: false });

    const res = await account.updateOwnProfile(actorFor(id), { directoryOptIn: true });

    expect(res.ok).toBe(true);
    expect((res as { optInBlockedReason?: string }).optInBlockedReason, "no refusal — the fix was applied").toBeUndefined();
    const after = await read(id);
    expect(after.optIn, "they are listed").toBe(true);
    expect(after.useHome, "and their own address is what places them").toBe(true);
  });

  it("still refuses when there is genuinely nowhere to be, and does not publish an empty address", async () => {
    const id = await member({ directoryOptIn: false, directoryUseHomeAddress: false });

    const res = await account.updateOwnProfile(actorFor(id), { directoryOptIn: true });

    expect(res.ok).toBe(true);
    const reason = (res as { optInBlockedReason?: string }).optInBlockedReason;
    expect(reason, "refused, because there is no address to publish").toBeTruthy();
    // The advice must name a screen they can actually open while unlisted.
    expect(reason).toContain("Account details");
    expect(reason, "never the public profile, which does not render for them").not.toContain("practice location");
    const after = await read(id);
    expect(after.optIn).toBe(false);
    expect(after.useHome, "nothing was flipped on the way out").toBe(false);
  });

  it("leaves a member who already publishes a practice location alone", async () => {
    const id = await member({ postcode: "N5 1AA", directoryOptIn: false, directoryUseHomeAddress: false });
    await db.insert(schema.memberWorkLocations).values({ memberId: id, postcode: "SW4 7AA", label: "Clapham" });

    const res = await account.updateOwnProfile(actorFor(id), { directoryOptIn: true });

    expect(res.ok).toBe(true);
    const after = await read(id);
    expect(after.optIn).toBe(true);
    expect(after.useHome, "their practice address already placed them; the home stays private").toBe(false);
  });
});
