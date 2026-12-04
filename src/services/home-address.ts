import { and, eq, isNull, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import { crownDependencyOf, type PlacedFailure } from "../lib/placed-country.js";
import { isPlaceable } from "../lib/work-locations.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { geocodeLocationDetailed, geocodePostcodeDetailed, type GeocodeAnswer, type GeocodeOptions } from "./geocode.js";

/**
 * Where a member's HOME address puts them on the map, which country (and UK
 * nation) that is, and when Harbour last tried and why it failed if it did.
 *
 * One implementation, for the admin record and the member's own pages alike.
 *
 * The rule itself is lib/work-locations.ts isPlaceable: a postcode OR a town.
 * A UK postcode goes to postcodes.io (exact); a bare town goes to Nominatim as
 * "<town>, <country>", which is worldwide — "Athens" without its country lands in
 * Georgia, USA about as often as Greece.
 *
 * 🛑 A CROWN DEPENDENCY POSTCODE IS NOT A UK POSTCODE. Jersey, Guernsey and the
 * Isle of Man are their own countries in the vocabulary, and the postcode
 * service does not place them (a full JE/GY postcode answers 200 with no
 * coordinates; the outcode 404s). A JE/GY/IM postcode goes to Nominatim instead,
 * as "<town>, Jersey" (or "<postcode>, Jersey" when there is no town), and the
 * placed country is what Nominatim's `country_code` says: Jersey, never the UK.
 *
 * 🛑 THE PLACED COUNTRY IS WRITTEN HERE AND NOWHERE ELSE. Whatever geocodes the
 * home address also records the provider's country and nation into
 * `placed_country` / `placed_nation`, so a member cannot be in one country on the
 * map and another in the rail. Nothing writes those two columns from user
 * input; a wrong value is corrected by correcting the address.
 *
 * AND THE ATTEMPT IS RECORDED WITH IT. `placed_attempted_at` and
 * `placed_failure` say when the address was last looked up and, if it is not
 * on the map, why — so "Addresses that could not be placed" is a report over
 * the data, and a member who has never been looked up is distinguishable from
 * one the provider does not know.
 */

/** The six columns a home-address geocode sets, together. */
export type HomePlacement = {
  latitude: number | null;
  longitude: number | null;
  placedCountry: string | null;
  placedNation: string | null;
  /** The region below the country, as the provider said (members.placed_region). */
  placedRegion: string | null;
  /** When this attempt was made; null when there was nothing to try. */
  placedAttemptedAt: Date | null;
  /** Why it did not place them; null when it did, and when nothing was tried. */
  placedFailure: PlacedFailure | null;
};

/** Nothing to place by: off the map, and no attempt to record. */
export const UNPLACED_HOME: HomePlacement = { latitude: null, longitude: null, placedCountry: null, placedNation: null, placedRegion: null, placedAttemptedAt: null, placedFailure: null };

/** Which provider an address is asked of, and therefore what a definite
 *  "nowhere" from it means. */
export type PlacementRoute = "postcode" | "town";

/**
 * Geocode a home address and say where it landed.
 *
 * Never throws: a save must not fail because a provider is having a bad
 * minute. A lookup that gets no answer returns the unplaced shape with the
 * failure recorded, which puts the member off the map and lets the typed
 * country stand in, with a reason the report can print.
 *
 * `rederive` is for the backfill: re-ask a cache row that predates the country
 * columns rather than trusting its blank. `retryMiss` is for the office's
 * Retry: ask again despite a cached "nowhere" (see GeocodeOptions).
 */
export async function placeHomeAddress(
  address: { postcode?: string | null; town?: string | null; country?: string | null },
  opts: GeocodeOptions = {},
): Promise<HomePlacement> {
  return (await placeHomeAddressDetailed(address, opts)).placement;
}

/**
 * The six columns a geocoder answer sets, for an attempt made now. Unplaced,
 * with the reason, when it found nowhere: `unavailable` when nobody answered,
 * otherwise the route's own definite "no" — the postcode service does not
 * know the postcode, or Nominatim knows nowhere by that name.
 */
export function placementOf(answer: GeocodeAnswer, route: PlacementRoute = "town", now: Date = new Date()): HomePlacement {
  if (!answer.point) {
    const failure: PlacedFailure = answer.source === "unavailable" ? "unavailable" : route === "postcode" ? "postcode_unknown" : "town_not_found";
    return { ...UNPLACED_HOME, placedAttemptedAt: now, placedFailure: failure };
  }
  return {
    latitude: answer.point.lat,
    longitude: answer.point.lng,
    placedCountry: answer.country,
    placedNation: answer.country === "United Kingdom" ? answer.nation : null,
    placedRegion: answer.region,
    placedAttemptedAt: now,
    placedFailure: null,
  };
}

/**
 * The query one address becomes, and which provider it goes to. Exported so
 * the unit test can pin the routing without a database: a UK postcode to the
 * postcode service; a Crown Dependency postcode to Nominatim with its own
 * country; a bare town to Nominatim with the typed country.
 */
export function placementQuery(address: { postcode?: string | null; town?: string | null; country?: string | null }): { route: PlacementRoute; query: string } | null {
  if (!isPlaceable(address)) return null;
  const postcode = address.postcode?.trim() || null;
  const town = address.town?.trim() || null;
  const dependency = crownDependencyOf(postcode);
  if (postcode && !dependency) return { route: "postcode", query: postcode };
  if (dependency) return { route: "town", query: `${town ?? postcode}, ${dependency}` };
  return { route: "town", query: [town, address.country].filter((s) => Boolean(s?.trim())).join(", ") };
}

/**
 * `placeHomeAddress`, keeping the provider's answer as well — so a caller that
 * has to tell "the provider said nowhere" from "nobody answered" (the backfill)
 * can. `answer` is null only when there was nothing to look up.
 */
export async function placeHomeAddressDetailed(
  address: { postcode?: string | null; town?: string | null; country?: string | null },
  opts: GeocodeOptions = {},
): Promise<{ answer: GeocodeAnswer | null; placement: HomePlacement }> {
  const q = placementQuery(address);
  if (!q) return { answer: null, placement: UNPLACED_HOME };
  try {
    const answer = q.route === "postcode" ? await geocodePostcodeDetailed(q.query, opts) : await geocodeLocationDetailed(q.query, opts);
    return { answer, placement: placementOf(answer, q.route) };
  } catch {
    // The geocoder itself never throws; this is the belt for the braces. An
    // exception is "nobody answered", and is recorded as that.
    return { answer: null, placement: { ...UNPLACED_HOME, placedAttemptedAt: new Date(), placedFailure: "unavailable" } };
  }
}

/**
 * The country a member is IN, as SQL: the placed country when the address
 * placed, otherwise what they typed. One expression, shared by every query
 * that groups, filters or lists by country — the Members-by-country report,
 * the public directory's Country facet, the People rail — so a number on
 * one screen is the same number on the next.
 */
export const effectiveCountrySql: SQL<string | null> = sql<string | null>`coalesce(nullif(trim(${members.placedCountry}), ''), nullif(trim(${members.country}), ''))`;

/**
 * A member whose address could place them and has not, as SQL — the same
 * rule as `isUnplaced` in lib/placed-country.ts, for the report and the
 * retry-all sweep. Postcode or town present, no latitude.
 */
export const unplacedSql: SQL<boolean> = sql<boolean>`(${members.latitude} is null and (nullif(trim(${members.postcode}), '') is not null or nullif(trim(${members.town}), '') is not null))`;

/**
 * Resolves against the values as they will be AFTER the patch, because the home
 * address is edited from two different forms that each send only their own half:
 * /account/details sends the postcode, /account/profile sends town and country.
 * A patch that clears the postcode while a town remains has to land on the town,
 * not on nothing.
 *
 * Returns the placement fields to merge into the update, or an empty object when
 * nothing that places them has moved — so an unrelated edit never blanks a
 * geocode because a lookup happened to be down.
 */
export async function homeCoordinatePatch(
  memberId: string,
  incoming: { postcode?: string | null; town?: string | null; country?: string | null },
): Promise<Partial<HomePlacement>> {
  const touched = incoming.postcode !== undefined || incoming.town !== undefined || incoming.country !== undefined;
  if (!touched) return {};

  const [current] = await db
    .select({ postcode: members.postcode, town: members.town, country: members.country })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);

  const after = {
    postcode: incoming.postcode !== undefined ? incoming.postcode : (current?.postcode ?? null),
    town: incoming.town !== undefined ? incoming.town : (current?.town ?? null),
    country: incoming.country !== undefined ? incoming.country : (current?.country ?? null),
  };

  const movedPostcode = after.postcode !== (current?.postcode ?? null);
  const movedPlace = after.town !== (current?.town ?? null) || after.country !== (current?.country ?? null);

  // Nothing to place them by: they come off the map rather than keeping stale
  // coordinates for an address they no longer have — and the placed country
  // goes with them, so the typed one stands in again. The attempt columns
  // clear too: there is nothing to have failed.
  if (!isPlaceable(after)) return UNPLACED_HOME;

  if (after.postcode && !crownDependencyOf(after.postcode)) {
    if (!movedPostcode) return {};
    return placeHomeAddress(after);
  }

  // No UK postcode — placed by the town (or a Crown Dependency postcode, which
  // Nominatim answers). Re-geocode when the town or country moved, and also
  // when the POSTCODE moved, since clearing one is what left them on the town
  // in the first place.
  if (!movedPlace && !movedPostcode) return {};
  return placeHomeAddress(after);
}

