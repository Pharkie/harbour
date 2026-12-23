import { describe, expect, it } from "vitest";
import { ORG_NAME } from "../../src/lib/org.js";
import { reg } from "./_registers";

import { describeProfile, facetDirectory, memberSlugBase, normalizeLanguages, parsePlaceResult, publishedPoint, uniqueMemberSlug, type DirectoryEntry } from "../../src/services/directory.js";
import { FAT_MEMBERS, type FatMember } from "../e2e/_fat-members.js";

// facetDirectory is the pure core of the public directory: it search/facet/sort/
// paginates an already-fetched opted-in population. These tests pin the faceting
// contract (AND across dimensions and within one, counts conditioned on the
// OTHER active filters) without touching the database.

// A fixed instant, not new Date(): a test whose expectations move with the
// clock proves nothing about ordering. Overridden per-case where order matters.
const EPOCH = new Date("2026-01-01T00:00:00Z");

const m = (over: Partial<DirectoryEntry> & Pick<DirectoryEntry, "id">): DirectoryEntry => ({
  slug: `member-${over.id}`,
  first: "A",
  last: "Member",
  registeredWith: reg("UKCP"), memberOf: [],
  town: "London, UK",
  country: "United Kingdom",
  settings: ["In person"],
  clientTypes: ["Individuals"],
  workTypes: ["Psychotherapy & counselling"],
  tradingName: "",
  website: "",
  languages: "",
  bio: "",
  feePerSession: "",
  concessionaryRate: "",
  concessions: [],
  areasOfExperience: [],
  alsoTrainedIn: [],
  specialistTrainings: [],
  access: [],
  lat: null,
  lng: null,
  hasPhoto: false,
  updatedAt: EPOCH,
  ...over,
  name: over.name ?? `${over.first ?? "A"} ${over.last ?? "Member"}`,
});

const POP: DirectoryEntry[] = [
  m({ id: "1", last: "Ade", town: "London, UK", country: "United Kingdom", clientTypes: ["Individuals"], workTypes: ["Psychotherapy & counselling", "Supervision"], registeredWith: reg("UKCP"), memberOf: [] }),
  m({ id: "2", last: "Bell", town: "Paris, France", country: "France", clientTypes: ["Couples & relationships"], registeredWith: reg("BACP"), memberOf: [] }),
  m({ id: "3", last: "Cox", town: "Berlin, Germany", country: "Germany", clientTypes: ["Individuals"], workTypes: ["Psychotherapy & counselling", "Supervision"], registeredWith: reg("HCPC"), memberOf: [] }),
  m({ id: "4", last: "Dane", town: "Leeds, UK", country: "United Kingdom", clientTypes: ["Groups"], settings: ["In person", "Online"], registeredWith: reg("UKCP"), memberOf: [] }),
];

describe("facetDirectory — filtering", () => {
  it("returns everyone with no filters", () => {
    expect(facetDirectory(POP).total).toBe(4);
  });

  it("filters by country of residence; two countries ticked means either (Alan, 6 Nov)", () => {
    // Two UK members (ids 1, 4); France + Germany one each.
    expect(facetDirectory(POP, { country: ["United Kingdom"] }).total).toBe(2);
    expect(facetDirectory(POP, { country: ["France"] }).total).toBe(1);
    expect(facetDirectory(POP, { country: ["United Kingdom", "France"] }).total).toBe(3);
  });

  it("ANDs across dimensions (UK resident AND offers Supervision)", () => {
    const { entries, total } = facetDirectory(POP, { country: ["United Kingdom"], workTypes: ["Supervision"] });
    expect(total).toBe(1);
    expect(entries[0]?.id).toBe("1");
  });

});

describe("normalizeLanguages", () => {
  it("splits any separator, title-cases, and de-dupes into a clean comma list (English kept)", () => {
    expect(normalizeLanguages("english/italian")).toBe("English, Italian");
    expect(normalizeLanguages("English & German")).toBe("English, German");
    expect(normalizeLanguages("Dutch, Spanish & French")).toBe("Dutch, Spanish, French");
    expect(normalizeLanguages("English - French")).toBe("English, French");
    expect(normalizeLanguages("english and Mandarin Chinese")).toBe("English, Mandarin Chinese");
    expect(normalizeLanguages("english, English ,ENGLISH")).toBe("English");
    expect(normalizeLanguages("")).toBe("");
  });
  it("leaves acronyms and free-text sentences alone (no mangling)", () => {
    expect(normalizeLanguages("English, BSL")).toBe("English, BSL");
    expect(normalizeLanguages("(mother tongue translator available)")).toBe("(mother tongue translator available)");
  });
});

