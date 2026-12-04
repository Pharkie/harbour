import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EMPTY_PEOPLE_FILTERS, matchesPeopleFilter, type FilterablePerson } from "../../src/lib/people-filter.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// WHO GETS AN EMAIL IS WHAT THE SAVER SAW. The People search reads town,
// postcode and practice only for a role that reads contact details; a saved
// view with a search typed in is also an email audience, so it resolves the
// search as the saver's own list did, whoever sends to it.
describe.skipIf(!hasDb)("a saved view's search, as an audience (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let savedViews: typeof import("../../src/services/saved-views.js");
  let audience: typeof import("../../src/services/campaigns-audience.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    savedViews = await import("../../src/services/saved-views.js");
    audience = await import("../../src/services/campaigns-audience.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  let n = 0;
  const person = async (email: string, extra: Partial<typeof schema.members.$inferInsert> = {}) =>
    (await db.insert(schema.members).values({ email, firstName: "P", lastName: `${n++}`, ...extra }).returning({ id: schema.members.id }))[0]!.id;

  it("the Emails admin saves “Cambridge”: the audience is their list, name and email matches only", async () => {
    const byTown = await person("lives-there@example.com", { town: "Cambridge", postcode: "EC1A 1BB" });
    const byEmail = await person("cambridge.reader@example.com", { town: "Leeds" });
    await person("elsewhere@example.com", { town: "York" });

    const emails = { id: await person("emails@example.com"), role: "emails_admin" as const };
    const registrar = { id: await person("registrar@example.com"), role: "registration_admin" as const };

    // What each one's own People list shows for the search.
    const listed = async (who: typeof emails | typeof registrar) =>
      (await members.listMembers(who))
        .filter((r) => matchesPeopleFilter(r as unknown as FilterablePerson, { ...EMPTY_PEOPLE_FILTERS, q: "Cambridge" }))
        .map((r) => r.id)
        .sort();
    expect(await listed(emails)).toEqual([byEmail]);
    expect(await listed(registrar)).toEqual([byTown, byEmail].sort());

    await savedViews.createSavedView(emails, { name: "Cambridge (Emails)", filter: { q: "Cambridge" }, scope: "shared" });
    await savedViews.createSavedView(registrar, { name: "Cambridge (Registrar)", filter: { q: "Cambridge" }, scope: "shared" });

    const views = await audience.mailableSharedViews();
    const ids = (name: string) => [...(views.find((v) => v.name === name)?.memberIds ?? [])].sort();
    expect(ids("Cambridge (Emails)")).toEqual(await listed(emails));
    expect(ids("Cambridge (Registrar)")).toEqual(await listed(registrar));
  });

  it("a shared view gives one answer to every role: its count on each list equals its audience", async () => {
    const byTown = await person("lives-there@example.com", { town: "Cambridge", postcode: "EC1A 1BB" });
    await person("cambridge.reader@example.com", { town: "Leeds" });
    await person("elsewhere@example.com", { town: "York" });
    const emails = { id: await person("emails@example.com"), role: "emails_admin" as const };
    const registrar = { id: await person("registrar@example.com"), role: "registration_admin" as const };
    await savedViews.createSavedView(emails, { name: "Cambridge (Emails)", filter: { q: "Cambridge" }, scope: "shared" });
    await savedViews.createSavedView(registrar, { name: "Cambridge (Registrar)", filter: { q: "Cambridge" }, scope: "shared" });
    const audiences = await audience.mailableSharedViews();

    // What a viewer's People list counts for a view: the server's ids when it
    // sent them, else its own rows read as the saver's were.
    for (const viewer of [emails, registrar]) {
      const rows = await members.listMembers(viewer);
      for (const v of await savedViews.listSavedViewsForPeople(viewer)) {
        if (!v.name.startsWith("Cambridge")) continue;
        const counted = v.searchIds
          ? [...v.searchIds]
          : rows.filter((r) => matchesPeopleFilter(r as unknown as FilterablePerson, { ...EMPTY_PEOPLE_FILTERS, q: "Cambridge" }, false, undefined, v.searchReadsPlace)).map((r) => r.id);
        const mailed = audiences.find((a) => a.name === v.name)!.memberIds;
        expect([...counted].sort(), `${viewer.role} opening ${v.name}`).toEqual([...mailed].sort());
      }
    }
    expect(audiences.find((a) => a.name === "Cambridge (Registrar)")!.memberIds).toContain(byTown);
  });
});
