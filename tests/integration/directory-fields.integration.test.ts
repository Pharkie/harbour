import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// §78's three directory dimensions, end to end through the real tables.
//
// The unit tests pin the RULES against fixtures; this pins the WIRING, which is
// where the three could each quietly fail on their own:
//
//  · fees and areas of experience are columns on `members`, and a query that
//    forgets to select one returns "" for every member — which looks exactly
//    like "nobody has filled it in";
//  · ACCESS IS SPREAD ACROSS TWO TABLES, because it is asked per ADDRESS and a
//    member's addresses live in two places: their own on `members`
//    (home_access_features, beside the postcode it describes), each practice
//    address on `member_work_locations`. Both have to be rolled up to the
//    member for the facet and pushed back down to the address for the public
//    profile. Miss either direction and the facet finds people the profile
//    cannot explain, or misses every therapist who works from home.

describe.skipIf(!hasDb)("directory fees, access and areas of experience (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let dir: typeof import("../../src/services/directory.js");
  let wl: typeof import("../../src/services/work-locations.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    dir = await import("../../src/services/directory.js");
    wl = await import("../../src/services/work-locations.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** A listed member: opted in, placeable, holding an active membership. */
  const listed = async (
    last: string,
    fields: Partial<{
      feePerSession: string;
      concessionaryRate: string;
      concessions: string[];
      feesNote: string;
      areasOfExperience: string[];
      settings: string[];
      homeAccessFeatures: string[];
      directoryUseHomeAddress: boolean;
      town: string;
    }> = {},
  ) => {
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `${last.toLowerCase()}@example.org`,
        firstName: "Dana",
        lastName: last,
        slug: last.toLowerCase(),
        directoryOptIn: true,
        town: "Bristol",
        country: "United Kingdom",
        latitude: 51.4545,
        longitude: -2.5879,
        settings: ["In person"],
        ...fields,
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active" });
    return m!.id;
  };

  /** A practice address with its own access answers, written the way the member
   *  form writes them — through the service, not straight into the table. */
  const practice = async (memberId: string, label: string, accessFeatures: string[]) => {
    const r = await wl.addWorkLocation({ id: memberId, role: "member" }, memberId, {
      label,
      town: "Bristol",
      accessFeatures,
    });
    expect(r.ok, `could not add ${label}`).toBe(true);
  };

  it("carries fees, concessions and areas of experience, and filters and counts by each", async () => {
    await listed("Sliding", { feePerSession: "£60–£90", concessions: ["Sliding scale", "Trainee rate"], areasOfExperience: ["Neurodivergence"] });
    await listed("Rateonly", { concessionaryRate: "from £45", areasOfExperience: ["Faith and belief"] });
    await listed("Nothing");

    const all = await dir.listDirectory();
    const sliding = all.entries.find((e) => e.last === "Sliding");
    expect(sliding?.feePerSession).toBe("£60–£90");
    expect(sliding?.concessions).toEqual(["Sliding scale", "Trainee rate"]);

    const count = (v: string) => all.facets.fees.find((f) => f.value === v)?.count;
    expect(count("Sliding scale")).toBe(1);
    // The roll-up catches the member who named a rate and ticked nothing.
    expect(count("Offers concessions")).toBe(2);
    expect((await dir.listDirectory({ fees: ["Offers concessions"] })).entries.map((e) => e.last).sort()).toEqual(["Rateonly", "Sliding"]);

    expect(all.facets.areasOfExperience.find((f) => f.value === "Neurodivergence")?.count).toBe(1);
    expect((await dir.listDirectory({ areasOfExperience: ["Faith and belief"] })).entries.map((e) => e.last)).toEqual(["Rateonly"]);
  });

  // 🛑 THE JOIN. Access is a member-level facet over per-address answers in two
  // tables. A member with a step-free entrance at ONE address must be findable,
  // a member who works only from home must be findable by their home's answers,
  // and the profile must say which address each answer belongs to: the fact
  // that stops somebody travelling to the wrong one.
  it("rolls access up from the home and practice addresses, filters by it, and the profile says which address", async () => {
    const twoPlaces = await listed("Twoplaces", { homeAccessFeatures: ["Assistance dogs welcome"] });
    await practice(twoPlaces, "Clapham practice", ["Step-free entrance", "Accessible WC"]);
    await practice(twoPlaces, "Soho practice", ["Hearing loop"]);
    await listed("Homeonly", { homeAccessFeatures: ["Step-free entrance"] });
    await listed("Noaccess");

    const all = await dir.listDirectory();
    // The union, in canonical order: not the intersection, which would hide the
    // address that actually fits.
    expect(all.entries.find((e) => e.last === "Twoplaces")?.access).toEqual([
      "Step-free entrance",
      "Accessible WC",
      "Hearing loop",
      "Assistance dogs welcome",
    ]);
    expect(all.facets.access.find((f) => f.value === "Step-free entrance")?.count).toBe(2);
    // Access is ticked the one way the rail offers it: under In person.
    const inPerson = ["In person"];
    expect((await dir.listDirectory({ setting: inPerson, access: ["Step-free entrance"] })).entries.map((e) => e.last).sort()).toEqual(["Homeonly", "Twoplaces"]);
    expect((await dir.listDirectory({ setting: inPerson, access: ["Hearing loop"] })).entries.map((e) => e.last)).toEqual(["Twoplaces"]);

    const profile = await dir.getDirectoryProfile("twoplaces");
    const byLabel = Object.fromEntries((profile?.practices ?? []).map((p) => [p.label ?? "home", p.access]));
    expect(byLabel.home).toEqual(["Assistance dogs welcome"]);
    expect(byLabel["Clapham practice"]).toEqual(["Step-free entrance", "Accessible WC"]);
    expect(byLabel["Soho practice"]).toEqual(["Hearing loop"]);
  });

  // An address nobody is shown cannot advertise its access. Unpublishing the
  // home address takes its answers off the listing, but does NOT erase them, so
  // republishing brings them back rather than asking again.
  it("publishes home access only while the home address itself is published", async () => {
    const id = await listed("Unpublished", { homeAccessFeatures: ["Step-free entrance"] });
    await practice(id, "Soho practice", ["Hearing loop"]);
    await wl.setUseHomeAddress({ id, role: "member" }, id, false);

    const [entry] = (await dir.listDirectory()).entries;
    expect(entry?.access).toEqual(["Hearing loop"]);
    const profile = await dir.getDirectoryProfile("unpublished");
    expect(profile?.practices.map((p) => p.label)).toEqual(["Soho practice"]);

    // Still stored, and back on the listing the moment they publish it again.
    expect((await wl.directoryPlacement(id)).homeAccessFeatures).toEqual(["Step-free entrance"]);
    await wl.setUseHomeAddress({ id, role: "member" }, id, true);
    expect((await dir.listDirectory()).entries[0]?.access).toEqual(["Step-free entrance", "Hearing loop"]);
  });

  // An address edit that carries no checkboxes must not untick somebody's
  // step-free entrance, and only the canonical answers are stored.
  it("leaves access alone when an edit does not carry it, clears it when it does, and stores only canonical values", async () => {
    const id = await listed("Edited");
    await practice(id, "Clapham practice", ["Step-free entrance", "Free biscuits"]);
    const [loc] = await wl.listWorkLocations(id);
    expect(loc?.accessFeatures).toEqual(["Step-free entrance"]);

    // A plain address edit: the postcode/town form, which has no access ticks.
    await wl.updateWorkLocation({ id, role: "member" }, loc!.id, { town: "Bath" });
    expect((await wl.listWorkLocations(id))[0]?.accessFeatures).toEqual(["Step-free entrance"]);

    // The access form, cleared: an empty list IS an answer.
    await wl.updateWorkLocation({ id, role: "member" }, loc!.id, { accessFeatures: [] });
    expect((await wl.listWorkLocations(id))[0]?.accessFeatures).toEqual([]);
  });
});