describe("facetDirectory — a place search's reach (docs/find-a-therapist-spec.md 2.3)", () => {
  // Same longitude, increasing latitude → predictable distances from `centre`
  // (~1.38mi at +0.02°, ~3.45 at +0.05, ~6.9 at +0.10, ~34.5 at +0.5).
  const centre = { lat: 51.5, lng: -0.1 };
  const NEAR: DirectoryEntry[] = [
    m({ id: "n0", lat: 51.5, lng: -0.1 }),
    m({ id: "n1", lat: 51.52, lng: -0.1 }),
    m({ id: "n2", lat: 51.55, lng: -0.1 }),
    m({ id: "n3", lat: 51.6, lng: -0.1 }),
    m({ id: "far", lat: 52.0, lng: -0.1 }),
  ];

  it("with fewer than 10 within 150 miles, lists those, closest first", () => {
    const r = facetDirectory(NEAR, { place: { centre } });
    expect(r.entries.map((e) => e.id)).toEqual(["n0", "n1", "n2", "n3", "far"]);
    expect(r.place).toMatchObject({ capped: true, reachMiles: 35 });
  });

  it("a widened distance replaces the reach", () => {
    const r = facetDirectory(NEAR, { place: { centre }, radiusMiles: 2 });
    expect(r.total).toBe(2); // only n0 + n1 within 2 miles
    expect(r.radiusMiles).toBe(2);
  });

  it("picks the reach over everyone listed, never over the ticked ones", () => {
    // Ten BACP within a mile and a half; the 10th is 1.4 miles off, so the reach
    // is 2 miles: the UKCP member at 3.5 stays out however few that leaves.
    const near = Array.from({ length: 10 }, (_, i) => m({ id: `a${i}`, lat: 51.5 + i * 0.002, lng: -0.1, registeredWith: reg("BACP"), memberOf: [] }));
    const mixed = [...near, m({ id: "b", lat: 51.501, lng: -0.1, registeredWith: reg("UKCP"), memberOf: [] }), m({ id: "c", lat: 51.55, lng: -0.1, registeredWith: reg("UKCP"), memberOf: [] })];
    const r = facetDirectory(mixed, { place: { centre }, registeredWith: ["UKCP"] });
    expect(r.entries.map((e) => e.id)).toEqual(["b"]);
    expect(r.place?.reachMiles).toBe(2);
    expect(r.place?.widenMiles).toBe(5);
  });
});

describe("facetDirectory — counts", () => {
  it("counts each option over the unfiltered population when nothing is selected", () => {
    const { facets } = facetDirectory(POP);
    const uk = facets.country.find((f) => f.value === "United Kingdom");
    expect(uk).toMatchObject({ count: 2, selected: false });
    // Dynamic options, most common first: United Kingdom (2) leads France/Germany (1).
    expect(facets.country[0]?.value).toBe("United Kingdom");
    expect(facets.workTypes.find((f) => f.value === "Supervision")?.count).toBe(2);
  });

  it("conditions a facet's counts on the OTHER active filters, and its own counts within the list", () => {
    // With country=United Kingdom selected, the work-type counts reflect only UK members…
    const { facets, total } = facetDirectory(POP, { country: ["United Kingdom"] });
    expect(facets.workTypes.find((f) => f.value === "Supervision")?.count).toBe(1); // only Ade
    // …and each other country counts its own therapists, never added to the
    // tick's (Alan, 6 Nov): France 1, Germany 1; ticking France lists 2 + 1.
    expect(facets.country.find((f) => f.value === "France")?.count).toBe(1);
    expect(facets.country.find((f) => f.value === "Germany")?.count).toBe(1);
    expect(facets.country.find((f) => f.value === "United Kingdom")).toMatchObject({ count: total, selected: true });
    expect(facetDirectory(POP, { country: ["United Kingdom", "France"] }).facets.country.find((f) => f.value === "Germany")?.count).toBe(1);
  });

  it("every group narrows, Accreditation included: UKCP and BACP means both (Alan, 6 Nov)", () => {
    // POP: UKCP×2 (ids 1,4), BACP, Other. With UKCP ticked, BACP and Other
    // count within the 2 UKCP members, who hold neither: 0, so not offered.
    const { facets, total } = facetDirectory(POP, { registeredWith: ["UKCP"] });
    expect(total).toBe(2);
    const acc = Object.fromEntries(facets.registeredWith.map((f) => [f.value, f.count]));
    expect(acc).toEqual({ UKCP: 2 });
    expect(facetDirectory(POP, { registeredWith: ["UKCP", "BACP"] }).total).toBe(0);
    // No number in a both-group is bigger than the list.
    for (const [key, group] of Object.entries(facets)) if (key !== "country") for (const f of group) expect(f.count, `${f.value}`).toBeLessThanOrEqual(total);
    // Other dimensions still reflect the selection (both UKCP members reside in
    // the UK); a country nobody in the list holds is not offered (spec 4.3).
    expect(facets.country.find((f) => f.value === "United Kingdom")?.count).toBe(2);
    expect(facets.country.find((f) => f.value === "France")).toBeUndefined();
  });
});

