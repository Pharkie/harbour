import { and, isNotNull, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import type { PlaceFilter } from "../lib/people-filter.js";
import { isPostcodeQuery, placeArea, postcodeLabel, type PlaceHit } from "../lib/people-map-place.js";
import { assertCan, type Actor } from "./authz.js";
import { geocodePostcode, geocodeQueryPlace } from "./directory.js";

/**
 * Where a postcode or UK place typed into the People search is, and the area
 * it covers, through the same lookups and caches the public Find a Therapist
 * page uses. Null when it is neither. The map's own gate: the list AND contact
 * details (`seesMap`).
 */
export async function findMapPlace(actor: Actor, q: string): Promise<PlaceFilter | null> {
  assertCan(actor, "people.list", "read");
  assertCan(actor, "person.contact", "read");
  const text = q.trim().slice(0, 100);
  if (!text) return null;
  let hit: PlaceHit | null = null;
  if (isPostcodeQuery(text)) {
    const label = postcodeLabel(text);
    const point = await geocodePostcode(label);
    if (point) hit = { label, lat: point.lat, lng: point.lng, box: null };
  } else {
    const found = await geocodeQueryPlace(text);
    // A boundary is searched by its box; a town or village by the circle.
    if (found) hit = { label: found.name ?? text, lat: found.lat, lng: found.lng, box: found.region ? found.box : null };
  }
  if (!hit) return null;
  // Everyone the map shows: the area is the place's, never the rail's ticks.
  const everyone = await db
    .select({ lat: members.latitude, lng: members.longitude })
    .from(members)
    .where(and(isNull(members.deletedAt), isNotNull(members.latitude), isNotNull(members.longitude)));
  return placeArea(text, hit, everyone as { lat: number; lng: number }[]);
}
