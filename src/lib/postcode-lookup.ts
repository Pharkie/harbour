// Postcode type-ahead against postcodes.io — the ONE place that knows the
// endpoints, the response shapes, and how a town is derived from a postcode.
// The admin member record, the venue editor, Account details and the welcome
// details step all go through here, so a change lands in all of them.
//
// postcodes.io is free, open, needs no key and sets CORS, so this runs in the
// browser (the server-side lookup lives in services/geocode.ts, which also
// handles outward-code-only queries).
//
// tests/unit/postcode-lookup.test.ts's fixtures are captured responses, not
// hand-written ones.

import { POSTCODE_RE } from "./work-locations.js";

const POSTCODES_IO = "https://api.postcodes.io";

/** Below this, an autocomplete query matches most of the country — don't ask. */
export const MIN_AUTOCOMPLETE_CHARS = 2;

/** How many suggestions to show. The API's own default is 10. */
export const AUTOCOMPLETE_LIMIT = 8;

/** GET → `{ status: 200, result: ["SW1A 2AA", …] }`, or `result: null` for no match. */
export function autocompleteUrl(partial: string, limit = AUTOCOMPLETE_LIMIT): string {
  const q = partial.trim().replace(/\s+/g, "");
  return `${POSTCODES_IO}/postcodes/${encodeURIComponent(q)}/autocomplete?limit=${limit}`;
}

/** GET → `{ status: 200, result: { postcode, latitude, … } }`, 404 for no match. */
export function lookupUrl(postcode: string): string {
  const pc = postcode.trim().replace(/\s+/g, "");
  return `${POSTCODES_IO}/postcodes/${encodeURIComponent(pc)}`;
}

/** Ask only once there's enough to narrow on. */
export function isAutocompleteCandidate(partial: string): boolean {
  return partial.trim().replace(/\s+/g, "").length >= MIN_AUTOCOMPLETE_CHARS;
}

/**
 * Whether to offer suggestions for what's in the field right now.
 *
 * A COMPLETE postcode gets none: there is nothing left to complete, and a list
 * hanging open over the rest of the form after someone has finished typing is
 * in the way of the Save button underneath it — for a mouse, for the keyboard,
 * and for a test driving the form.
 */
export function shouldSuggest(value: string): boolean {
  return isAutocompleteCandidate(value) && !isCompletePostcode(value);
}

/** A whole postcode, not a fragment — "SW1A 2AA" rather than "SW1A 2". */
export function isCompletePostcode(value: string): boolean {
  return POSTCODE_RE.test(value.trim());
}

/**
 * The fields of a postcodes.io result we read. It returns ~40; these are the
 * ones that carry a place name, in the order we prefer them (see townFromArea).
 */
export type PostcodeArea = {
  postcode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  /** Built-up area — the closest thing to a town. Null in rural areas. */
  bua?: string | null;
  /** Civil parish. Village-level, but "Westminster, unparished area" for cities. */
  parish?: string | null;
  /** Travel-to-work area — the town people commute to. Good rural fallback. */
  ttwa?: string | null;
  /** Local authority. Can be a county ("Northumberland") — the last resort. */
  admin_district?: string | null;
};

export type PostcodeDetail = {
  /** As postcodes.io formats it, e.g. "SW1A 2AA". */
  postcode: string;
  /** Best-effort place name for prefilling a town field. Null if none fits. */
  town: string | null;
  latitude: number | null;
  longitude: number | null;
};

/**
 * postcodes.io has NO post-town field — the Royal Mail post town is PAF data and
 * licensed. So the town is derived, best to worst:
 *
 *   bua ("Cambourne")  →  parish ("Slaley")  →  ttwa ("Edinburgh")  →
 *   admin_district ("Westminster")
 *
 * admin_district is last because it is a local authority, not a town: a rural
 * postcode can return "Northumberland" (a county) or "South Cambridgeshire"
 * (a district). Both would be wrong in a "Town or city" field.
 *
 * This is a SUGGESTION. It prefills an editable field and is never stored
 * without the person having seen it.
 */
export function townFromArea(area: PostcodeArea): string | null {
  const candidates = [area.bua, area.parish, area.ttwa, area.admin_district];
  for (const raw of candidates) {
    const value = raw?.trim();
    if (!value) continue;
    // "Westminster, unparished area" names the absence of a parish, not a place.
    if (/unparished/i.test(value)) continue;
    // "City of Edinburgh" / "City of Westminster" — the council's name, not the
    // way anyone writes their address.
    return value.replace(/^City of\s+/i, "").trim() || null;
  }
  return null;
}

export function parseAutocomplete(body: unknown): string[] {
  const result = (body as { result?: unknown } | null)?.result;
  if (!Array.isArray(result)) return [];
  return result.filter((r): r is string => typeof r === "string");
}

export function parseLookup(body: unknown): PostcodeDetail | null {
  const result = (body as { result?: PostcodeArea | null } | null)?.result;
  if (!result || typeof result.postcode !== "string") return null;
  return {
    postcode: result.postcode,
    town: townFromArea(result),
    latitude: typeof result.latitude === "number" ? result.latitude : null,
    longitude: typeof result.longitude === "number" ? result.longitude : null,
  };
}

/** How long a lookup may hang before we give up and let the person type on. */
const TIMEOUT_MS = 4000;

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Suggestions for a partial postcode. Returns [] on anything going wrong — a
 * type-ahead that can't reach the network degrades to a plain text field.
 *
 * Rethrows AbortError so a caller superseding its own in-flight request can tell
 * that apart from "no matches".
 */
export async function searchPostcodes(partial: string, opts: { signal?: AbortSignal; limit?: number } = {}): Promise<string[]> {
  if (!isAutocompleteCandidate(partial)) return [];
  try {
    const res = await fetch(autocompleteUrl(partial, opts.limit), { signal: withTimeout(opts.signal) });
    if (!res.ok) return [];
    return parseAutocomplete(await res.json());
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return [];
  }
}

/** Full detail for one postcode: the canonical spacing, the town, the centroid. */
export async function lookupPostcode(postcode: string, opts: { signal?: AbortSignal } = {}): Promise<PostcodeDetail | null> {
  if (!postcode.trim()) return null;
  try {
    const res = await fetch(lookupUrl(postcode), { signal: withTimeout(opts.signal) });
    if (!res.ok) return null; // 404 is the ordinary "no such postcode" answer.
    return parseLookup(await res.json());
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return null;
  }
}