describe("facetDirectory — paging", () => {
  it("slices by limit/offset while total reflects the full match set", () => {
    const { entries, total } = facetDirectory(POP, { limit: 2, offset: 2 });
    expect(total).toBe(4);
    expect(entries.map((e) => e.id)).toEqual(["3", "4"]);
  });
});

describe("facetDirectory — near (distance)", () => {
  const near = { lat: 51.51, lng: -0.13 }; // central London
  const POP2: DirectoryEntry[] = [
    m({ id: "central", lat: 51.515, lng: -0.14 }), // ~0.5 mi
    m({ id: "outer", lat: 51.46, lng: -0.3 }), // ~8 mi
    m({ id: "paris", town: "Paris, France", lat: 48.86, lng: 2.35 }), // ~210 mi
    m({ id: "nocoords", lat: null, lng: null }), // ungeocoded → excluded from a near search
  ];

  it("sorts nearest-first, sets distanceMiles, and drops ungeocoded members", () => {
    const { entries, total } = facetDirectory(POP2, { near });
    expect(entries.map((e) => e.id)).toEqual(["central", "outer", "paris"]);
    expect(total).toBe(3); // nocoords excluded
    expect(entries[0]!.distanceMiles!).toBeLessThan(2);
  });

  it("caps to the radius", () => {
    const { entries, total } = facetDirectory(POP2, { near, radiusMiles: 25 });
    expect(entries.map((e) => e.id)).toEqual(["central", "outer"]); // paris too far, nocoords excluded
    expect(total).toBe(2);
  });
});

describe("describeProfile", () => {
  const base: DirectoryEntry = {
    id: "1",
    slug: "xavier-abbott",
    name: "Xavier Abbott",
    first: "Xavier",
    last: "Abbott",
    registeredWith: reg("BACP"), memberOf: [],
    hasPhoto: false,
    town: "Bristol, UK",
    country: "United Kingdom",
    settings: ["In person", "Online"],
    clientTypes: ["Individuals", "Couples & relationships"],
    workTypes: ["Psychotherapy & counselling"],
    tradingName: "",
    website: "",
    languages: "",
    lat: null,
    lng: null,
    bio: "",
    feePerSession: "",
    concessionaryRate: "",
    concessions: [],
    areasOfExperience: [],
    alsoTrainedIn: [],
    specialistTrainings: [],
    access: [],
    updatedAt: EPOCH,
  };

  it("uses the member's own bio when present", () => {
    expect(describeProfile({ ...base, bio: "  I am a therapist.  " })).toBe("I am a therapist.");
  });

  it("templates a bio from the public fields when none is set", () => {
    expect(describeProfile(base)).toBe(
      // "a member", not "an accredited member": the directory gates on an ACTIVE
      // MEMBERSHIP plus the opt-in and checks no accreditation at all, so
      // "accredited" would assert something nobody has verified — on the profiles
      // of people whose About section is otherwise empty.
      `Xavier Abbott is a member of the ${ORG_NAME}, practising in Bristol, UK. ` +
        "Xavier works with individuals and couples & relationships. Online sessions are available.",
    );
  });

  it("mentions extra work types when offered", () => {
    expect(describeProfile({ ...base, workTypes: ["Psychotherapy & counselling", "Supervision"] })).toContain(
      "Xavier also offers supervision.",
    );
  });

  it("names them as the record does, title and all, and by first name after", () => {
    const bio = describeProfile({ ...base, name: "Dr Xavier Abbott" });
    expect(bio).toMatch(/^Dr Xavier Abbott is a member/);
    expect(bio).toContain("Xavier works with");
  });
});

