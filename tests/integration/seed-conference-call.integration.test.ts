import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 AN OPEN SEEDED CALL HAS ITS EMAILS. `seedConferenceCall` sets the
// conference's `proposals_close_on` through `setProposalsCloseOn`, the one step
// that schedules the call's emails (`syncConferenceCalls`). Written straight
// into the column, a fresh database would show "Calls for proposals · 0" beside
// an open call. This asserts what the service makes.
describe.skipIf(!hasDb)("the seeded conference's call for proposals (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let seed: typeof import("../../src/db/seed-conference-call.js");
  let calls: typeof import("../../src/services/conference-calls.js");
  let eq: typeof import("drizzle-orm").eq;

  // The seed's own actor is nobody in particular; the conference's organiser is
  // a person, and the one the emails go in the name of.
  const actor = { role: "superadmin" as const };
  const connie = { id: "00000000-0000-0000-0000-00000000c0b1", role: "conference_organiser" as const };
  let eventId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    seed = await import("../../src/db/seed-conference-call.js");
    calls = await import("../../src/services/conference-calls.js");
    ({ eq } = await import("drizzle-orm"));
  });

  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    // The audience the call is addressed to: resetDb truncates saved_views.
    await db.insert(schema.savedViews).values({ name: "Active members", scope: "system", filter: { categories: ["member"], status: "Active" }, position: 1 });
    // The seed's own conference: its slug, and 88 days out as seed.ts has it.
    const [ev] = await db
      .insert(schema.events)
      .values({
        slug: "annual-conference-2026",
        title: "Society Annual Conference 2026",
        category: "conference",
        published: true,
        startsAt: new Date(Date.now() + 88 * 86_400_000),
      })
      .returning({ id: schema.events.id });
    eventId = ev!.id;
    await db.insert(schema.members).values({ id: connie.id, email: "connie@example.org", firstName: "Connie", lastName: "Ferris" });
    await grantRoles(connie.id, ["conference_organiser"]);
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId, memberId: connie.id, position: 0 });
  });

  it("opens the call through the service, so its emails are scheduled", async () => {
    expect(await seed.seedConferenceCall(actor)).toBe(3);

    const [ev] = await db.select({ closeOn: schema.events.proposalsCloseOn }).from(schema.events).where(eq(schema.events.id, eventId));
    expect(ev!.closeOn, "the call should be open").not.toBeNull();

    // Closing 21 days out, the call's own email (12 weeks before) has gone by
    // and the reminder (2 weeks before) is still ahead: the service's rule, not
    // the seed's, which is the point.
    const rows = await db.select().from(schema.eventProposalCalls).where(eq(schema.eventProposalCalls.eventId, eventId));
    expect(rows.map((c) => c.kind)).toEqual(["reminder"]);
    expect(rows[0]!.campaignId, "each call is a real scheduled campaign").not.toBeNull();

    // In the organiser's name, so the Emails tab reads it as going out rather
    // than "Needs a conference organiser".
    expect(rows[0]!.scheduledBy).toBe(connie.id);
    const view = await calls.listConferenceCalls(connie, eventId);
    expect(view.calls.map((c) => c.status)).toEqual(["scheduled"]);
  });
});
