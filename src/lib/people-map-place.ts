/**
 * The People place search (client-safe): what area a typed postcode or place
 * covers, and who in it, nearest first.
 *
 * The place decides the area, never the ticks, as on the public Find a
 * Therapist page: everyone inside the place's boundary, and when fewer than 10
 * mapped people are, also a circle out to the 10th-nearest of EVERYONE on the
 * map, rounded up to a plain step. The area is resolved once, on the server,
 * and carried as a filter (`PlaceFilter`), so the list, the map, a saved view
 * and its audience test the same numbers (`inPlace`, lib/people-filter.ts).
 */
import { inPlace, milesBetween, type PlaceFilter } from "./people-filter";
import { POSTCODE_RE, OUTWARD_RE, normalisePostcode } from "./work-locations";

export { milesBetween };

/** What a geocoder said a place is, before its area is resolved. */
export type PlaceHit = {
  label: string;
  lat: number;
  lng: number;
  /** A boundary's box (a town, a county, London); null for a postcode. */
  box: PlaceFilter["box"];
};

export const PLACE_RADIUS_STEPS = [1, 2, 5, 10, 25, 50] as const;
const NEAREST = 10;

/** Is this text a UK postcode or district, as typed? */
export const isPostcodeQuery = (q: string): boolean => POSTCODE_RE.test(q.trim()) || OUTWARD_RE.test(q.trim());

/**
 * Whether the People search looks the text up as a place: a role that reads
 * addresses, two letters or more, no place set yet, and no saved view open
 * that the text came from. An open view shows its own answer (its rail count
 * and its audience) until the text is edited.
 */
export function placeLookupWanted(o: { readsAddresses: boolean; q: string; placeSet: boolean; viewOpen: boolean }): boolean {
  return o.readsAddresses && o.q.trim().length >= 2 && !o.placeSet && !o.viewOpen;
}

const words = (s: string) => s.toLowerCase().replace(/[,()|]/g, " ").replace(/\s+/g, " ").trim();

/**
 * Whether "Search near X instead" is offered beside people the text found:
 * only when the text is a postcode or district, or the place's whole name, so
 * a surname inside a place's name ("Abbott", Stoke Abbott) offers nothing.
 */
export function offersPlace(q: string, label: string): boolean {
  return isPostcodeQuery(q) || words(q) === words(label);
}

/** "ec1a1bb" → "EC1A 1BB"; a district passes through upper-cased. */
export function postcodeLabel(q: string): string {
  const compact = normalisePostcode(q).replace(/\s+/g, "");
  return POSTCODE_RE.test(compact) ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : compact;
}

/** The circle's radius: the 10th-nearest of `everyone`, rounded up to a step
 *  (50 miles at most). */
export function placeRadiusMiles(place: { lat: number; lng: number }, everyone: readonly { lat: number; lng: number }[]): number {
  const d = everyone.map((p) => milesBetween(place.lat, place.lng, p.lat, p.lng)).sort((a, b) => a - b);
  const tenth = d[Math.min(NEAREST, d.length) - 1] ?? 0;
  return PLACE_RADIUS_STEPS.find((s) => s >= tenth) ?? 50;
}

/**
 * The area a place covers, over `everyone` on the map: its boundary when 10 or
 * more are inside it; otherwise the boundary and a circle out to the
 * 10th-nearest ("Ely" reaches the members around it, not "nobody").
 */
export function placeArea(q: string, hit: PlaceHit, everyone: readonly { lat: number; lng: number }[]): PlaceFilter {
  const boxOnly: PlaceFilter = { q, label: hit.label, lat: hit.lat, lng: hit.lng, box: hit.box, radiusMiles: null };
  if (hit.box && everyone.filter((p) => inPlace(p, boxOnly)).length >= NEAREST) return boxOnly;
  return { ...boxOnly, radiusMiles: placeRadiusMiles(hit, everyone) };
}

/** `people` with their distance from the place (a tenth of a mile), nearest
 *  first. Who is in the area is the filter's business, not this. */
export function nearestFirst<T extends { lat: number; lng: number }>(place: { lat: number; lng: number }, people: readonly T[]): (T & { distanceMiles: number })[] {
  return people
    .map((p) => ({ ...p, distanceMiles: Math.round(milesBetween(place.lat, place.lng, p.lat, p.lng) * 10) / 10 }))
    .sort((a, b) => a.distanceMiles - b.distanceMiles);
}