describe("memberSlugBase", () => {
  it("lower-cases, hyphenates and trims a name", () => {
    expect(memberSlugBase("Jane", "Smith")).toBe("jane-smith");
    expect(memberSlugBase("  Sally ", " O'Sullivan ")).toBe("sally-o-sullivan");
  });

  it("folds accents", () => {
    expect(memberSlugBase("Renée", "Müller")).toBe("renee-muller");
  });

  it("falls back to 'member' for a nameless record", () => {
    expect(memberSlugBase("", "")).toBe("member");
    expect(memberSlugBase("…", "—")).toBe("member");
  });
});

describe("uniqueMemberSlug", () => {
  it("returns the base when free", async () => {
    expect(await uniqueMemberSlug("jane-smith", async () => false)).toBe("jane-smith");
  });

  it("appends -2, -3… deterministically on collision", async () => {
    const taken = new Set(["john-smith", "john-smith-2"]);
    expect(await uniqueMemberSlug("john-smith", async (s) => taken.has(s))).toBe("john-smith-3");
  });
});

describe("parsePlaceResult — region vs point routing", () => {
  it("flags an administrative boundary as a region and parses its box", () => {
    const hit = parsePlaceResult([
      { class: "boundary", type: "administrative", lat: "56.8", lon: "-4.18", boundingbox: ["54.6", "60.86", "-8.65", "-0.72"] },
    ]);
    expect(hit).toMatchObject({ region: true, lat: 56.8, lng: -4.18, box: { south: 54.6, north: 60.86, west: -8.65, east: -0.72 } });
  });

  it("treats a settlement (place) as a point, not a region", () => {
    const hit = parsePlaceResult([{ class: "place", type: "city", lat: "52.48", lon: "-1.9", boundingbox: ["52.3", "52.6", "-2.0", "-1.7"] }]);
    expect(hit?.region).toBe(false);
    expect(hit?.lat).toBe(52.48);
  });

  it("ignores non-place/boundary hits (a keyword that matched an amenity)", () => {
    expect(parsePlaceResult([{ class: "amenity", type: "community_centre", lat: "40.7", lon: "-74" }])).toBeNull();
  });

  it("returns the first place/boundary, skipping leading non-places", () => {
    const hit = parsePlaceResult([
      { class: "amenity", lat: "1", lon: "1" },
      { class: "place", type: "town", lat: "53.8", lon: "-1.5", boundingbox: ["53.7", "53.9", "-1.6", "-1.4"] },
    ]);
    expect(hit?.lat).toBe(53.8);
  });

  it("tolerates a missing/garbled box (point still usable)", () => {
    const hit = parsePlaceResult([{ class: "place", lat: "51.5", lon: "-0.1" }]);
    expect(hit).toMatchObject({ region: false, box: null });
  });

  it("returns null for junk input", () => {
    expect(parsePlaceResult(null)).toBeNull();
    expect(parsePlaceResult([])).toBeNull();
    expect(parsePlaceResult([{ class: "place", lat: "not-a-number", lon: "-0.1" }])).toBeNull();
  });
});

// ── Several addresses per member ─────────────────────────────────────────────
// The reason work locations exist: a therapist who lives in one place and
// practises in another, placed at home, would not be found by a search where
// they actually see clients. A member is as near as their NEAREST published
// address, and is shown at the one that matched.

// Real coordinates — a made-up pair could sit anywhere and the test would still
// "pass" while proving nothing about distance.
const BRIGHTON = { lat: 50.8225, lng: -0.1372 };
const HAMMERSMITH = { lat: 51.4927, lng: -0.2229 };
const LEEDS = { lat: 53.8008, lng: -1.5491 };

