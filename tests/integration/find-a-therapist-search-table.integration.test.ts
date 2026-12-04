import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkNoMiles, checkPlaceLine, type Expect, type PlaceLine, type Row } from "../e2e/_fat-line.js";
import { FAT_MEMBERS, shownName, type FatMember } from "../e2e/_fat-members.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * FIND A THERAPIST'S SEARCH RULES, ONE ROW EACH, AT THE SERVER
 * (docs/find-a-therapist-spec.md, section 10: the rows marked "table").
 *
 * Each row is what the page's server answers for one typed search: which place
 * the words are taken to mean, how the count line names it, which form of the
 * line the rows earn (`checkPlaceLine` checks the arithmetic), who is in and
 * out, the search's pin and the links beside the line. `answer` below is the
 * page's own composition (src/pages/find-a-therapist.astro, no ticks, no map
 * area): `readSearch`, then `facetDirectory`, then `directoryCountLine`. What
 * needs a browser (the map, the phone sheet, Back and reload, the outage
 * paths, a11y) stays in tests/e2e/find-a-therapist-*.spec.ts.
 *
 * Arranged here, asserted on read-back, and emptied after: the seeded
 * register's listed members (src/db/fixtures/members.json, its Active and
 * Renewing soon members, with the seed's registers and languages in a
 * simpler mirror), the synthetic people of tests/e2e/_fat-members.ts, and the
 * one register case's therapist. Places come from the browser suite's own
 * fake Nominatim and postcodes.io (tests/e2e/_fat-geo.ts), started here on a
 * free port, so the place lookup runs every line it runs on the beta.
 */

type Fixture = { first: string; last: string; email: string; status: string; accreditation: string; location: string; postcode: string; lat: number; lng: number };

const M = FAT_MEMBERS;
const WREN = "wren.tregothnan@registers-table.example.org";

/**
 * Two therapists astride the 25-mile line, by fixed record ids: the id picks
 * the published pin inside its square (`publishedPoint`), so each distance is
 * the same on every run. Out at sea, nearer no other search.
 */
const ASTRIDE = {
  /** 25.04 miles south of Paul, Cornwall: the row reads "25 mi". */
  morwenna: { id: "0000fa71-0000-4000-8000-00000000002b", first: "Morwenna", last: "Kestle", town: "Mousehole", lat: 49.7277, lng: -5.5464 },
  /** 25.06 miles east of Scarborough: the row reads "25.1 mi". */
  ingrid: { id: "0000fa72-0000-4000-8000-0000000000b3", first: "Ingrid", last: "Saltwick", town: "Filey", lat: 54.282, lng: 0.2189 },
} as const;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

