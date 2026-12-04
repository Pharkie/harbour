import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Saved campaign templates: create / list / load / update / delete. Pure content
// (subject + blocks); no audience is ever stored on a template.
describe.skipIf(!hasDb)("campaign templates (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  it("saves, lists, loads, updates and deletes a template", async () => {
    const blocks = [{ type: "heading" as const, text: "Hello" }, { type: "text" as const, text: "Body" }];
    const { id } = await campaigns.saveCampaignTemplate(admin, { name: "Newsletter base", subject: "Monthly", blocks });

    const list = await campaigns.listCampaignTemplates(admin);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, name: "Newsletter base" });

    const loaded = await campaigns.getCampaignTemplate(admin, id);
    expect(loaded).toMatchObject({ id, name: "Newsletter base", subject: "Monthly" });
    expect(loaded!.blocks).toHaveLength(2);

    // Update by id keeps one row.
    await campaigns.saveCampaignTemplate(admin, { id, name: "Renamed", subject: "Updated", blocks: [] });
    const after = await campaigns.listCampaignTemplates(admin);
    expect(after).toHaveLength(1);
    expect(after[0]!.name).toBe("Renamed");
    expect((await campaigns.getCampaignTemplate(admin, id))!.subject).toBe("Updated");

    await campaigns.deleteCampaignTemplate(admin, id);
    expect(await campaigns.listCampaignTemplates(admin)).toHaveLength(0);
  });

  it("requires a name", async () => {
    await expect(campaigns.saveCampaignTemplate(admin, { name: "   ", subject: "x", blocks: [] })).rejects.toMatchObject({ code: "invalid" });
  });

});