const twoPlaces = m({
  id: "multi",
  last: "Traveller",
  lat: BRIGHTON.lat,
  lng: BRIGHTON.lng,
  places: [
    { ...BRIGHTON, isHome: true, label: null },
    { ...HAMMERSMITH, isHome: false, label: "Hammersmith practice" },
  ],
});

describe("facetDirectory — a member with more than one address", () => {
  it("is found near the practice address, not just near home", () => {
    const { entries } = facetDirectory([twoPlaces], { near: HAMMERSMITH, radiusMiles: 5 });
    expect(entries.map((e) => e.id)).toEqual(["multi"]);
  });

  it("is still found near home", () => {
    expect(facetDirectory([twoPlaces], { near: BRIGHTON, radiusMiles: 5 }).total).toBe(1);
  });

  it("is as near as the NEAREST address", () => {
    // Home is ~47 miles from Hammersmith; the practice is on the spot.
    const [entry] = facetDirectory([twoPlaces], { near: HAMMERSMITH }).entries;
    expect(entry?.distanceMiles).toBeLessThan(1);
  });

  it("is shown at the address that matched, so the map pins them there", () => {
    const [entry] = facetDirectory([twoPlaces], { near: HAMMERSMITH }).entries;
    expect(entry?.lat).toBeCloseTo(HAMMERSMITH.lat, 3);
    expect(entry?.lng).toBeCloseTo(HAMMERSMITH.lng, 3);
  });

  it("is excluded when no address is in range", () => {
    expect(facetDirectory([twoPlaces], { near: LEEDS, radiusMiles: 20 }).total).toBe(0);
  });

  it("falls back to the single point when a member has no places list", () => {
    const single = m({ id: "single", lat: BRIGHTON.lat, lng: BRIGHTON.lng });
    expect(facetDirectory([single], { near: BRIGHTON, radiusMiles: 5 }).total).toBe(1);
    expect(facetDirectory([single], { near: HAMMERSMITH, radiusMiles: 5 }).total).toBe(0);
  });
});

describe("facetDirectory — a full name is matched term by term", () => {
  // A full name must find its member: testing the whole query against each
  // field separately finds nobody, because no field holds both halves of a
  // name.
  const NAMED: DirectoryEntry[] = [
    m({ id: "1", first: "Alan", last: "Knowles", town: "London, UK" }),
    m({ id: "2", first: "Charlotte", last: "Andre", town: "Leeds, UK" }),
  ];

  it("finds a member by their full name", () => {
    const r = facetDirectory(NAMED, { q: "Alan Knowles" });
    expect(r.total).toBe(1);
    expect(r.entries[0]!.id).toBe("1");
  });

  it("finds them whichever way round the name is typed", () => {
    expect(facetDirectory(NAMED, { q: "Knowles Alan" }).total).toBe(1);
  });

  it("still finds a member by one term", () => {
    expect(facetDirectory(NAMED, { q: "Knowles" }).total).toBe(1);
  });

  it("requires every term, so a name plus the wrong town matches nobody", () => {
    expect(facetDirectory(NAMED, { q: "Knowles Leeds" }).total).toBe(0);
  });

  it("finds a member by the title their name carries", () => {
    const titled = [m({ id: "1", name: "Dr Alan Knowles", first: "Alan", last: "Knowles" }), m({ id: "2", first: "Charlotte", last: "Andre" })];
    expect(facetDirectory(titled, { q: "Dr Knowles" }).total).toBe(1);
  });
});

// "Recently updated" is one of the three orders the artboard offers. It reads
// members.updatedAt, which moves on ANY edit to the record — there is no
// listing-edited timestamp — so the order means "recently touched", and the
// service must not quietly fall back to the default shuffle when asked for it.
describe("facetDirectory — recently updated", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  const POP3: DirectoryEntry[] = [
    m({ id: "old", last: "Ade", updatedAt: day(1) }),
    m({ id: "new", last: "Zeal", updatedAt: day(30) }),
    m({ id: "mid", last: "Moss", updatedAt: day(15) }),
  ];

  it("puts the most recently edited listing first", () => {
    expect(facetDirectory(POP3, { sort: "updated" }).entries.map((e) => e.id)).toEqual(["new", "mid", "old"]);
  });

  it("is a different order from A→Z, so asking for it does something", () => {
    const byName = facetDirectory(POP3, { sort: "name" }).entries.map((e) => e.id);
    const byUpdate = facetDirectory(POP3, { sort: "updated" }).entries.map((e) => e.id);
    expect(byUpdate).not.toEqual(byName);
  });
});

