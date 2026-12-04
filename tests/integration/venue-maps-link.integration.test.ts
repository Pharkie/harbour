import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A VENUE'S MAP LINK IS AN ADDRESS EVERY VISITOR CAN CLICK: it is printed on
 * the public event page and in the admin. So it is http(s) only, the rule an
 * event's own links and its recordings already keep, and a `javascript:`
 * address is refused on the way in. A conference organiser can add venues, so
 * this is not only the Events admin's field.
 */
describe.skipIf(!hasDb)("a venue's map link (integration)", () => {
  let venues: typeof import("../../src/services/venues.js");
  const superadmin = { id: "00000000-0000-0000-0000-0000000000a7", role: "superadmin" as const };

  beforeAll(async () => {
    // The test database first: services read the connection when first imported.
    await getTestDb();
    venues = await import("../../src/services/venues.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  it("keeps an https link, and refuses a javascript: one on create and on edit", async () => {
    const v = await venues.createVenue(superadmin, { name: "Regent's University", mapsUrl: " https://maps.example.org/regents " });
    expect(v.mapsUrl).toBe("https://maps.example.org/regents");

    await expect(venues.createVenue(superadmin, { name: "Somewhere", mapsUrl: "javascript:fetch('/api/account/details')" })).rejects.toMatchObject({ code: "invalid" });
    await expect(venues.updateVenue(superadmin, v.id, { mapsUrl: "JavaScript:alert(1)" })).rejects.toMatchObject({ code: "invalid" });
    await expect(venues.updateVenue(superadmin, v.id, { mapsUrl: "data:text/html,<script>alert(1)</script>" })).rejects.toMatchObject({ code: "invalid" });

    // Clearing it is still allowed, and the refused edits changed nothing.
    expect((await venues.listVenuesForAdmin(superadmin)).find((x) => x.id === v.id)?.mapsUrl).toBe("https://maps.example.org/regents");
    expect((await venues.updateVenue(superadmin, v.id, { mapsUrl: "" })).mapsUrl).toBeNull();
  });
});