describe.skipIf(!hasDb)("Find a Therapist's search rules, the server's answer (integration)", () => {
  let geo: ChildProcess | undefined;
  let population: Awaited<ReturnType<typeof import("../../src/services/directory.js").loadDirectoryPopulation>>;
  let directory: typeof import("../../src/services/directory.js");
  let reading: typeof import("../../src/services/directory-reading.js");
  let search: typeof import("../../src/lib/directory-search.js");
  let options: typeof import("../../src/lib/member-options.js");

  beforeAll(async () => {
    const port = await freePort();
    geo = spawn("bun", ["tests/e2e/_fat-geo.ts", "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("the fake geocoder did not start in 15 s")), 15_000);
      geo!.stdout!.on("data", (b: Buffer) => {
        if (b.toString().includes("listening")) {
          clearTimeout(t);
          resolve();
        }
      });
      geo!.once("exit", (code) => reject(new Error(`the fake geocoder exited (${code})`)));
    });
    process.env.DIRECTORY_NOMINATIM_BASE_URL = `http://127.0.0.1:${port}/nominatim`;
    process.env.DIRECTORY_POSTCODES_IO_BASE_URL = `http://127.0.0.1:${port}/postcodes-io`;

    const db = await getTestDb();
    const schema = await import("../../src/db/schema/index.js");
    const residence = await import("../../src/db/fixture-residence.js");
    directory = await import("../../src/services/directory.js");
    reading = await import("../../src/services/directory-reading.js");
    search = await import("../../src/lib/directory-search.js");
    options = await import("../../src/lib/member-options.js");
    const fixture = (await import("../../src/db/fixtures/members.json")).default as unknown as Fixture[];

    await resetDb();
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", directoryListingIncluded: true })
      .returning({ id: schema.membershipTiers.id });

    const LANGS = ["Italian", "French", "German", "Spanish", "Portuguese"];
    const listed = fixture.filter((f) => f.status === "Active" || f.status === "RenewingSoon");
    const rows = [
      ...listed.map((f, i) => ({
        email: f.email,
        firstName: f.first,
        lastName: f.last,
        slug: `${f.first}-${f.last}-${i}`.toLowerCase().replace(/[^a-z0-9-]/g, ""),
        bio: `${f.first} ${f.last} is an existential psychotherapist working in ${f.location}.`,
        languages: i % 4 === 0 ? "English" : `English, ${LANGS[i % LANGS.length]}`,
        accreditation: f.accreditation,
        registeredWith: f.accreditation === "UKCP" ? [{ body: "UKCP" }] : f.accreditation === "BACP" ? [{ body: "BACP" }] : [{ body: "another", name: "" }],
        town: f.location,
        country: residence.countryFor(f),
        postcode: residence.postcodeFor(f),
        latitude: f.lat,
        longitude: f.lng,
        placedCountry: residence.countryFor(f),
        directoryOptIn: true,
      })),
      ...(Object.values(FAT_MEMBERS) as FatMember[]).map((m) => ({
        email: `${m.key}@fat-table.example.org`,
        firstName: m.first,
        lastName: m.last,
        fullName: m.fullName ?? null,
        slug: `fat-${m.key}`,
        bio: m.bio,
        languages: m.languages,
        accreditation: m.accreditation,
        registeredWith: m.accreditation === "Other" ? [{ body: "another", name: "" }] : [{ body: m.accreditation }],
        town: m.town,
        country: m.country,
        postcode: m.postcode ?? null,
        latitude: m.lat,
        longitude: m.lng,
        placedCountry: m.country,
        directoryOptIn: true,
      })),
      {
        email: WREN,
        firstName: "Wren",
        lastName: "Tregothnan",
        slug: "registers-table-wren-tregothnan",
        bio: "Wren Tregothnan is an existential psychotherapist.",
        languages: "English",
        accreditation: "UKCP",
        ukcpRegistered: true,
        registeredWith: [{ body: "BACP", number: "554433" }, { body: "another", name: "Texas Board of Examiners", number: "77" }],
        memberOf: [{ body: "PINK" }, { body: "other", name: "Hearthstone Collective" }],
        town: "Truro",
        country: "United Kingdom",
        postcode: "TR1 2AA",
        // East of Truro's middle, so Paul (Cornwall) finds them 25.8 to 26.1
        // miles away wherever their record's id puts the published pin, never
        // astride 25: the middle (50.263, -5.051) sits at 24.8 to 25.04.
        latitude: 50.266,
        longitude: -5.03,
        placedCountry: "United Kingdom",
        directoryOptIn: true,
      },
      ...Object.values(ASTRIDE).map((m) => ({
        id: m.id,
        email: `${m.first}.${m.last}@astride-table.example.org`.toLowerCase(),
        firstName: m.first,
        lastName: m.last,
        slug: `astride-${m.first}-${m.last}`.toLowerCase(),
        bio: `${m.first} ${m.last} is an existential psychotherapist.`,
        languages: "English",
        accreditation: "Other",
        registeredWith: [{ body: "another", name: "" }],
        town: m.town,
        country: "United Kingdom",
        latitude: m.lat,
        longitude: m.lng,
        placedCountry: "United Kingdom",
        directoryOptIn: true,
      })),
    ];
    const ids = await db.insert(schema.members).values(rows).returning({ id: schema.members.id });
    const now = Date.now();
    await db.insert(schema.memberships).values(
      ids.map(({ id }) => ({
        memberId: id,
        tierId: tier!.id,
        status: "active" as const,
        renewalType: "manual" as const,
        startedAt: new Date(now - 365 * 86_400_000),
        currentPeriodEnd: new Date(now + 365 * 86_400_000),
      })),
    );
    population = await directory.loadDirectoryPopulation();
    expect(population.length, "everyone arranged is listed").toBe(rows.length);
  });

  afterAll(async () => {
    geo?.kill();
    await resetDb();
    const db = await getTestDb();
    const schema = await import("../../src/db/schema/index.js");
    expect(await db.$count(schema.members), "the register emptied").toBe(0);
  });

  const NO_TICKS = { country: [], setting: [], clientTypes: [], workTypes: [], registeredWith: [], memberOf: [], languages: [], areasOfExperience: [], alsoTrainedIn: [], specialistTrainings: [], fees: [], access: [] };

  /** The page's answer to one typed search (find-a-therapist.astro, no ticks, no map area). */
  async function answer(q: string, opts: { named?: boolean; place?: string } = {}) {
    const typedQ = q.trim();
    const r = await reading.readSearch(typedQ, population, { ip: "127.0.0.1", staff: false, choosePlace: opts.place ?? null, named: !!opts.named });
    const box = r.postcode && search.postcodeInQuery(typedQ)?.rest.length === 0 ? r.postcode : typedQ;
    const a = directory.facetDirectory(population, {
      q: r.textQ ?? "",
      ...(r.nameQ ? { name: r.nameQ } : {}),
      shuffleSeed: "table",
      ...NO_TICKS,
      ...(r.place ? { place: r.place } : {}),
      limit: 500,
      offset: 0,
    });
    const entries = r.noList ? [] : a.entries;
    const total = r.noList ? 0 : a.total;
    const p = a.place;
    const line = search.directoryCountLine({
      kind: r.kind,
      total,
      label: r.label,
      boundary: r.place?.boundary,
      inside: p?.inside,
      reachMiles: p?.reachMiles,
      nearestMiles: p?.nearestMiles,
      capped: p?.capped,
      beyondCap: p?.beyondCap,
      capMiles: search.PLACE_CAP_MILES,
      nearestPlaces: [...new Set(entries.map((e) => (e.town.split(",")[0] ?? "").trim() || e.country).filter(Boolean))],
      topic: r.topic,
      filtered: false,
      unfilteredTotal: p?.areaTotal,
      unfilteredInside: p?.areaInside,
    });
    const nT = (n: number) => `${n} ${n === 1 ? "therapist" : "therapists"}`;
    const links: string[] = [];
    if (r.others) links.push(`Other places called ${r.others.called}`);
    if (r.named) links.push(`${nT(r.named.count)} named ${r.named.word}`);
    if (r.didYouMean && total === 0) links.push(`Did you mean ${r.didYouMean}?`);
    if (r.topic && total === 0) {
      const anywhere = population.filter((m) => search.matchesListing(directory.textOf(m), r.topic!)).length;
      if (anywhere > 0) links.push(`${nT(anywhere)} ${anywhere === 1 ? "matches" : "match"} “${r.topic}” anywhere`);
    }
    const rows: Row[] = entries.map((e) => ({
      name: e.name,
      detail: [options.registersShort(e.registeredWith), e.distanceMiles != null ? `${e.distanceMiles} mi` : ""].filter(Boolean).join(" · "),
      town: e.town,
      miles: e.distanceMiles ?? null,
    }));
    return { reading: r, box, line, rows, names: rows.map((x) => x.name), pin: r.pin?.label ?? null, links, facets: a.facets };
  }
  type Answer = Awaited<ReturnType<typeof answer>>;

  const ex = expect as unknown as Expect;
  const placeLine = (a: Answer, name: string): PlaceLine => checkPlaceLine(ex, a.line, a.rows, name);
  const noMiles = (l: PlaceLine) => checkNoMiles(ex, l);
  const has = (a: Answer, ...ms: FatMember[]) => {
    for (const m of ms) expect(a.names, `${shownName(m)} is listed`).toContain(shownName(m));
  };
  const hasNot = (a: Answer, ...ms: FatMember[]) => {
    for (const m of ms) expect(a.names, `${shownName(m)} is not listed`).not.toContain(shownName(m));
  };
  const others = (a: Answer, word: string) => expect(a.links).toContain(`Other places called ${word}`);
  const who = (...ms: FatMember[]) => ms.map(shownName).sort();
  /** A topic whose number is exact on this register, with no search pin. */
  const topic = (a: Answer, q: string, people: FatMember[]) => {
    const n = people.length;
    expect(a.line).toBe(`${n} ${n === 1 ? "therapist matches" : "therapists match"} “${q}”`);
    expect([...a.names].sort()).toEqual(who(...people));
    expect(a.pin).toBeNull();
  };
  const count = (items: { value: string; count: number }[], value: string) => items.find((o) => o.value === value)?.count ?? 0;

  /** One row of section 10: the search, and what its answer must be. */
  type TableRow = [title: string, q: string, check: (a: Answer) => void | Promise<void>, opts?: { named?: boolean }];

  const TABLE: Record<string, TableRow[]> = {
    "§10.1 The maintainer's searches": [
      ["London: everyone inside Greater London's shape, nearest the centre first, a pin named London", "London", (a) => {
        expect(placeLine(a, "London").form).toBe("in");
        has(a, M.imogenIreland, M.hesterHayes, M.annaKnowles, M.dafyddLewis);
        // Inside the rectangle, outside the shape; a town that starts "London"; outside it.
        hasNot(a, M.rhianMorrow, M.lenaThorpe, M.petraSaltmarsh);
        expect(a.pin).toBe("London");
      }],
      ["N52TX: the box tidies it to N5 2TX, near N5 2TX, both people at the postcode near the top", "N52TX", (a) => {
        expect(a.box).toBe("N5 2TX");
        expect(placeLine(a, "N5 2TX").form).toBe("near");
        expect(a.names.slice(0, 4)).toEqual(expect.arrayContaining([shownName(M.annaKnowles), shownName(M.tamsinHarrow)]));
        expect(a.pin).toBe("N5 2TX");
      }],
      ["N5 2TX: the same", "N5 2TX", (a) => {
        expect(a.box).toBe("N5 2TX");
        expect(placeLine(a, "N5 2TX").form).toBe("near");
        expect(a.names.slice(0, 4)).toEqual(expect.arrayContaining([shownName(M.annaKnowles), shownName(M.tamsinHarrow)]));
        expect(a.pin).toBe("N5 2TX");
      }],
      ["Denton: Denton, Greater Manchester, with Other places called Denton beside the line", "Denton", (a) => {
        // The seed's Manchester is 5 miles off; the beta's nearest is 40.
        expect(["near", "within-of", "listed-near"]).toContain(placeLine(a, "Denton, Greater Manchester").form);
        others(a, "Denton");
        expect(a.pin).toBe("Denton, Greater Manchester");
      }],
      ["Denton Manchester: the same answer as Denton", "Denton Manchester", async (a) => {
        const denton = await answer("Denton");
        expect(a.line).toBe(denton.line);
        expect(a.names).toEqual(denton.names);
      }],
      ["Cambridge: the city, everyone inside it, nearest the centre first", "Cambridge", (a) => {
        // Seeded inside the city; on the beta, nobody ("No therapists listed near Cambridge").
        expect(placeLine(a, "Cambridge").form).toBe("in");
        expect(a.pin).toBe("Cambridge");
      }],
    ],
    "§10.1 topics": [
      ["sexuality: the word itself, and through the word list sexual orientation and LGBT", "sexuality", (a) => {
        expect(a.line).toMatch(/^\d+ therapists match “sexuality”$/);
        has(a, M.hesterHayes, M.marcusMilton, M.annaKnowles);
        // "Sex addiction" is not sexuality.
        hasNot(a, M.jonahWebb);
      }],
    ],
    "§10.2 postcodes": [
      ...(["N5", "n5", "N5 2"] as const).map((q): TableRow => [`${q}: one district search, near N5, the box saying N5`, q, async (a) => {
        expect(a.box).toBe("N5");
        expect(placeLine(a, "N5").form).toBe("near");
        expect(a.line).toBe((await answer("N5")).line);
      }]),
      ["London N5: a postcode anywhere wins, the place word dropped", "London N5", async (a) => {
        expect(a.line).toBe((await answer("N5")).line);
      }],
      ["CB2 1TN: a full postcode in Cambridge, nearest first", "CB2 1TN", (a) => {
        expect(["near", "within-of", "listed-near"]).toContain(placeLine(a, "CB2 1TN").form);
      }],
      ["ZZ99 9ZZ: We couldn't find the postcode, and no list", "ZZ99 9ZZ", (a) => {
        expect(a.line).toBe("We couldn't find the postcode ZZ99 9ZZ. Check it and try again.");
        expect(a.rows).toHaveLength(0);
      }],
    ],
    "§10.2 places, UK": [
      ["Camden: the borough by its shape", "Camden", (a) => expect(placeLine(a, "Camden").form).toBe("in")],
      ["Hackney: the borough, not the suburb", "Hackney", (a) => {
        expect(["in", "in-and-more"]).toContain(placeLine(a, "Hackney").form);
        // One answer: the suburb's point joined the borough, so no "Hackney, Greater London" and no Other places.
        expect(a.pin).toBe("Hackney");
        expect(a.links.filter((l) => l.startsWith("Other places called"))).toEqual([]);
      }],
      ["Highbury: a suburb with no boundary, near Highbury, Islington (Somerset has one too)", "Highbury", (a) => {
        expect(placeLine(a, "Highbury, Islington").form).toBe("near");
        others(a, "Highbury");
      }],
      ["Kingston: Kingston upon Thames, nobody listed in it, Other places called Kingston", "Kingston", (a) => {
        // Nobody inside the borough, as on the beta.
        expect(placeLine(a, "Kingston upon Thames").form).toBe("listed-in-within");
        others(a, "Kingston");
      }],
      ["Washington: Washington, Tyne and Wear, not the US capital", "Washington", (a) => {
        const line = placeLine(a, "Washington, Tyne and Wear");
        // The town has a boundary: nobody inside, so "No therapists listed in" when someone is within 25 miles.
        expect(["listed-in-within", "listed-near"]).toContain(line.form);
        expect(line.rows[0]!.miles!).toBeLessThan(20);
        others(a, "Washington");
      }],
      ["Wellington: Wellington, Somerset (a town beats a bigger suburb), not New Zealand's capital", "Wellington", (a) => {
        expect(["near", "within-of", "listed-near"]).toContain(placeLine(a, "Wellington, Somerset").form);
        others(a, "Wellington");
      }],
      ["Hamilton: Hamilton, South Lanarkshire, Glasgow's members nearest", "Hamilton", (a) => {
        const line = placeLine(a, a.line.includes("Hamilton, South Lanarkshire") ? "Hamilton, South Lanarkshire" : "Hamilton");
        expect(["near", "within-of"]).toContain(line.form);
        expect(line.rows[0]!.miles!).toBeLessThan(15);
        others(a, "Hamilton");
      }],
      ["Chelsea: Chelsea, London, not Massachusetts", "Chelsea", (a) => {
        const line = placeLine(a, "Chelsea, London");
        expect(line.form).toBe("near");
        expect(line.rows[0]!.miles!).toBeLessThan(2);
        others(a, "Chelsea");
      }],
      ["Watford: the town and its boundary are one answer; nobody listed in it; Watford, Hertfordshire beside Northamptonshire's", "Watford", (a) => {
        expect(placeLine(a, "Watford, Hertfordshire").form).toBe("listed-in-within");
        others(a, "Watford");
      }],
      ["Richmond: the London Borough of Richmond upon Thames, a council area over the town in Yorkshire", "Richmond", (a) => {
        expect(["in", "in-and-more"]).toContain(placeLine(a, "Richmond upon Thames").form);
        has(a, M.dafyddLewis);
        others(a, "Richmond");
      }],
      ["Middlesex: the county by its shape, no miles", "Middlesex", (a) => {
        const line = placeLine(a, "Middlesex");
        expect(line.form).toBe("in");
        noMiles(line);
        has(a, M.imogenIreland);
      }],
      ["Kent: 2 therapists in Kent, then the nearest outside it, no miles", "Kent", (a) => {
        const line = placeLine(a, "Kent");
        expect(line.form).toBe("in-showing");
        expect(line.inside).toBe(2);
        expect(a.names.slice(0, 2)).toEqual([shownName(M.tamaraSeers), shownName(M.hugoHetherby)]);
        expect(line.total - 2).toBeGreaterThanOrEqual(10);
        noMiles(line);
      }],
      ["Essex: 1 therapist in Essex, then the nearest outside it", "Essex", (a) => {
        const line = placeLine(a, "Essex");
        expect(line.form).toBe("in-showing");
        expect(line.inside).toBe(1);
        expect(a.names[0]).toBe(shownName(M.antonVenn));
        noMiles(line);
      }],
      ["Yorkshire: the county by its shape, no miles", "Yorkshire", (a) => {
        const line = placeLine(a, "Yorkshire");
        // Seeded inside; on the beta, nobody (that form is Northern Ireland's row here).
        expect(line.form).toBe("in");
        noMiles(line);
      }],
      ["Wales: the nation by its published pins, no miles", "Wales", (a) => {
        const line = placeLine(a, "Wales");
        expect(line.form).toBe("in");
        noMiles(line);
      }],
      ["Scotland: the nation, Thurso included, no miles", "Scotland", (a) => {
        const line = placeLine(a, "Scotland");
        expect(line.form).toBe("in");
        has(a, M.jonahWebb);
        noMiles(line);
      }],
      ["Northern Ireland: nobody listed in it, then the nearest outside it", "Northern Ireland", (a) => {
        const line = placeLine(a, "Northern Ireland");
        expect(line.form).toBe("none-in-showing");
        expect(line.total).toBeGreaterThanOrEqual(10);
        noMiles(line);
      }],
      ["Northern Ireland's capped form: nobody in Belarus, the 4 within 150 miles", "Belarus", (a) => {
        const line = placeLine(a, "Belarus");
        expect(line.form).toBe("none-in-capped");
        expect(line.total).toBe(4);
        expect(a.line).toBe("No therapists listed in Belarus. Showing the 4 within 150 miles.");
      }],
      ["Manchester: the city, everyone inside it", "Manchester", (a) => expect(placeLine(a, "Manchester").form).toBe("in")],
      ["Brighton: no boundary, nearest first", "Brighton", (a) => expect(["near", "within-of"]).toContain(placeLine(a, "Brighton").form)],
      ["Swindon: town and borough one answer; 1 inside by its published pin, and more within the reach", "Swindon", (a) => {
        const line = placeLine(a, "Swindon");
        expect(line.form).toBe("in-and-more");
        expect(line.inside).toBe(1);
        expect(a.names[0]).toBe(shownName(M.nicoRowe));
        // Miles: the council area reads as a town, not a county.
        expect(line.rows[0]!.miles).not.toBeNull();
        others(a, "Swindon");
      }],
      ["Newport: Newport, Wales, the council area (a county answer) read as a town, Other places called Newport", "Newport", (a) => {
        const line = placeLine(a, "Newport, Wales");
        expect(["in", "in-and-more", "listed-in-within"]).toContain(line.form);
        // Cardiff, not Shropshire or the Isle of Wight, is nearest.
        expect(line.rows[0]!.miles!).toBeLessThan(15);
        others(a, "Newport");
      }],
      ["Perth: Perth, Scotland; nobody within 25 miles", "Perth", (a) => {
        expect(placeLine(a, a.line.includes("Perth, Scotland") ? "Perth, Scotland" : "Perth").form).toBe("listed-near");
        others(a, "Perth");
      }],
      ["Boston: Boston, Lincolnshire, by its boundary; Spalding first", "Boston", (a) => {
        expect(placeLine(a, "Boston, Lincolnshire").form).toBe("listed-in-within");
        expect(a.names[0]).toBe(shownName(M.emmaJarrow));
        others(a, "Boston");
      }],
      ["Hayes: Hayes, Hillingdon (the bigger of two suburbs), with the people named Hayes beside the line", "Hayes", async (a) => {
        expect(placeLine(a, "Hayes, Hillingdon").form).toBe("near");
        others(a, "Hayes");
        const link = a.links.find((l) => /^\d+ therapists? named Hayes$/.test(l));
        expect(link, "N therapists named Hayes, beside the line").toBeTruthy();
        // The link: the name, not the place.
        const named = await answer("Hayes", { named: true });
        expect(named.line).toMatch(/^\d+ therapists? named “Hayes”$/);
        expect(named.line.startsWith(link!.split(" named")[0]!)).toBe(true);
        has(named, M.hesterHayes);
      }],
      ["Preston: Preston, Lancashire; nobody within 25 miles; 1 therapist named Preston", "Preston", (a) => {
        expect(placeLine(a, a.line.includes("Preston, Lancashire") ? "Preston, Lancashire" : "Preston").form).toBe("listed-near");
        others(a, "Preston");
        expect(a.links).toContain("1 therapist named Preston");
      }],
      ["Scarborough: Scarborough, North Yorkshire (Kent has one too); nobody within 25 miles; 1 therapist named Scarborough", "Scarborough", (a) => {
        expect(placeLine(a, "Scarborough, North Yorkshire").form).toBe("listed-near");
        expect(a.links).toContain("1 therapist named Scarborough");
      }],
      ["Scarborough: the nearest is 25.06 miles off and shows as 25.1 mi, so nobody is within 25", "Scarborough", (a) => {
        expect(a.rows[0]).toMatchObject({ name: "Ingrid Saltwick", miles: 25.1 });
        expect(a.line).toMatch(/^No therapists listed near Scarborough, North Yorkshire\. /);
      }],
      ["Lewis: the Isle of Lewis; the 1 within 150 miles is in Thurso; 1 therapist named Lewis", "Lewis", (a) => {
        const line = placeLine(a, "the Isle of Lewis");
        expect(line.form).toBe("listed-near");
        expect(line.total).toBe(1);
        expect(a.names[0]).toBe(shownName(M.jonahWebb));
        expect(a.links).toContain("1 therapist named Lewis");
      }],
      ["Paul: Paul, Cornwall (a UK village), not Paul, Idaho (a 'city' of 1,195), Other places called Paul", "Paul", (a) => {
        expect(placeLine(a, "Paul, Cornwall").text).not.toContain("Minidoka");
        others(a, "Paul");
      }],
      ["Paul: the nearest is 25.04 miles off and shows as 25 mi, so someone is within 25", "Paul", (a) => {
        expect(a.rows[0]).toMatchObject({ name: "Morwenna Kestle", miles: 25 });
        expect(placeLine(a, "Paul, Cornwall").form).toBe("within-of");
      }],
    ],
    "§10.2 places, abroad": [
      ["Kilkenny: Kilkenny, Ireland, named with its country beside Other places called Kilkenny", "Kilkenny", (a) => {
        placeLine(a, "Kilkenny, Ireland");
        others(a, "Kilkenny");
      }],
      ["Ireland: the country, never the hamlet in Bedfordshire; 1 therapist named Ireland", "Ireland", (a) => {
        const line = placeLine(a, "Ireland");
        expect(line.form).toBe("in");
        noMiles(line);
        expect(a.rows.every((r) => !/Bedford/.test(r.town))).toBe(true);
        expect(a.links).toContain("1 therapist named Ireland");
      }],
      ["Lisbon: named in English; nobody listed near it; the 2 within 150 miles, Madrid not reached for", "Lisbon", (a) => {
        expect(placeLine(a, "Lisbon").form).toBe("listed-near");
        expect([...a.names].sort()).toEqual(who(M.elizaPreston, M.ritaValente));
        expect(a.line).not.toContain("Lisboa");
      }],
      ["Paris: Paris, France, by the city's shape (Vincennes is outside it)", "Paris", (a) => {
        expect(placeLine(a, "Paris").form).toBe("in");
        hasNot(a, M.mabelleVincent);
      }],
      ["New York: 1 therapist in New York. Nobody else within 150 miles.", "New York", (a) => {
        expect(a.line).toBe("1 therapist in New York. Nobody else within 150 miles.");
        expect(a.names[0]).toBe(shownName(M.linusGarth));
      }],
      ["Vilnius: 4 therapists in Vilnius. Nobody else within 150 miles.", "Vilnius", (a) => {
        expect(a.line).toBe("4 therapists in Vilnius. Nobody else within 150 miles.");
        has(a, M.rasaPetraityte);
      }],
      ["United States: the country by its shape, no miles", "United States", (a) => {
        expect(a.line).toBe("2 therapists in the United States. Nobody else within 150 miles.");
        noMiles(placeLine(a, "the United States"));
      }],
      ["Londn: the geocoder's own reading, London", "Londn", async (a) => {
        expect(a.line).toBe((await answer("London")).line);
      }],
      ["Nobody within 150 miles (Reykjavik): the nearest 3, and the line names where they are", "Reykjavik", (a) => {
        expect(placeLine(a, "Reykjavik").form).toBe("beyond-cap");
        const towns = [...new Set(a.rows.map((r) => r.town.split(",")[0]!.trim()))];
        const said = a.line.match(/The nearest (?:is|are) in (.+)\.$/)![1]!;
        expect(said.split(/, | and /)).toEqual(towns);
        expect(a.names[0]).toBe(shownName(M.jonahWebb));
      }],
    ],
    "§2.1 a place as a visitor types it (Nominatim's own answers, 8 Nov 2026)": (
      [
        ["Isle of Wight", "the Isle of Wight"],
        ["The Wirral", "Wirral"],
        ["Oxford UK", "Oxford"],
        ["Cambridge England", "Cambridge"],
        ["Caerdydd", "Cardiff"],
        ["Kilkenny", "Kilkenny, Ireland"],
      ] as const
    ).map(([q, place]): TableRow => [`${q}: a search around ${place}, not text`, q, (a) => {
      expect(placeLine(a, place).text).not.toContain("“");
      expect(a.pin).toBe(place);
    }]),
    "§10.2 topics": [
      ["grief: 3, bereavement through the word list", "grief", (a) => topic(a, "grief", [M.hesterHayes, M.markWhitlow, M.rhianMorrow])],
      ["bereavement: the same 3, both ways", "bereavement", (a) => topic(a, "bereavement", [M.hesterHayes, M.markWhitlow, M.rhianMorrow])],
      ...(["LGBT", "sexual orientation"] as const).map((q): TableRow => [`${q}: finds the other and sexuality`, q, (a) => {
        expect(a.line).toMatch(new RegExp(`^\\d+ therapists match “${q}”$`));
        has(a, M.hesterHayes, M.marcusMilton, M.annaKnowles);
      }]),
      ["couples: 4, the plural matching couple; relationships is not on the word list", "couples", (a) => topic(a, "couples", [M.annaKnowles, M.marcusMilton, M.tamaraSeers, M.roseScarborough])],
      ["supervision: 2", "supervision", (a) => topic(a, "supervision", [M.tamsinHarrow, M.nicoRowe])],
      ["online: in a bio, not the Online setting", "online", (a) => topic(a, "online", [M.hugoHetherby, M.antonVenn, M.coraLindqvist])],
      ["sex addiction: every word, any order", "sex addiction", (a) => topic(a, "sex addiction", [M.jonahWebb])],
      ["eating disorders: disorders matches disordered", "eating disorders", (a) => topic(a, "eating disorders", [M.emmaJarrow])],
      ["loss: 3, not lost", "loss", (a) => topic(a, "loss", [M.hesterHayes, M.dafyddLewis, M.markWhitlow])],
      ["anxiety: 4", "anxiety", (a) => topic(a, "anxiety", [M.hesterHayes, M.dafyddLewis, M.bryonyAchebeLund, M.nicoRowe])],
      ["Italian: the languages field, as text, at least everyone the rail counts", "Italian", async (a) => {
        const speakers = count((await answer("")).facets.languages, "Italian");
        expect(speakers).toBeGreaterThan(0);
        expect(a.line).toMatch(/^\d+ therapists match “Italian”$/);
        expect(Number(a.line.match(/^\d+/)![0])).toBeGreaterThanOrEqual(speakers);
        has(a, M.annaKnowles);
      }],
      ["UKCP: everyone the rail counts as UKCP, plus a bio that says UKCP", "UKCP", async (a) => {
        const accredited = count((await answer("")).facets.registeredWith, "UKCP");
        expect(accredited).toBeGreaterThan(0);
        // Tamsin Harrow is BACP-accredited; her bio says "UKCP-registered".
        expect(a.line).toBe(`${accredited + 1} therapists match “UKCP”`);
      }],
    ],
    "§10.2 a place plus topic words": [
      ["couples Brighton: nobody in Brighton, 4 anywhere", "couples Brighton", (a) => {
        expect(a.line).toMatch(/^No therapists near Brighton match “couples”\./);
        expect(a.links).toContain("4 therapists match “couples” anywhere");
      }],
      ["CBT Leeds: nobody in Leeds, 1 anywhere", "CBT Leeds", (a) => {
        expect(a.line).toMatch(/^No therapists near Leeds, West Yorkshire match “CBT”\./);
        expect(a.links).toContain("1 therapist matches “CBT” anywhere");
      }],
    ],
    "§10.2 names": [
      ["Anna Knowels: nobody matches, Did you mean Anna Knowles?", "Anna Knowels", (a) => {
        expect(a.line).toMatch(/^No therapists match “Anna Knowels”/);
        expect(a.links).toContain("Did you mean Anna Knowles?");
        expect(a.rows).toHaveLength(0);
      }],
      ["Aine: accents never matter, Áine Fennick-Brookes", "Aine", (a) => {
        expect(a.line).toBe("1 therapist named “Aine”");
        expect(a.names).toEqual([shownName(M.aineFennickBrookes)]);
      }],
      ["Hester Hayes: a full name always finds the person, never the place", "Hester Hayes", (a) => {
        expect(a.line).toBe("1 therapist named “Hester Hayes”");
        expect(a.names).toEqual([shownName(M.hesterHayes)]);
        expect(a.pin).toBeNull();
      }],
      ["Martin: a first name lists those named Martin", "Martin", (a) => {
        expect(a.line).toMatch(/^\d+ therapists? named “Martin”$/);
        expect(a.names.length).toBeGreaterThan(0);
        for (const n of a.names) expect(n).toMatch(/\bMartin\b/);
      }],
      ...(["Achebe-Lund", "Achebe", "Lund"] as const).map((q): TableRow => [`§1.1 ${q}: a hyphenated name matches whole and by its parts`, q, (a) => has(a, M.bryonyAchebeLund)]),
    ],
    "§10.2 what finds nobody": [
      ["Brimingham: No therapists match, and places are not corrected after Enter", "Brimingham", (a) => {
        expect(a.line).toBe("No therapists match “Brimingham”");
        expect(a.rows).toHaveLength(0);
        expect(a.links.some((l) => /Did you mean Birmingham/.test(l))).toBe(false);
      }],
    ],
    "§4.5 Registered with and Member of": [
      ["Hearthstone: a typed name is found by the search box and is never a filter option", "Hearthstone", (a) => {
        expect(a.names).toEqual(["Wren Tregothnan"]);
        expect(a.facets.memberOf.map((o) => o.value)).not.toContain("other");
        expect(a.facets.registeredWith.map((o) => o.value)).not.toContain("another");
      }],
      ["Texas Board: a typed register name is found by the search box", "Texas Board", (a) => expect(a.names).toContain("Wren Tregothnan")],
      ["British Association for Counselling: a register's full name finds its members", "British Association for Counselling", (a) => expect(a.names).toContain("Wren Tregothnan")],
    ],
  };

  for (const [section, rows] of Object.entries(TABLE)) {
    describe(section, () => {
      for (const [title, q, check, opts] of rows) {
        it(title, async () => {
          await check(await answer(q, opts));
        });
      }
    });
  }
});
