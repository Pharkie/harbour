// Where a member's address PLACES them — the country the geocoder said, and for
// the UK its nation — and the one rule for reading it against the country they
// typed. Client-safe (no DB, env or service imports): the People island, the
// public directory and the services all decide this identically.
//
// 🛑 THE RULE: country is DERIVED from the placed address, with no override.
// When an address places — a UK postcode through the postcode service, or a
// town Nominatim found — Harbour keeps the provider's country and, for the UK,
// its nation. Every screen that asks which country a member is in reads the
// PLACED value and falls back to the typed one only when nothing placed, so the
// Country facet and the map cannot disagree. A wrong answer is fixed by
// correcting the address, never by editing the country (a typed "United
// Kingdom" is often a WordPress billing default).

import { canonicalCountry, countryFromCode, UK_CANONICAL } from "./countries.js";
import { isPlaceable } from "./work-locations.js";

/** The four nations, in the order the rail, the report and the map list them. */
export const UK_NATIONS = ["England", "Scotland", "Wales", "Northern Ireland"] as const;
export type UkNation = (typeof UK_NATIONS)[number];

export const isUkNation = (value: unknown): value is UkNation =>
  typeof value === "string" && (UK_NATIONS as readonly string[]).includes(value);

/**
 * The UK-nation facet's fifth option: a UK member whose nation nothing could
 * say. Nearly always somebody with no postcode — the postcode service names the
 * nation on every hit, so the only UK members without one are placed by a town
 * Nominatim gave no state for, or placed by nothing and filed under the UK from
 * what they typed. The label names the fix.
 */
export const NO_NATION = "No postcode";

/** Every value the nation facet offers. */
export const NATION_BUCKETS: readonly string[] = [...UK_NATIONS, NO_NATION];

/**
 * The Crown Dependencies, by postcode area. Their own countries in
 * lib/countries.ts (JE, GG, IM), NOT part of the United Kingdom — so a member
 * in St Helier files under Jersey, never under the UK or any UK nation.
 *
 * 🛑 THESE POSTCODES DO NOT GO TO THE POSTCODE SERVICE. postcodes.io answers a
 * full JE/GY postcode with 200 and NO coordinates (`latitude: null`,
 * `country: "Channel Islands"` — tests/fixtures/geocode/postcodesio-je23js.json)
 * and an outcode with 404. `crownDependencyOf` is how services/home-address.ts
 * tells them apart: a JE/GY/IM postcode is placed by Nominatim, as
 * "<town>, Jersey" (or "<postcode>, Jersey" with no town), and the country
 * comes back from Nominatim's `country_code` (`je` —
 * nominatim-addr-st-helier-jersey.json).
 */
export const CROWN_DEPENDENCIES: Readonly<Record<string, string>> = { JE: "Jersey", GY: "Guernsey", IM: "Isle of Man" };

/** The Crown Dependency a postcode belongs to, by its area letters, or null
 *  for everything else (including a blank). "G12" is Glasgow, not Guernsey:
 *  the area is the letters before the first digit, so GY needs both. */
export function crownDependencyOf(postcode: string | null | undefined): string | null {
  const m = /^([A-Z]{1,2})\d/.exec((postcode ?? "").toUpperCase().replace(/\s+/g, ""));
  return m ? (CROWN_DEPENDENCIES[m[1]!] ?? null) : null;
}

/**
 * Why a placeable address is not on the map — `members.placed_failure`.
 *
 * Three values, one per thing that can go wrong, and the third is the one that
 * matters most: `unavailable` means NOBODY ANSWERED (a 429, a timeout, a dead
 * socket), which is worth trying again with nothing changed, whereas the
 * other two are the provider's definite answer and the fix is the address.
 * The report labels below are the office's words for them.
 */
export const PLACED_FAILURES = ["postcode_unknown", "town_not_found", "unavailable"] as const;
export type PlacedFailure = (typeof PLACED_FAILURES)[number];

export const isPlacedFailure = (value: unknown): value is PlacedFailure =>
  typeof value === "string" && (PLACED_FAILURES as readonly string[]).includes(value);