/**
 * Ask the providers again about ONE member's stored address, as the office's
 * Retry does — through the cache and the rate limit, but past a cached
 * "nowhere", because the question is whether the provider knows it now. All
 * six columns are rewritten from the answer, so a member who places leaves
 * the report and one who does not carries today's date and the reason.
 *
 * `people:write`: it rewrites the record, and a lookup is a request in the
 * Society's name.
 */
export async function retryHomePlacement(actor: Actor, memberId: string): Promise<HomePlacement> {
  assertSection(actor, "people", "write");
  const [row] = await db
    .select({ postcode: members.postcode, town: members.town, country: members.country })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!row) throw new ServiceError("not_found", "No such person.");
  const placement = await placeHomeAddress(row, { retryMiss: true });
  await db.update(members).set({ ...placement, updatedAt: new Date() }).where(eq(members.id, memberId));
  return placement;
}

/**
 * Retry every member whose address could place them and has not — the
 * report's "Retry all". Runs as a pg-boss job (services/jobs.ts), never in a
 * request: Nominatim is asked one a second, so a register's worth of towns is
 * minutes. Each row is written as it is answered, so a run cut short has done
 * the rows it did. No actor: the job runs on its own authority, and the
 * request that queued it was authorised at the API.
 */
export async function retryAllUnplaced(): Promise<{ tried: number; placed: number }> {
  const rows = await db
    .select({ id: members.id, postcode: members.postcode, town: members.town, country: members.country })
    .from(members)
    .where(and(isNull(members.deletedAt), unplacedSql));
  let placed = 0;
  for (const r of rows) {
    const placement = await placeHomeAddress(r, { retryMiss: true });
    await db.update(members).set({ ...placement, updatedAt: new Date() }).where(eq(members.id, r.id));
    if (placement.latitude != null) placed += 1;
  }
  return { tried: rows.length, placed };
}