// ── §78: fees, access and areas of experience ────────────────────────────────
// Fees carries a DERIVED option, "Offers concessions", computed from other
// fields rather than stored, and Access is a DEPENDENT group under Setting's
// "In person" (docs/facets.md, rule 8). So the thing worth pinning is that the
// rule used to FILTER is the same one used to COUNT. A facet whose count
// promises eleven and whose filter delivers nine is worse than no facet.
describe("facetDirectory — §78 fees, access and areas of experience", () => {
  const POP78: DirectoryEntry[] = [
    // Ticks a concession, no rate. Sees people in person, step-free.
    m({ id: "a", last: "Ade", concessions: ["Sliding scale"], feePerSession: "£70", access: ["Step-free entrance"], areasOfExperience: ["Neurodivergence"] }),
    // A rate and NO tick — the roll-up must still count them.
    m({ id: "b", last: "Bell", concessionaryRate: "from £45", access: ["Hearing loop", "Step-free entrance"] }),
    // Online only, so no access features.
    m({ id: "c", last: "Cox", settings: ["Online"], areasOfExperience: ["Neurodivergence", "Class and money"] }),
    // Says nothing about money or access at all.
    m({ id: "d", last: "Dane" }),
    // Online only now, still holding an access answer from an address it no
    // longer sees people at.
    m({ id: "e", last: "Eke", settings: ["Online"], access: ["Step-free entrance"] }),
  ];
  const ids = (r: { entries: DirectoryEntry[] }) => r.entries.map((e) => e.id);
  const count = (group: { value: string; count: number }[], value: string) => group.find((f) => f.value === value)?.count;

  it("filters by an area of experience, OR within the dimension", () => {
    expect(ids(facetDirectory(POP78, { areasOfExperience: ["Neurodivergence"] }))).toEqual(["a", "c"]);
    expect(ids(facetDirectory(POP78, { areasOfExperience: ["Class and money"] }))).toEqual(["c"]);
  });

  it("filters by a ticked concession", () => {
    expect(ids(facetDirectory(POP78, { fees: ["Sliding scale"] }))).toEqual(["a"]);
  });

  it("'Offers concessions' catches a bare concessionary rate as well as a tick", () => {
    expect(ids(facetDirectory(POP78, { fees: ["Offers concessions"] }))).toEqual(["a", "b"]);
  });

  it("filters by an access feature under In person, unioned across the member's addresses", () => {
    expect(ids(facetDirectory(POP78, { setting: ["In person"], access: ["Step-free entrance"] }))).toEqual(["a", "b"]);
    expect(ids(facetDirectory(POP78, { setting: ["In person"], access: ["Hearing loop"] }))).toEqual(["b"]);
  });

  // 🛑 THE DEPENDENT GROUP'S TICKS GO WITH ITS PARENT'S. A box left ticked
  // under a hidden Access group, or a browser that cannot hide it, must filter
  // nothing, and the rail must draw it unticked.
  it("ignores Access ticks without In person", () => {
    const alone = facetDirectory(POP78, { access: ["Step-free entrance"] });
    expect(alone.total).toBe(POP78.length);
    expect(alone.facets.access.some((f) => f.selected)).toBe(false);
    expect(ids(facetDirectory(POP78, { setting: ["Online"], access: ["Step-free entrance"] }))).toEqual(["c", "e"]);
  });

  // 🛑 ACCESS NARROWS "IN PERSON" AND NOTHING ELSE. Online ticked beside it
  // adds the online members it promised, rather than nobody.
  it("narrows the in-person members only: In person and Online is both (spec 4.2), and Access narrows the in-person half", () => {
    expect(ids(facetDirectory(POP78, { setting: ["In person", "Online"], access: ["Hearing loop"] }))).toEqual(
      ids(facetDirectory(POP78, { setting: ["In person", "Online"] })).filter((id) => ids(facetDirectory(POP78, { setting: ["In person"], access: ["Hearing loop"] })).includes(id)),
    );
  });

  it("counts only in-person members under Access, whatever an online-only member once answered", () => {
    expect(count(facetDirectory(POP78).facets.access, "Step-free entrance")).toBe(2);
  });

  it("counts In person as the members meeting the Access ticks, and Online as what ticking it too gives", () => {
    const { facets } = facetDirectory(POP78, { setting: ["In person"], access: ["Hearing loop"] });
    expect(count(facets.setting, "In person")).toBe(1);
    // Setting narrows (spec 4.2): ticking Online too gives the hearing-loop
    // members who are also online.
    const both = facetDirectory(POP78, { setting: ["In person", "Online"], access: ["Hearing loop"] }).total;
    expect(facets.setting.find((f) => f.value === "Online")?.count ?? 0).toBe(both);
  });

  it("offers no 'Online only' under Access", () => {
    expect(facetDirectory(POP78).facets.access.map((f) => f.value)).not.toContain("Online only");
  });

  it("counts what it would show, for every option in the three groups", () => {
    const { facets } = facetDirectory(POP78);
    expect(count(facets.areasOfExperience, "Neurodivergence")).toBe(2);
    expect(count(facets.fees, "Offers concessions")).toBe(2);
    expect(count(facets.fees, "Sliding scale")).toBe(1);
    expect(count(facets.access, "Step-free entrance")).toBe(2);
    // The one that catches a derivation drifting: every count must equal the
    // number of entries ticking that option actually returns. An Access option
    // is ticked the only way the rail offers it, under In person.
    for (const [key, param] of [["areasOfExperience", "areasOfExperience"], ["fees", "fees"]] as const) {
      for (const f of facets[key]) {
        expect(facetDirectory(POP78, { [param]: [f.value] }).total, `${key} · ${f.value}`).toBe(f.count);
      }
    }
    for (const f of facets.access) {
      expect(facetDirectory(POP78, { setting: ["In person"], access: [f.value] }).total, `access · ${f.value}`).toBe(f.count);
    }
  });

  it("ANDs the three against every other dimension", () => {
    // Neurodivergence AND online is only Cox; Neurodivergence alone is two.
    expect(facetDirectory(POP78, { areasOfExperience: ["Neurodivergence"], setting: ["Online"] }).total).toBe(1);
    expect(facetDirectory(POP78, { areasOfExperience: ["Neurodivergence"], registeredWith: ["UKCP"] }).total).toBe(2);
  });

  it("narrows the OTHER facets' counts when one of the three is active", () => {
    // In person and step-free leaves Ade and Bell, so Neurodivergence previews 1.
    const { facets } = facetDirectory(POP78, { setting: ["In person"], access: ["Step-free entrance"] });
    expect(facets.areasOfExperience.find((f) => f.value === "Neurodivergence")?.count).toBe(1);
    expect(facets.registeredWith.find((f) => f.value === "UKCP")?.count).toBe(2);
  });

  it("matches an area of experience typed into the search box", () => {
    // Somebody typing "neurodivergence" means the same thing as ticking it, and
    // a search that found nothing would read as "nobody does this".
    expect(facetDirectory(POP78, { q: "neurodivergence" }).entries.map((e) => e.id)).toEqual(["a", "c"]);
  });
});