export const PLACED_FAILURE_LABELS: Readonly<Record<PlacedFailure, string>> = {
  postcode_unknown: "Postcode not known to the postcode service",
  town_not_found: "Town not found",
  unavailable: "The service did not answer",
};

/** The two states that are not a provider's failure but still leave a member
 *  off the map: no postcode and no town at all, and a placeable address nothing
 *  has looked up yet (a provider that was down at the time records
 *  `unavailable`; this is a row that was never asked about). */
export const NOTHING_TO_PLACE = "Nothing to place";
export const NOT_TRIED = "Not tried yet";

/** A member whose address COULD place them and has not: the "Not placed"
 *  option in the People rail, and the population of the report. A member with
 *  nothing to place by is not "unplaced" — there was nothing to fail. */
export function isUnplaced(m: { postcode: string | null | undefined; town: string | null | undefined; latitude: number | null | undefined }): boolean {
  return isPlaceable(m) && m.latitude == null;
}

/**
 * The one sentence the report prints for a member who is not on the map: the
 * recorded failure's label; "Nothing to place" when the address has neither
 * postcode nor town; "Not tried yet" when it has one and no attempt is
 * recorded.
 */
export function unplacedReason(m: {
  postcode: string | null | undefined;
  town: string | null | undefined;
  placedFailure: string | null | undefined;
  placedAttemptedAt: Date | string | null | undefined;
}): string {
  if (!isPlaceable(m)) return NOTHING_TO_PLACE;
  if (isPlacedFailure(m.placedFailure)) return PLACED_FAILURE_LABELS[m.placedFailure];
  return m.placedAttemptedAt ? PLACED_FAILURE_LABELS.unavailable : NOT_TRIED;
}

/**
 * THE DERIVE RULE. The placed country when there is one; otherwise what the
 * member typed, canonicalised ("UK" → "United Kingdom"); otherwise null.
 */
export function effectiveCountry(m: { country: string | null | undefined; placedCountry: string | null | undefined }): string | null {
  const placed = (m.placedCountry ?? "").trim();
  if (placed) return placed;
  return canonicalCountry(m.country) || null;
}

/**
 * The nation a member files under in the UK-nation group. Only meaningful for a
 * member whose effective country is the UK — the caller scopes it; a nation is
 * never stored for anyone else.
 */
export function nationBucketOf(nation: string | null | undefined): string {
  return isUkNation(nation) ? nation : NO_NATION;
}

/**
 * The nation a UK postcode AREA belongs to, from its letters — England unless
 * the area is one of Scotland's sixteen, Wales's five or Northern Ireland's one.
 *
 * 🛑 THIS IS THE FALLBACK, NOT THE ANSWER. The postcode service names the
 * nation on every hit and that is what Harbour stores; this table exists for
 * two places that have no provider to ask — the dev seed, which writes real
 * coordinates straight from the fixture, and a DISTRICT the service says
 * straddles a border (postcodes.io answers `["England", "Wales"]` for SY10,
 * `["England", "Scotland"]` for TD15), where this picks the side the district
 * mostly sits on.
 *
 * Three areas cross a border and are split by district, from the Royal Mail
 * area lists: SY is Shrewsbury (England) up to SY14 and Welshpool, Newtown and
 * Aberystwyth (Wales) from SY15; CH is Chester (England) except CH5–CH8, which
 * are Flintshire; TD is the Scottish Borders except TD15, Berwick-upon-Tweed.
 * The Crown Dependencies (GY, JE, IM) and BFPO are not UK nations and give null.
 */
export function ukNationFromPostcode(postcode: string | null | undefined): UkNation | null {
  const compact = (postcode ?? "").toUpperCase().replace(/\s+/g, "");
  const m = /^([A-Z]{1,2})(\d{1,2})/.exec(compact);
  if (!m) return null;
  const area = m[1]!;
  const district = Number(m[2]);
  if (["GY", "JE", "IM", "BF"].includes(area)) return null;
  if (area === "BT") return "Northern Ireland";
  if (area === "SY") return district >= 15 ? "Wales" : "England";
  if (area === "CH") return district >= 5 && district <= 8 ? "Wales" : "England";
  if (area === "TD") return district === 15 ? "England" : "Scotland";
  if (["AB", "DD", "DG", "EH", "FK", "G", "HS", "IV", "KA", "KW", "KY", "ML", "PA", "PH", "ZE"].includes(area)) return "Scotland";
  if (["CF", "LD", "LL", "NP", "SA"].includes(area)) return "Wales";
  return "England";
}

