import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { STAFF_ROLES } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A SHARED VIEW IS AN AUDIENCE OTHER PEOPLE'S SENDS POINT AT: a campaign, an
 * event's reminder to book, a journal call. Deleting one leaves those sends
 * resolving to nobody, so only a superadmin deletes it; a personal view is
 * still its owner's to delete.
 */
describe.skipIf(!hasDb)("deleting a saved view (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let views: typeof import("../../src/services/saved-views.js");
  let eq: typeof import("drizzle-orm").eq;

  const staffId = "00000000-0000-4000-8000-0000000051ee";
  const actor = (role: string) => ({ id: staffId, role }) as never;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    views = await import("../../src/services/saved-views.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: staffId, email: "office@example.org", firstName: "Ruth", lastName: "Okoro" });
  });

  const view = async (scope: "shared" | "personal") => {
    const [v] = await db
      .insert(schema.savedViews)
      .values({ name: "Donors who aren't members", scope, ownerId: scope === "personal" ? staffId : null, filter: {} as never })
      .returning({ id: schema.savedViews.id });
    return v!.id;
  };
  const exists = async (id: string) => (await db.select().from(schema.savedViews).where(eq(schema.savedViews.id, id))).length === 1;

  it.each(STAFF_ROLES.filter((r) => r !== "superadmin"))("refuses %s a shared view, and the view stays", async (role) => {
    const id = await view("shared");
    await expect(views.deleteSavedView(actor(role), id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await exists(id)).toBe(true);
  });

  it("lets a superadmin delete a shared view", async () => {
    const id = await view("shared");
    expect(await views.deleteSavedView(actor("superadmin"), id)).toBe(true);
    expect(await exists(id)).toBe(false);
  });

  it("refuses while a scheduled email goes to the view, and names it", async () => {
    const id = await view("shared");
    const [ev] = await db.insert(schema.events).values({ title: "Spring workshop", slug: "spring-workshop", startsAt: new Date(Date.now() + 30 * 86_400_000), published: true }).returning({ id: schema.events.id });
    const [reminder] = await db
      .insert(schema.eventReminders)
      .values({ eventId: ev!.id, kind: "book", audienceViewId: id, audienceLabel: "Donors who aren't members", offsetDays: 7, sendAt: new Date(Date.now() + 23 * 86_400_000) })
      .returning({ id: schema.eventReminders.id });
    await db.insert(schema.emailCampaigns).values({ subject: "Call for papers", audienceViewId: id, status: "draft", scheduledAt: new Date(Date.now() + 86_400_000) });
    // A draft nobody has scheduled, and a sent campaign, hold nothing up.
    await db.insert(schema.emailCampaigns).values([
      { subject: "Unscheduled draft", audienceViewId: id, status: "draft" },
      { subject: "Last spring's newsletter", audienceViewId: id, status: "sent" },
    ]);

    await expect(views.deleteSavedView(actor("superadmin"), id)).rejects.toMatchObject({
      code: "invalid",
      message: `"Donors who aren't members" is the audience of 2 scheduled emails. Choose another audience for them first.`,
    });
    expect(await exists(id)).toBe(true);

    await db.delete(schema.eventReminders).where(eq(schema.eventReminders.id, reminder!.id));
    await expect(views.deleteSavedView(actor("superadmin"), id)).rejects.toThrow(/of a scheduled email\. Choose another audience for it first/);
    await db.update(schema.emailCampaigns).set({ scheduledAt: null }).where(eq(schema.emailCampaigns.audienceViewId, id));
    expect(await views.deleteSavedView(actor("superadmin"), id)).toBe(true);
  });

  it("still lets the owner delete their own personal view", async () => {
    const id = await view("personal");
    expect(await views.deleteSavedView(actor("emails_admin"), id)).toBe(true);
    expect(await exists(id)).toBe(false);
  });
});