// ── Trainings beside existential ──────────────────────────────
// Two both-groups (spec 4.6): every number is the list that tick gives, a
// ticked option shows none, and the search box finds a training by its words,
// never inside a word.
describe("facetDirectory — Also trained in and Specialist trainings", () => {
  const POP: DirectoryEntry[] = [
    m({ id: "a", last: "Ash", alsoTrainedIn: ["Person-centred"], specialistTrainings: ["Eye movement desensitisation and reprocessing (EMDR)"] }),
    m({ id: "b", last: "Birch", alsoTrainedIn: ["Person-centred", "Gestalt"] }),
    m({ id: "c", last: "Cedar", specialistTrainings: ["Eye movement desensitisation and reprocessing (EMDR)", "Internal Family Systems (IFS)"] }),
    m({ id: "d", last: "Damson", alsoTrainedIn: ["Transactional analysis"] }),
  ];
  const ids = (r: { entries: DirectoryEntry[] }) => r.entries.map((e) => e.id).sort();
  const EMDR = "Eye movement desensitisation and reprocessing (EMDR)";

  it("narrows: two ticks in one group means both", () => {
    expect(ids(facetDirectory(POP, { alsoTrainedIn: ["Person-centred"] }))).toEqual(["a", "b"]);
    expect(ids(facetDirectory(POP, { alsoTrainedIn: ["Person-centred", "Gestalt"] }))).toEqual(["b"]);
    expect(ids(facetDirectory(POP, { specialistTrainings: [EMDR, "Internal Family Systems (IFS)"] }))).toEqual(["c"]);
  });

  it("ANDs across the two groups", () => {
    expect(ids(facetDirectory(POP, { alsoTrainedIn: ["Person-centred"], specialistTrainings: [EMDR] }))).toEqual(["a"]);
  });

  it("gives every unticked option the number its tick returns, and a ticked one none", () => {
    for (const ticks of [{}, { alsoTrainedIn: ["Person-centred"] }, { specialistTrainings: [EMDR] }]) {
      const { facets } = facetDirectory(POP, ticks);
      for (const key of ["alsoTrainedIn", "specialistTrainings"] as const) {
        for (const f of facets[key]) {
          if (f.selected) continue;
          const want = [...((ticks as Record<string, string[]>)[key] ?? []), f.value];
          expect(facetDirectory(POP, { ...ticks, [key]: want }).total, `${key} · ${f.value}`).toBe(f.count);
        }
      }
    }
    expect(facetDirectory(POP).facets.specialistTrainings.find((f) => f.value === EMDR)?.count).toBe(2);
  });

  it("finds a training typed into the search box by its words, never inside a word", () => {
    expect(ids(facetDirectory(POP, { q: "EMDR" }))).toEqual(["a", "c"]);
    expect(ids(facetDirectory(POP, { q: "person-centred" }))).toEqual(["a", "b"]);
    expect(ids(facetDirectory(POP, { q: "IFS" }))).toEqual(["c"]);
    expect(ids(facetDirectory(POP, { q: "act" }))).toEqual([]);
  });
});

