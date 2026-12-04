import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Site search (/search): only what the public site serves can match.
describe.skipIf(!hasDb)("site search (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let search: typeof import("../../src/services/site-search.js");

  const content = (heading: string, body: string) => ({ title: heading, heading, description: "", body });

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    search = await import("../../src/services/site-search.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("finds a published page by its body, never an unpublished draft", async () => {
    const live = content("Bursary", "<p>Funding for <b>haecceity</b> studies.</p>");
    await db.insert(schema.sitePages).values([
      { slug: "bursary", draft: live, published: live },
      { slug: "secret", draft: content("Secret", "<p>haecceity draft</p>"), published: null },
    ]);
    const r = await search.searchSitePages("haecceity", { limit: 5 });
    expect(r.hits.map((h) => h.href)).toEqual(["/bursary"]);
    expect(r.hits[0]!.snippet.some((p) => p.hit)).toBe(true);
  });

  it("finds published events only, upcoming before past", async () => {
    const day = 86_400_000;
    const base = { format: "online", published: true } as const;
    await db.insert(schema.events).values([
      { ...base, slug: "past", title: "Reading group (past)", startsAt: new Date(Date.now() - 30 * day) },
      { ...base, slug: "next", title: "Reading group (next)", startsAt: new Date(Date.now() + 30 * day) },
      { ...base, slug: "hidden", title: "Reading group (draft)", startsAt: new Date(Date.now() + 5 * day), published: false },
    ]);
    const r = await search.searchSiteEvents("reading", { limit: 5 });
    expect(r.hits.map((h) => h.slug)).toEqual(["next", "past"]);
    expect(r.total).toBe(2);
  });
  it("labels a cancelled event and sorts it with the past, never as upcoming", async () => {
    const day = 86_400_000;
    const base = { format: "online", published: true } as const;
    await db.insert(schema.events).values([
      { ...base, slug: "called-off", title: "Salon (called off)", startsAt: new Date(Date.now() + 10 * day), cancelledAt: new Date() },
      { ...base, slug: "going-ahead", title: "Salon (going ahead)", startsAt: new Date(Date.now() + 20 * day) },
    ]);
    const r = await search.searchSiteEvents("salon", { limit: 5 });
    expect(r.hits.map((h) => [h.slug, h.upcoming, h.cancelled])).toEqual([
      ["going-ahead", true, false],
      ["called-off", false, true],
    ]);
  });

  it("offers no events while the Events section is offline", async () => {
    await db.insert(schema.events).values({ format: "online", published: true, slug: "salon", title: "Salon", startsAt: new Date(Date.now() + 86_400_000) });
    expect((await search.searchSiteEvents("salon", { limit: 5 })).total).toBe(1);
    await db.update(schema.appSettings).set({ sectionsOffline: '["events"]' });
    expect(await search.searchSiteEvents("salon", { limit: 5 })).toEqual({ hits: [], total: 0 });
    await db.update(schema.appSettings).set({ sectionsOffline: "[]" });
  });
});