/** What a geocoder said about where a place is. */
export type PlacedIn = { country: string | null; nation: UkNation | null };

export const UNPLACED: PlacedIn = { country: null, nation: null };

/**
 * The country and nation in a postcodes.io hit.
 *
 * `result.country` is a STRING on the postcode endpoint ("England" —
 * tests/fixtures/geocode/postcodesio-sw1a1aa.json) and an ARRAY on the outcode
 * endpoint (`["Northern Ireland"]` for BT60, `["England","Wales"]` for SY10),
 * because a district can straddle a border. One nation is the answer; several
 * are settled by the area table, which names the side the district mostly sits
 * on. A hit that carries nothing usable is still a UK postcode, so the country
 * is the UK and the nation is unknown.
 */
export function placeFromPostcodesIo(country: unknown, postcode: string): PlacedIn {
  const named = (Array.isArray(country) ? country : [country]).filter((c): c is string => typeof c === "string" && c.trim() !== "");
  const nations = [...new Set(named.filter(isUkNation))];
  if (nations.length === 1) return { country: UK_CANONICAL, nation: nations[0]! };
  if (nations.length > 1) {
    const byArea = ukNationFromPostcode(postcode);
    return { country: UK_CANONICAL, nation: byArea && nations.includes(byArea) ? byArea : nations[0]! };
  }
  // A name that is not one of the four would be a place of its own rather
  // than the UK. postcodes.io has one such value — "Channel Islands", on a
  // full JE/GY postcode, with NO coordinates — and that answer never reaches
  // here: a Crown Dependency postcode is routed to Nominatim before the
  // postcode service is asked (`crownDependencyOf`, above).
  const other = named[0] ? canonicalCountry(named[0]) : "";
  return { country: other || UK_CANONICAL, nation: null };
}

/**
 * The country and nation in a Nominatim hit's `address` block (`addressdetails=1`).
 *
 * The COUNTRY comes from `country_code`, never from the `country` name: the
 * code is language-independent, and Nominatim answers in whatever language it
 * likes ("Ελλάς" for Athens without `accept-language`). The NATION is
 * `address.state` when the country is the UK and the state is one of the four
 * — "Scotland" for Edinburgh, "England" for London, "Wales" for Cardiff,
 * "Northern Ireland" for Belfast (tests/fixtures/geocode/nominatim-addr-*.json).
 * Anything else — a state that is a county, no state at all — is an unknown
 * nation, which the rail files as "No postcode".
 */
export function placeFromNominatimAddress(address: unknown): PlacedIn {
  if (!address || typeof address !== "object") return UNPLACED;
  const a = address as { country_code?: unknown; country?: unknown; state?: unknown };
  const fromCode = typeof a.country_code === "string" ? countryFromCode(a.country_code) : "";
  const country = fromCode || (typeof a.country === "string" ? canonicalCountry(a.country) : "") || null;
  const nation = country === UK_CANONICAL && isUkNation(a.state) ? a.state : null;
  return { country, nation };
}

/**
 * What the MEMBER sees under their own address when it is not on the map.
 * The operator's sentence (`unplacedReason`) names the machinery ("Not tried
 * yet", "The service did not answer"), which means nothing to a member. A
 * member can act on exactly two of the reasons, so those two get a sentence in
 * their own terms and the rest get nothing: a pending or failed lookup is
 * Harbour's to retry, not theirs to worry about. The office still reads the
 * full reason on the record, so nobody is given a different FACT — only a
 * different sentence.
 */
export function memberUnplacedLine(reason: string | null | undefined): string | null {
  if (reason === PLACED_FAILURE_LABELS.postcode_unknown) return "We couldn\u2019t find that postcode";
  if (reason === PLACED_FAILURE_LABELS.town_not_found) return "We couldn\u2019t find that town";
  return null;
}