describe("publishedPoint", () => {
  // Metres between two points, by the same flat approximation the grid is sized with.
  const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
    const dy = (a.lat - b.lat) * 111_320;
    const dx = (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
    return Math.hypot(dx, dy);
  };

  const cell = (p: { lat: number; lng: number }) => `${Math.round(p.lat / 0.0025)},${Math.round(p.lng / 0.004)}`;

  it("keeps every pin inside its address's square of about 250 m, at most about 400 m from the address", () => {
    // Across Britain, from the Channel to Shetland: the pin stays in the
    // address's own square, so it is never more than one square away on each axis.
    for (let lat = 49.9; lat <= 60.8; lat += 0.0137) {
      for (const lng of [-6.31, -3.19837, -0.098013, 1.7513]) {
        const p = publishedPoint(lat, lng, `member-${lat}-${lng}`);
        expect(cell(p)).toBe(cell({ lat, lng }));
        expect(metres(p, { lat, lng })).toBeLessThanOrEqual(400);
      }
    }
  });

  it("gives two people at one postcode two pins, and each person the same pin on every visit", () => {
    // One postcode's centroid, where two therapists both practise.
    const a = publishedPoint(51.5531, -0.0981, "alex");
    const b = publishedPoint(51.5531, -0.0981, "bea");
    expect(a).not.toEqual(b);
    expect(cell(a)).toBe(cell(b));
    expect(publishedPoint(51.5531, -0.0981, "alex")).toEqual(a);
  });

  it("keeps the browser specs' two people at one postcode on two pins", () => {
    // A random id each run would put them on one pin now and then: both fixed.
    const pin = (m: FatMember) => publishedPoint(m.lat, m.lng, m.id!);
    const { annaKnowles, tamsinHarrow } = FAT_MEMBERS;
    expect(annaKnowles.id && tamsinHarrow.id).toBeTruthy();
    expect(pin(annaKnowles)).not.toEqual(pin(tamsinHarrow));
  });

  it("says nothing about where in its square the address is", () => {
    // Two addresses a few doors apart, one person: one pin. The spot comes
    // from the record, not from the address, so it cannot be worked back.
    expect(publishedPoint(51.5531, -0.0981, "alex")).toEqual(publishedPoint(51.5527, -0.0989, "alex"));
  });
});
