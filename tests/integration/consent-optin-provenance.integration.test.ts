import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { allSubscribed } from "../../src/lib/email-prefs.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Opting back in has to record WHEN and HOW, on every route that can do it.
//
// Live members were found opted in with no date and no source.
// `backfill-consent-provenance.ts` repairs the historic rows; this pins the
// write paths that would drain the repair. Every route in
// services/email-prefs.ts that sets `marketingOptIn` and `unsubscribedAt` must
// set the provenance columns too, or a member who opts back in becomes
// opted-in with no date and still carrying
// `import:wordpress:no-consent-record`, a record stating the opposite of what
// just happened.
//
// The rules, and each is asserted rather than described:
//   1. turning on records a date and a source;
//   2. turning off does NOT erase them — `unsubscribed_at` records the
//      withdrawal, and the consent before it still happened;
//   3. re-saving an unchanged form does NOT move the date, because reaffirming
//      nothing is not consenting again;
//   4. a row with no provenance gets one, even if it was already opted in. That
//      is the backfill's own repair path.
describe.skipIf(!hasDb)("marketing opt-in provenance (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let prefs: typeof import("../../src/services/email-prefs.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let memberId: string;

  const read = async () => {
    const [row] = await db
      .select({
        optIn: schema.members.marketingOptIn,
        at: schema.members.marketingOptInAt,
        source: schema.members.marketingOptInSource,
        unsubscribedAt: schema.members.unsubscribedAt,
      })
      .from(schema.members)
      .where(eq(schema.members.id, memberId))
      .limit(1);
    return row!;
  };

  beforeAll(async () => {
    db = await getTestDb();
    prefs = await import("../../src/services/email-prefs.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    await resetDb();
  });

  beforeEach(async () => {
    await db.delete(schema.members).where(eq(schema.members.email, "provenance@example.org"));
    // The shape prod is actually in: opted in, by nothing, on no date — and
    // carrying the source the backfill gives someone it could not evidence.
    const [row] = await db
      .insert(schema.members)
      .values({
        email: "provenance@example.org",
        firstName: "Prov",
        lastName: "Enance",
        marketingOptIn: false,
        marketingOptInSource: "import:wordpress:no-consent-record",
      })
      .returning({ id: schema.members.id });
    memberId = row!.id;
  });

  it("records a date and a source when the member opts back in", async () => {
    await prefs.setMarketingByMember(memberId, true, allSubscribed());
    const after = await read();
    expect(after.optIn).toBe(true);
    expect(after.unsubscribedAt).toBeNull();
    expect(after.at).toBeInstanceOf(Date);
    // The stale source must be REPLACED, not merely joined by a date. A row
    // reading "opted in" and "no consent record" at once is worse than either.
    expect(after.source).toBe("email-preferences:token");
  });

  it("names the route that was used, so the three are distinguishable", async () => {
    await prefs.setMemberMarketingMaster({ id: memberId, role: "superadmin" } as never, memberId, true);
    expect((await read()).source).toBe("admin:member-record");
  });

  it("keeps the consent record when the member opts out", async () => {
    await prefs.setMarketingByMember(memberId, true, allSubscribed());
    const consented = await read();
    await prefs.setMarketingByMember(memberId, false, allSubscribed());
    const after = await read();
    expect(after.optIn).toBe(false);
    expect(after.unsubscribedAt).toBeInstanceOf(Date);
    expect(after.at?.getTime()).toBe(consented.at?.getTime());
    expect(after.source).toBe(consented.source);
  });

  it("does not move the date when an unchanged form is saved again", async () => {
    await prefs.setMarketingByMember(memberId, true, allSubscribed());
    const first = await read();
    await new Promise((r) => setTimeout(r, 20));
    await prefs.setMarketingByMember(memberId, true, allSubscribed());
    const second = await read();
    expect(second.at?.getTime()).toBe(first.at?.getTime());
  });

  it("repairs a row that is opted in with no provenance at all", async () => {
    await db
      .update(schema.members)
      .set({ marketingOptIn: true, marketingOptInAt: null, marketingOptInSource: null })
      .where(eq(schema.members.id, memberId));
    await prefs.setMarketingByMember(memberId, true, allSubscribed());
    const after = await read();
    expect(after.at).toBeInstanceOf(Date);
    expect(after.source).toBe("email-preferences:token");
  });
});