// ── Region: the level below the country ──────────────────────────────────────

/**
 * The region in a Nominatim `address` block, for a hit already placed in
 * `country`.
 *
 * In the UK, `state` is the NATION, so the region is `state_district`, and
 * only in England, whose regions are what it carries ("West Midlands" for
 * Birmingham). Scotland, Wales and Northern Ireland get none: the nation is
 * their region. Elsewhere it is the first-level division, `state` ("Texas",
 * "Attica", "Campania"), or `state_district` where there is no state
 * (Ireland's provinces). Read off live answers checked on 2026-10-28.
 */
export function regionFromNominatimAddress(address: unknown, placed: PlacedIn): string | null {
  if (!address || typeof address !== "object" || !placed.country) return null;
  const a = address as { state?: unknown; state_district?: unknown };
  const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  if (placed.country === UK_CANONICAL) return placed.nation === "England" ? text(a.state_district) : null;
  return text(a.state) ?? text(a.state_district);
}

/**
 * The region in a postcodes.io answer: its `region` field, which names the
 * English regions ("London", "South East") and is null in Scotland, Wales and
 * Northern Ireland. An outcode answer carries no `region`; the caller asks
 * for the nearest full postcode instead (services/geocode.ts).
 */
export function regionFromPostcodesIo(region: unknown, placed: PlacedIn): string | null {
  if (placed.country !== UK_CANONICAL || placed.nation !== "England") return null;
  return typeof region === "string" && region.trim() !== "" ? region.trim() : null;
}

/** The bucket for a placed member or donor with no region the provider named. */
export const NO_REGION = "Region not known";

/**
 * One country's breakdown, as both place reports print it: the rows under the
 * country's own row.
 *
 * The UK is broken down by nation (England, Scotland, Wales, Northern Ireland,
 * "No postcode"), with England's regions listed under England as
 * "England · London" and so on. Any other country is broken down by region
 * when at least one of its people has one, with "Region not known" for the
 * rest. A country where nobody has a region has no breakdown.
 *
 * Pure, so the member and donation reports share one rule. `values` are summed
 * with `add`; the order within a level is by `rank`, largest first.
 */
export type PlaceTally<T> = { country: string; nation: string | null; region: string | null; value: T };
export type PlaceSubrow<T> = { label: string; nation?: string; value: T };

export function placeBreakdown<T>(
  country: string,
  tallies: readonly PlaceTally<T>[],
  add: (a: T, b: T) => T,
  rank: (v: T) => number,
): PlaceSubrow<T>[] {
  const mine = tallies.filter((t) => t.country === country);
  const sum = (rows: readonly PlaceTally<T>[]): T => rows.slice(1).reduce((acc, r) => add(acc, r.value), rows[0]!.value);
  const byRegion = (rows: readonly PlaceTally<T>[], prefix: string): PlaceSubrow<T>[] => {
    if (!rows.some((r) => r.region)) return [];
    const groups = new Map<string, PlaceTally<T>[]>();
    for (const r of rows) {
      const key = r.region ?? NO_REGION;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const named = [...groups.entries()].filter(([k]) => k !== NO_REGION).map(([k, rs]) => ({ label: `${prefix}${k}`, value: sum(rs) }));
    named.sort((a, b) => rank(b.value) - rank(a.value) || a.label.localeCompare(b.label));
    const unknown = groups.get(NO_REGION);
    return unknown ? [...named, { label: `${prefix}${prefix ? NO_REGION.toLowerCase() : NO_REGION}`, value: sum(unknown) }] : named;
  };
  if (country !== UK_CANONICAL) return byRegion(mine, "");
  const out: PlaceSubrow<T>[] = [];
  for (const bucket of NATION_BUCKETS) {
    const rows = mine.filter((r) => nationBucketOf(r.nation) === bucket);
    if (rows.length === 0) continue;
    out.push({ label: bucket, nation: bucket, value: sum(rows) });
    if (bucket === "England") out.push(...byRegion(rows, "England · "));
  }
  return out;
}
