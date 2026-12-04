import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * "Got a question? Contact the organiser" on the public event page.
 *
 * 🛑 NO ORGANISER, NO FORM. Switched on with nobody set as organiser, the
 * page would draw the form and every enquiry would then fail with "Sorry,
 * we couldn't send that just now", because the relay has nobody to send to.
 * The page reads `contactFormEnabled` off the public event, so that is what
 * is pinned here, from both public readers, alongside the relay's own lookup.
 * "Somebody to reach" is counted from the organisers LIST (`event_organisers`),
 * not the first-organiser mirror column.
 */
describe.skipIf(!hasDb)("the event page's enquiry form (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let events: typeof import("../../src/services/events.js");

  const organiserId = "00000000-0000-0000-0000-0000000e0a01";
  let eventId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    events = await import("../../src/services/events.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: organiserId, email: "organiser@example.org", firstName: "Orla", lastName: "Ganiser" });
    const startsAt = new Date(Date.now() + 30 * 86_400_000);
    const [row] = await db
      .insert(schema.events)
      .values({ title: "Annual conference", slug: "annual-conference", startsAt, endsAt: new Date(startsAt.getTime() + 8 * 3_600_000), published: true, contactFormEnabled: true })
      .returning({ id: schema.events.id });
    eventId = row!.id;
  });

  const shown = async () => ({
    bySlug: (await events.getEventBySlug("annual-conference"))?.contactFormEnabled,
    byId: (await events.getEventById(eventId))?.contactFormEnabled,
  });
  const addOrganiser = () => db.insert(schema.eventPeople).values({ role: "host" as const, eventId, memberId: organiserId, position: 0 });

  it("is not drawn while nobody is set as organiser, though it is switched on", async () => {
    expect(await shown()).toEqual({ bySlug: false, byId: false });
    expect(await events.getEventOrganisers(eventId)).toEqual([]);
  });

  it("is drawn once an organiser is set, and reaches them", async () => {
    await addOrganiser();
    expect(await shown()).toEqual({ bySlug: true, byId: true });
    expect(await events.getEventOrganisers(eventId)).toEqual([{ email: "organiser@example.org", firstName: "Orla" }]);
  });

  it("goes when the organiser's record is erased, and the switch stays on", async () => {
    await addOrganiser();
    await db.delete(schema.members).where(drizzle.eq(schema.members.id, organiserId));
    expect(await shown()).toEqual({ bySlug: false, byId: false });
    const [row] = await db.select({ on: schema.events.contactFormEnabled }).from(schema.events).where(drizzle.eq(schema.events.id, eventId));
    expect(row!.on).toBe(true);
  });
});
