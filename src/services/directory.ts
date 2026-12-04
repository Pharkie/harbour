import { and, asc, eq, exists, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberWorkLocations, members, membershipTiers, memberships } from "../db/schema/index.js";
import {
  SETTING_OPTIONS,
  ACCREDITATIONS,
  LANGUAGES,
  CLIENT_TYPE_OPTIONS,
  WORK_TYPE_OPTIONS,
  IN_PERSON,
  bodyWordsOf,
  filterKeysOf,
  MEMBERSHIP_BODIES,
  membershipsShown,
  REGISTERS,
  registersShown,
  type MembershipShown,
  type RegisterShown,
} from "../lib/member-options.js";

const REGISTER_KEYS = REGISTERS.map((r) => r.key);
const MEMBERSHIP_KEYS = MEMBERSHIP_BODIES.map((m) => m.key);
import {
  ACCESS_OPTIONS,
  ALSO_TRAINED_IN_OPTIONS,
  AREAS_OF_EXPERIENCE_OPTIONS,
  FEES_FACET_OPTIONS,
  OFFERS_CONCESSIONS,
  accessAcrossLocations,
  accessInEffect,
  offersConcessions,
  SPECIALIST_TRAINING_OPTIONS,
} from "../lib/directory-fields.js";
import { RESERVED_DIRECTORY_SLUGS } from "../lib/directory-place-pages.js";
import {
  AREA_STEPS_MILES,
  PLACE_NEAREST,
  insideShape,
  matchesListing,
  matchesName,
  personNamed,
  placeReach,
  searchWords,
  shownMiles,
  type PlaceShape,
  type SearchText,
} from "../lib/directory-search.js";
import { joinAnd } from "../lib/format.js";
import { isPlaceable, outwardCode } from "../lib/work-locations.js";
import { effectiveCountry } from "../lib/placed-country.js";
import { ORG_ADMIN_HOST, ORG_NAME } from "../lib/org.js";
import { tierIncludesDirectoryListing } from "./directory-eligibility.js";
import { nominatimBaseUrl, underNominatimLimit } from "./geocode.js";
import { liveMembership } from "./membership-check.js";
import { nameOf } from "../lib/member-name.js";

/**
 * 🛑 WHO THE PUBLIC DIRECTORY LISTS: somebody who opted in, is not archived, is
 * currently a member, and is on a tier that carries a listing. Every query in
 * this file uses it, so the rule the public sees has one copy.
 *
 * 🛑 IT IS A FUNCTION, NOT A CONST: `liveMembership(now)` takes an instant, and a
 * module-level const would freeze it at the moment the SSR process booted.
 *
 * The membership half is the shared paid-through predicate from
 * services/membership-check.ts, never written out here: a member who switches
 * auto-renewal off stays listed until the period they paid for ends, and the
 * directory agrees with their own account page. Pending (first payment not yet
 * landed) is not listed.
 *
 * `filing_state <> 'archived'` is asserted rather than relying on archiving
 * having set the opt-in false (services/member-archive.ts); a record archived by
 * an import need not carry that.
 *
 * The tier half is services/directory-eligibility.ts, which also decides whether
 * the account page offers the switch at all (students cannot list until
 * qualified).
 */
export const listedInDirectory = (now: Date = new Date()) =>
  and(
    isNull(members.deletedAt),
    ne(members.filingState, "archived"),
    eq(members.directoryOptIn, true),
    exists(
      db
        .select({ one: sql`1` })
        .from(memberships)
        .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
        .where(and(eq(memberships.memberId, members.id), liveMembership(now), tierIncludesDirectoryListing())),
    ),
  );

// Public directory service: listed members and their public profile fields. No
// authz (it's the public directory); the SSR page calls it in-process.
//
// The listed population is a few hundred rows, so it is loaded once and
// searched, faceted and paginated in memory, which keeps the facet counts exact.

export type DirectoryEntry = {
  id: string;
  /** Readable URL slug, the public profile link (/find-a-therapist/<slug>). May be
   *  empty; such a row renders without a link. */
  slug: string;
  /** The name to show (`nameOf`), title and all. The pair is for sorting and
   *  for the generated bio's first name. */
  name: string;
  first: string;
  last: string;
  /** The registers they are on, UKCP through the Society first (`registersShown`),
   *  and the bodies they belong to. Filters by key; a typed name never is one. */
  registeredWith: RegisterShown[];
  memberOf: MembershipShown[];
  /** The town the listing shows (publishedTown): their own address's town only
   *  when they publish that address, otherwise their first practice's town. */
  town: string;
  /** Country of residence (canonical, e.g. "United Kingdom"), the structured
   *  field behind the Country facet. May be empty. */
  country: string;
  /** "You work with" — three independent facet axes. */
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  /** Public-directory extras shown on the listing. */
  tradingName: string;
  website: string;
  languages: string;
  /** The member's own bio — included so the search box matches profile text. */
  bio: string;
  /** FEES (§78): what decides whether a client writes. A range is allowed:
   *  "£60–£90". */
  feePerSession: string;
  concessionaryRate: string;
  /** CONCESSION_OPTIONS. The rail's "Offers concessions" is DERIVED from these
   *  plus the rate, never stored, so the two can't disagree. */
  concessions: string[];
  /** AREAS_OF_EXPERIENCE_OPTIONS — the member's practice, not their identity,
   *  and accredited by nobody. */
  areasOfExperience: string[];
  /** ALSO_TRAINED_IN_OPTIONS and SPECIALIST_TRAINING_OPTIONS: held beside
   *  existential, which every listed therapist is. */
  alsoTrainedIn: string[];
  specialistTrainings: string[];
  /** ACCESS — the union across their published addresses (see
   *  accessAcrossLocations). The facet answers "could this person see me
   *  somewhere step-free"; the listing then says at which address. */
  access: string[];
  /** The point the member is SHOWN at — their primary published address, or, in a
   *  location search, whichever of their addresses matched. Every point is
   *  snapped to a grid of about 250 m here (`publishedPoint`), and the shape
   *  carries no postcode at all: a page cannot publish what it was never handed. */
  lat: number | null;
  lng: number | null;
  /** Every address the member publishes: their own (only when they publish it) and
   *  each practice address. A therapist living in Brighton and practising in
   *  Hammersmith must be findable by both.
   *
   *  Optional so the pure faceting function can be exercised with single-point
   *  fixtures; when absent it falls back to lat/lng. */
  places?: DirectoryPlace[];
  /** A headshot exists (render /api/members/<id>/photo instead of the monogram). */
  hasPhoto: boolean;
  /** Last change to the member record — what the "Recently updated" order reads.
   *  It moves on any edit, not just a listing edit: there is no separate
   *  listing-edited timestamp, so this is the closest honest proxy for "this
   *  listing is being looked after". */
  updatedAt: Date;
  /** Set only when filtering "near" a point — straight-line miles to it. */
  distanceMiles?: number | null;
};

export type DirectoryPlace = {
  lat: number;
  lng: number;
  /** The member's own address (as opposed to a practice address). */
  isHome: boolean;
  /** Practice name, e.g. "Clapham practice". Null for their own address. */
  label: string | null;
};

/** The grid every published point is placed in: 0.0025° of latitude is about
 *  280 m and 0.004° of longitude about 280 m in Britain. Much wider and a
 *  London pin can land across the river. */
const PIN_STEP = { lat: 0.0025, lng: 0.004 } as const;
const cellCentre = (v: number, step: number): number => Math.round(v / step) * step;

/** A number in [0, 1) from a string: FNV-1a, so the same key always gives the
 *  same number, on every page load and every server. */
function unitHash(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x1_0000_0000;
}

/** Where in its square a pin sits, as a share of the square from its middle:
 *  just short of each edge, so rounding never tips a pin into the next one. */
const spread = (key: string): number => (unitHash(key) - 0.5) * 0.98;

/**
 * 🛑 WHERE ANY ADDRESS GOES ON THE MAP: a square of about 250 m, not a door.
 *
 * Home and practice alike. The stored point is the full postcode's centroid,
 * which names about fifteen addresses, and the card beside it says only the
 * outward code. The map's data is in the page, so the point itself is
 * coarsened, before any search measures a distance or tests a boundary
 * against it: an exact point behind a rounded "1.2 miles" could be found
 * again from three searches.
 *
 * The point is found in two steps (spec 5.1, ruled 4 Nov 2026). The address
 * picks its square on the grid; `key` (the address's own record) picks a spot
 * inside that square. Two therapists at one postcode share a square and get
 * two spots, so they are two pins. The spot depends on the record alone, never
 * on where in the square the address is, so it says nothing the square does
 * not, and it is the same on every visit: a fresh spot each time could be
 * averaged back to the square's middle, a stable one cannot be averaged at all.
 */
export function publishedPoint(lat: number, lng: number, key: string): { lat: number; lng: number } {
  return {
    lat: Number((cellCentre(lat, PIN_STEP.lat) + spread(`${key}|lat`) * PIN_STEP.lat).toFixed(5)),
    lng: Number((cellCentre(lng, PIN_STEP.lng) + spread(`${key}|lng`) * PIN_STEP.lng).toFixed(5)),
  };
}

/**
 * 🛑 THE TOWN A LISTING SHOWS. A member who does not publish their own address
 * has not published the town it is in either: every surface (list row, map
 * data, search text, profile, meta description, generated bio) reads this, so
 * none of them can show where they live. They show their first practice's town
 * instead, the town their practice line already shows, else nothing.
 */
export function publishedTown(useHome: boolean, homeTown: string | null, practiceTowns: (string | null)[]): string {
  if (useHome) return homeTown ?? "";
  return practiceTowns.map((t) => t?.trim() ?? "").find(Boolean) ?? "";
}

/**
 * 🛑 THE COUNTRY A LISTING SHOWS, by the same rule as the town: their own
 * address's country only when they publish that address. Otherwise their first
 * practice's: a practice holds no country of its own, so one placed by a
 * (British) postcode is the United Kingdom and one placed by a town alone gives
 * none.
 */
export function publishedCountry(useHome: boolean, homeCountry: string | null, practicePostcodes: (string | null)[]): string {
  if (useHome) return homeCountry ?? "";
  if (practicePostcodes.length === 0) return "";
  return outwardCode(practicePostcodes[0]) ? "United Kingdom" : "";
}

const homePlace = (r: { id: string; useHome: boolean; lat: number | null; lng: number | null }): DirectoryPlace[] =>
  r.useHome && r.lat != null && r.lng != null ? [{ ...publishedPoint(r.lat, r.lng, r.id), isHome: true, label: null }] : [];

/** Access features for ONE published address (ACCESS_OPTIONS). The member's own
 *  address has answers of its own (members.home_access_features) and counts like
 *  any other: many therapists see people at home. What is published is a
 *  district, not a door; how easy that door is to get through is a separate fact,
 *  and the one a disabled client searches on. */
export type LocationAccess = { access: string[] };

/**
 * A practice address as the PUBLIC profile shows it: district, not doorstep.
 *
 * The full postcode is deliberately absent — not filtered in the template but
 * never selected into the shape at all, so a future template can't publish what
 * it was never handed. See outwardCode in lib/work-locations.ts.
 */
export type PublishedPractice = {
  /** e.g. "Clapham practice". Null when the member didn't name it. */
  label: string | null;
  town: string | null;
  /** e.g. "SW4". Null if the stored postcode doesn't parse. */
  outward: string | null;
  /** What this address offers — ACCESS_OPTIONS, in canonical order. Empty when
   *  the member has said nothing, which the profile renders as nothing. */
  access: string[];
};

export type DirectoryProfile = DirectoryEntry & {
  /** Anything a client should know about fees, in the member's own words. On the
   *  profile only — a card has no room for a sentence. */
  feesNote: string;
  /** The member's UKCP registration number, where they gave one. On the profile
   *  only, and never a facet: `registeredWith` is what the rail filters on, and
   *  this is the number somebody checks against UKCP's own public register. */
  ukcpNumber: string;
  /** Every published practice location, the member's own address first when they
   *  publish it — it is the DEFAULT practice location, not a separate kind of
   *  thing, which is why nothing here marks it as home. Two gates stand in front
   *  of it: the member opted into the directory, and chose to publish that
   *  address; and it is only ever a district. */
  practices: PublishedPractice[];
};

/**
 * Base URL slug from a member's name, e.g. ("Jane", "Smith") → "jane-smith".
 * Lower-cased, non-alphanumerics → hyphens, trimmed. Falls back to "member" so a
 * nameless record still yields a usable, de-dupable base.
 */
export function memberSlugBase(first: string, last: string): string {
  return (
    `${first} ${last}`
      .toLowerCase()
      .trim()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "") // fold accents
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "member"
  );
}

/**
 * A directory slug unique across `members`, appending -2, -3… on collision.
 * `taken(slug)` reports whether a slug is already in use. Shared by the backfill
 * script and the live join path so both de-duplicate identically.
 */
export async function uniqueMemberSlug(base: string, taken: (s: string) => Promise<boolean>): Promise<string> {
  let slug = base;
  for (let n = 2; await taken(slug); n++) slug = `${base}-${n}`;
  return slug;
}

/** Whether a member slug is already taken (excluding an optional self id, for re-runs). */
export async function memberSlugTaken(slug: string, exceptId?: string): Promise<boolean> {
  // `/find-a-therapist/in/…` and `/online` are the place pages' addresses.
  if ((RESERVED_DIRECTORY_SLUGS as readonly string[]).includes(slug)) return true;
  const rows = await db.select({ id: members.id }).from(members).where(eq(members.slug, slug)).limit(1);
  const hit = rows[0];
  return hit != null && hit.id !== exceptId;
}

/** A unique directory slug for a (first, last) — assign at member creation so
 *  every member is directory-/sitemap-addressable without a later backfill. */
export async function mintMemberSlug(first: string, last: string): Promise<string> {
  return uniqueMemberSlug(memberSlugBase(first, last), (s) => memberSlugTaken(s));
}

export type Facet = { value: string; count: number; selected: boolean };
export type DirectoryFacets = {
  country: Facet[];
  setting: Facet[];
  clientTypes: Facet[];
  workTypes: Facet[];
  registeredWith: Facet[];
  memberOf: Facet[];
  languages: Facet[];
  /** §78's three. Filters or decoration — there is no third option, which is why
   *  they are all here or none of them is. */
  areasOfExperience: Facet[];
  alsoTrainedIn: Facet[];
  specialistTrainings: Facet[];
  fees: Facet[];
  access: Facet[];
};

export type DirectorySort = "name" | "location" | "distance" | "updated";

/**
 * The address geocoders live in services/geocode.ts (cached, rate-limited) and
 * are re-exported here for the callers that import them from this file. New code
 * imports from `./geocode.js` directly, and uses `geocodeLocationDetailed` to
 * learn whether the network was touched.
 */
export { geocodeLocation, geocodePostcode } from "./geocode.js";

// The staff People map's place box geocodes a free-text place ("Birmingham",
// "Cornwall"). Hits and misses are both cached in memory, so a word reaches
// Nominatim once. Find a therapist's own place search is
// services/directory-places.ts.
/** A lat/lng bounding box — Nominatim's [south, north, west, east] for a place. */
export type GeoBox = { south: number; north: number; west: number; east: number };
/** A geocoded search-box hit: the place's point, its bounding box, whether it's
 *  an administrative `boundary` (as opposed to a settlement `place` node), and
 *  the place's own name ("Isle of Wight" for a query typed "isle of wight"). */
export type PlaceHit = { lat: number; lng: number; box: GeoBox | null; region: boolean; name?: string };

const placeCache = new Map<string, PlaceHit | null>();

/**
 * Geocode a place name typed into the directory search box (cached). Only accepts
 * actual places — a populated area (`class=place`) or an administrative/region
 * boundary (`class=boundary`), so a keyword ("psychedelic" → a community centre)
 * or a name never masquerades as a location.
 *
 * GB by default: the register is UK-centric. `world` asks again without the
 * country limit, which the page does only after the GB lookup and a text search
 * have both found nothing ("Lisbon"). Its cache and fixture keys carry a
 * `world:` prefix. Degrades to null if Nominatim is unreachable.
 */
export async function geocodeQueryPlace(q: string, opts: { world?: boolean } = {}): Promise<PlaceHit | null> {
  const plain = q.trim().toLowerCase();
  if (!plain) return null;
  const key = opts.world ? `world:${plain}` : plain;
  const cached = placeCache.get(key);
  if (cached !== undefined) return cached;
  const hit = await fetchPlace(q, opts.world === true);
  if (placeCache.size > 5000) placeCache.clear(); // soft cap — this isn't a persistent store
  placeCache.set(key, hit);
  return hit;
}

/**
 * Pure: pick the first usable place/boundary from Nominatim's results and read its
 * point, bounding box and region-ness. Extracted so the region-vs-point routing is
 * unit-testable without the network. A `boundary` (county/region/country) is a
 * region — searched by box containment so e.g. "Scotland" matches everyone inside
 * it, not just those near its centroid; a `place` (town/city) keeps point-radius.
 */
export function parsePlaceResult(data: unknown, opts: { world?: boolean } = {}): PlaceHit | null {
  if (!Array.isArray(data)) return null;
  const place = data.find(
    (r): r is { lat?: string; lon?: string; class?: string; boundingbox?: unknown } =>
      !!r && typeof r === "object" && ((r as { class?: string }).class === "place" || (r as { class?: string }).class === "boundary") && (!opts.world || worldWorthy(r)),
  );
  if (!place) return null;
  const name = typeof (place as { name?: unknown }).name === "string" ? ((place as { name: string }).name.trim() || undefined) : undefined;
  const lat = Number(place.lat);
  const lng = Number(place.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let box: GeoBox | null = null;
  const bb = place.boundingbox;
  if (Array.isArray(bb) && bb.length === 4) {
    const [south, north, west, east] = bb.map(Number);
    if ([south, north, west, east].every((n) => Number.isFinite(n))) box = { south: south!, north: north!, west: west!, east: east! };
  }
  return { lat, lng, box, region: place.class === "boundary", ...(name ? { name } : {}) };
}

/** Worldwide, only a place somebody would mean by the word: never a single
 *  dwelling or farm, and never an obscure one ("grief" is "Good Grief", a
 *  house in Idaho). Nominatim's `importance` runs 0 to 1; capitals and cities
 *  sit well above the floor, a hamlet abroad below it. */
const WORLD_MIN_IMPORTANCE = 0.3;
const MINOR_PLACE_TYPES = new Set(["isolated_dwelling", "farm", "croft", "plot", "locality", "house"]);
function worldWorthy(r: object): boolean {
  const { type, importance } = r as { type?: unknown; importance?: unknown };
  if (typeof type === "string" && MINOR_PLACE_TYPES.has(type)) return false;
  return typeof importance !== "number" || importance >= WORLD_MIN_IMPORTANCE;
}

async function fetchPlace(q: string, world: boolean): Promise<PlaceHit | null> {
  const url = `${nominatimBaseUrl()}/search?q=${encodeURIComponent(q)}&format=json&limit=5&addressdetails=0${world ? "" : "&countrycodes=gb"}`;
  // 🛑 THE SAME RATE LIMIT AS EVERY OTHER NOMINATIM CALL. This path keeps its own
  // in-memory cache (text typed into a public search box has no business becoming
  // rows in geocode_cache), but the limit is per process: two one-per-second
  // limiters would make two requests a second, which is what the policy caps.
  try {
    const res = await underNominatimLimit(() =>
      fetch(url, {
        headers: { "User-Agent": `Harbour/1.0 (https://${ORG_ADMIN_HOST})` },
        signal: AbortSignal.timeout(8000),
      }),
    );
    if (!res.ok) return null;
    return parsePlaceResult(await res.json(), { world });
  } catch {
    return null;
  }
}

/** Straight-line distance in miles between two lat/lng points (haversine). */
export function milesBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 3958.8; // Earth radius in miles
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export type DirectoryFilters = {
  q?: string;
  country?: string[];
  setting?: string[];
  clientTypes?: string[];
  workTypes?: string[];
  /** Register keys (REGISTERS): a listing holds every one ticked. */
  registeredWith?: string[];
  /** Membership keys (MEMBERSHIP_BODIES), the same way. */
  memberOf?: string[];
  languages?: string[];
  areasOfExperience?: string[];
  /** ALSO_TRAINED_IN_OPTIONS, SPECIALIST_TRAINING_OPTIONS: both-groups. */
  alsoTrainedIn?: string[];
  specialistTrainings?: string[];
  /** FEES_FACET_OPTIONS — "Offers concessions" plus the four ticks. */
  fees?: string[];
  /** ACCESS_OPTIONS. Dependent on Setting's "In person": dropped unless that
   *  is ticked too (`accessInEffect`), and it narrows the in-person members
   *  only. */
  access?: string[];
  sort?: DirectorySort;
  limit?: number;
  offset?: number;
  /** A name search (1.2): only the people every word of it names. */
  name?: string;
  /** A place or postcode search (2.2, 2.3): its centre, and its boundary
   *  shape when it has one. The area is resolved from it alone (facetDirectory). */
  place?: { centre: { lat: number; lng: number }; shape?: PlaceShape | null; boundary?: "settlement" | "region" };
  /** A plain circle around a point: `near`, within `radiusMiles` when given. */
  near?: { lat: number; lng: number };
  /** The map area a visitor searched ("Search this area"): members inside it
   *  match, nearest its middle first, or nearest `areaFrom` (the search's pin)
   *  when there is one. */
  box?: GeoBox;
  areaFrom?: { lat: number; lng: number };
  /** A circle's radius around `near`, or a place search widened to this
   *  many miles (2.6). */
  radiusMiles?: number;
  /** Seed for the default randomised browse order (fair exposure — nobody is
   *  permanently top-of-list by surname). Same seed → same order, so pagination
   *  is stable within a visit; a fresh visit gets a fresh shuffle. */
  shuffleSeed?: string;
};

// Canonical option order keeps facet lists stable across reloads; the page drops
// an option whose count is zero unless it is selected. The Country facet is
// dynamic (every country of residence present), built from the structured
// `country` field, not the UK/International membership type. The canonical
// option lists (ACCREDITATIONS and LANGUAGES among them) live in
// lib/member-options, shared with the admin and the profile form; the two the
// directory's importers pull in are re-exported here.
export { ACCREDITATIONS, LANGUAGES };

/** Normalise a free-text languages string into a clean comma list — tokenisable
 *  for the facet + search no matter how it was typed (slashes, "and", "&",
 *  hyphens). Title-cases simple names; leaves acronyms and sentences alone;
 *  de-dupes; preserves order. Pure — unit-tested. */
export function normalizeLanguages(raw: string): string {
  // Title-case a simple language name, but leave acronyms (BSL) and anything with
  // punctuation or more than three words (a whole sentence someone typed into the
  // field by mistake) exactly as written, rather than mangling it.
  const recase = (t: string): string => {
    if (/[^\p{L}\s'-]/u.test(t) || t.split(/\s+/).length > 3 || t === t.toUpperCase()) return t;
    return t.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (s) => s.toUpperCase());
  };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/\s*(?:[,/;&+]|\band\b|\s[-–—]\s)\s*/i)) {
    const t = recase(part.trim());
    const key = t.toLowerCase();
    if (t && !seen.has(key)) { seen.add(key); out.push(t); }
  }
  return out.join(", ");
}
export const languagesOf = (languages: string) => languages.split(",").map((s) => s.trim()).filter(Boolean);

/** Distinct languages present across a population, most common first then A→Z —
 *  the dynamic option list for the languages facet (so any language, however
 *  rare, becomes a filter). */
const languageOptions = (pop: { langs: string[] }[]): string[] => {
  const counts = new Map<string, number>();
  for (const m of pop) for (const l of m.langs) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts.keys()].sort((a, b) => (counts.get(b)! - counts.get(a)!) || a.localeCompare(b));
};

type Row = DirectoryEntry & { langs: string[]; matchesBox?: boolean; insidePlace?: boolean };

/**
 * Every point a member can be found at. Falls back to the single lat/lng when
 * `places` is absent (a one-point caller or test).
 */
const placesOf = (m: DirectoryEntry): DirectoryPlace[] =>
  m.places && m.places.length > 0 ? m.places : m.lat != null && m.lng != null ? [{ lat: m.lat, lng: m.lng, isHome: true, label: null }] : [];

/** Distinct countries of residence present, most common first then A→Z — the
 *  dynamic option list for the Country facet (so any country with a member, however
 *  rare, becomes a filter). Mirrors languageOptions; blanks are skipped. */
const countryOptions = (pop: { country: string }[]): string[] => {
  const counts = new Map<string, number>();
  for (const m of pop) if (m.country) counts.set(m.country, (counts.get(m.country) ?? 0) + 1);
  return [...counts.keys()].sort((a, b) => (counts.get(b)! - counts.get(a)!) || a.localeCompare(b));
};

/** The text a free-text search reads (1.3): the name, trading name, the
 *  registers and bodies (full, short and typed names), languages and bio,
 *  matched where a word begins, and the
 *  member's areas of experience, matched inside a word too.
 *  🛑 No town, country, postcode or any other address. */
export const textOf = (m: {
  name: string;
  registeredWith: readonly RegisterShown[];
  memberOf: readonly MembershipShown[];
  tradingName: string;
  languages: string;
  bio: string;
  areasOfExperience: string[];
  alsoTrainedIn: string[];
  specialistTrainings: string[];
}): SearchText => ({
  // The two training lists are words, matched where a word begins like the
  // rest ("EMDR", "person-centred"), never inside one: "act" must not find
  // "Transactional analysis".
  words: [m.name, bodyWordsOf(m.registeredWith), bodyWordsOf(m.memberOf), m.tradingName, m.languages, ...m.alsoTrainedIn, ...m.specialistTrainings, m.bio].filter(Boolean).join(" "),
  topics: m.areasOfExperience,
});

/** Does any listed member's text match this query? */
export async function hasTextMatch(q: string): Promise<boolean> {
  const { total } = await listDirectory({ q, limit: 0 });
  return total > 0;
}

export async function hasNameMatch(q: string): Promise<boolean> {
  if (!q.trim()) return false;
  const rows = await db
    .select({ name: members.fullName, first: members.firstName, last: members.lastName })
    .from(members)
    .where(listedInDirectory());
  return rows.some((m) => matchesName(m, q));
}

/**
 * How many therapists are listed in Find a therapist, right now. A count, not a
 * constant: the figure beside the homepage search is the number a visitor can
 * actually search, not the whole register.
 */
export async function listedTherapistCount(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(members)
    .where(listedInDirectory());
  return Number(row?.n ?? 0);
}

/** The radius in the result is the one actually applied to a `near` search,
 *  null when not a location search; `register` is the whole register's reach
 *  per facet group. */
export async function listDirectory(filters: DirectoryFilters = {}): Promise<ReturnType<typeof facetDirectory>> {
  return facetDirectory(await loadDirectoryPopulation(), filters);
}

/** Everyone listed, with their published places: what `facetDirectory` searches.
 *  Loaded once per page, so the reading of a search and its answer share it. */
export async function loadDirectoryPopulation(): Promise<DirectoryEntry[]> {
  const raw = await db
    .select({
      id: members.id,
      slug: members.slug,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      registeredWith: members.registeredWith,
      memberOf: members.memberOf,
      ukcpNumber: members.ukcpNumber,
      ukcpRegistered: members.ukcpRegistered,
      town: members.town,
      country: members.country,
      placedCountry: members.placedCountry,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      bio: members.bio,
      feePerSession: members.feePerSession,
      concessionaryRate: members.concessionaryRate,
      concessions: members.concessions,
      areasOfExperience: members.areasOfExperience,
      alsoTrainedIn: members.alsoTrainedIn,
      specialistTrainings: members.specialistTrainings,
      postcode: members.postcode,
      lat: members.latitude,
      lng: members.longitude,
      useHome: members.directoryUseHomeAddress,
      homeAccessFeatures: members.homeAccessFeatures,
      avatarPath: members.avatarPath,
      updatedAt: members.updatedAt,
    })
    .from(members)
    .where(listedInDirectory())
    .orderBy(asc(members.lastName), asc(members.firstName));

  // Practice addresses for the listed members, in one query rather than one per
  // member. Only geocoded ones can place anybody, so ungeocoded rows are dropped
  // here instead of being carried around as nulls.
  const placeRows = await db
    .select({
      id: memberWorkLocations.id,
      memberId: memberWorkLocations.memberId,
      label: memberWorkLocations.label,
      town: memberWorkLocations.town,
      postcode: memberWorkLocations.postcode,
      lat: memberWorkLocations.latitude,
      lng: memberWorkLocations.longitude,
      accessFeatures: memberWorkLocations.accessFeatures,
    })
    .from(memberWorkLocations)
    .innerJoin(members, eq(members.id, memberWorkLocations.memberId))
    .where(listedInDirectory())
    .orderBy(asc(memberWorkLocations.sortOrder), asc(memberWorkLocations.createdAt));

  const practicesByMember = new Map<string, DirectoryPlace[]>();
  // Access is keyed on the MEMBER, not on the place, and it is collected from
  // every practice address — including one the geocoder could not place. A
  // step-free entrance is still a step-free entrance when the map does not know
  // where it is, and dropping it with the pin would hide the listing from the
  // facet that exists to find it.
  const accessByMember = new Map<string, LocationAccess[]>();
  // Practice towns and postcodes in practice order, geocoded or not, for
  // publishedTown and publishedCountry.
  const practiceTownsByMember = new Map<string, (string | null)[]>();
  const practicePostcodesByMember = new Map<string, (string | null)[]>();
  for (const w of placeRows) {
    practiceTownsByMember.set(w.memberId, [...(practiceTownsByMember.get(w.memberId) ?? []), w.town]);
    practicePostcodesByMember.set(w.memberId, [...(practicePostcodesByMember.get(w.memberId) ?? []), w.postcode]);
    accessByMember.set(w.memberId, [...(accessByMember.get(w.memberId) ?? []), { access: w.accessFeatures ?? [] }]);
    if (w.lat == null || w.lng == null) continue;
    const list = practicesByMember.get(w.memberId) ?? [];
    list.push({ ...publishedPoint(w.lat, w.lng, w.id), isHome: false, label: w.label });
    practicesByMember.set(w.memberId, list);
  }

  const pop: DirectoryEntry[] = raw.map((r) => {
    // Their own address counts only if they publish it (the column defaults true).
    const places: DirectoryPlace[] = [...homePlace(r), ...(practicesByMember.get(r.id) ?? [])];
    const primary = places[0] ?? null;
    return ({
    id: r.id,
    slug: r.slug ?? "",
    name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
    first: r.first,
    last: r.last,
    registeredWith: registersShown(r.registeredWith, r),
    memberOf: membershipsShown(r.memberOf),
    town: publishedTown(r.useHome, r.town, practiceTownsByMember.get(r.id) ?? []),
    // Where the address PLACED them, else the (canonical) typed country — the
    // same answer the People rail and the map give (lib/placed-country.ts) —
    // and only when they publish that address (publishedCountry).
    country: publishedCountry(r.useHome, effectiveCountry(r), practicePostcodesByMember.get(r.id) ?? []),
    settings: r.settings ?? [],
    clientTypes: r.clientTypes ?? [],
    workTypes: r.workTypes ?? [],
    tradingName: r.tradingName ?? "",
    website: r.website ?? "",
    languages: r.languages ?? "",
    bio: r.bio ?? "",
    feePerSession: r.feePerSession ?? "",
    concessionaryRate: r.concessionaryRate ?? "",
    concessions: r.concessions ?? [],
    areasOfExperience: r.areasOfExperience ?? [],
    alsoTrainedIn: r.alsoTrainedIn ?? [],
    specialistTrainings: r.specialistTrainings ?? [],
    // Their own address contributes its access exactly as a practice address
    // does, and on the same condition the rest of the page publishes it at all:
    // they chose to, and there is something to place them by. Gated on
    // PLACEABLE rather than on coordinates, matching the practice rule above —
    // a step-free entrance the geocoder hasn't got to yet is still step-free.
    access: accessAcrossLocations([
      ...(r.useHome && isPlaceable({ postcode: r.postcode, town: r.town }) ? [{ access: r.homeAccessFeatures ?? [] }] : []),
      ...(accessByMember.get(r.id) ?? []),
    ]),
    lat: primary?.lat ?? null,
    lng: primary?.lng ?? null,
    places,
    hasPhoto: r.avatarPath != null,
    updatedAt: r.updatedAt,
  });
  });

  return pop;
}

/** The bio a profile shows: the member's own where they wrote one, else a neutral
 *  sentence built from their listing. Takes a DirectoryEntry, not a
 *  DirectoryProfile — it describes the person, and knows nothing of addresses. */
export function describeProfile(p: DirectoryEntry): string {
  if (p.bio && p.bio.trim()) return p.bio.trim();
  const name = p.name;
  const sentences: string[] = [
    `${name} is a member of the ${ORG_NAME}${p.town ? `, practising in ${p.town}` : ""}.`,
  ];
  const clientTypes = p.clientTypes.filter((s) => CLIENT_TYPE_OPTIONS.includes(s)).map((s) => s.toLowerCase());
  if (clientTypes.length) sentences.push(`${p.first} works with ${joinAnd(clientTypes)}.`);
  if (p.settings.includes("Online")) sentences.push("Online sessions are available.");
  const extraWork = p.workTypes.filter((w) => w !== "Psychotherapy & counselling").map((w) => w.toLowerCase());
  if (extraWork.length) sentences.push(`${p.first} also offers ${joinAnd(extraWork)}.`);
  return sentences.join(" ");
}


/**
 * A single public profile, by URL slug, only if the member is listed
 * (listedInDirectory). Returns null otherwise so the page can 404. Public, no
 * authz. The member UUID is kept on the profile for internal use (photo,
 * enquiry); the public URL is the slug.
 */
export async function getDirectoryProfile(slug: string): Promise<DirectoryProfile | null> {
  if (!slug) return null;
  const [r] = await db
    .select({
      id: members.id,
      slug: members.slug,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      registeredWith: members.registeredWith,
      memberOf: members.memberOf,
      ukcpRegistered: members.ukcpRegistered,
      ukcpNumber: members.ukcpNumber,
      town: members.town,
      country: members.country,
      placedCountry: members.placedCountry,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      postcode: members.postcode,
      lat: members.latitude,
      lng: members.longitude,
      useHome: members.directoryUseHomeAddress,
      homeAccessFeatures: members.homeAccessFeatures,
      bio: members.bio,
      feePerSession: members.feePerSession,
      concessionaryRate: members.concessionaryRate,
      concessions: members.concessions,
      feesNote: members.feesNote,
      areasOfExperience: members.areasOfExperience,
      alsoTrainedIn: members.alsoTrainedIn,
      specialistTrainings: members.specialistTrainings,
      avatarPath: members.avatarPath,
      updatedAt: members.updatedAt,
    })
    .from(members)
    .where(and(eq(members.slug, slug), listedInDirectory()))
    .limit(1);
  if (!r) return null;
  const practices = await db
    .select({
      id: memberWorkLocations.id,
      label: memberWorkLocations.label,
      town: memberWorkLocations.town,
      postcode: memberWorkLocations.postcode,
      lat: memberWorkLocations.latitude,
      lng: memberWorkLocations.longitude,
      accessFeatures: memberWorkLocations.accessFeatures,
    })
    .from(memberWorkLocations)
    .where(eq(memberWorkLocations.memberId, r.id))
    .orderBy(asc(memberWorkLocations.sortOrder), asc(memberWorkLocations.createdAt));
  const places: DirectoryPlace[] = [
    ...homePlace(r),
    ...practices.flatMap((w) => (w.lat != null && w.lng != null ? [{ ...publishedPoint(w.lat, w.lng, w.id), isHome: false, label: w.label }] : [])),
  ];
  return {
    id: r.id,
    slug: r.slug ?? "",
    name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
    first: r.first,
    last: r.last,
    registeredWith: registersShown(r.registeredWith, r),
    memberOf: membershipsShown(r.memberOf),
    town: publishedTown(r.useHome, r.town, practices.map((w) => w.town)),
    country: publishedCountry(r.useHome, effectiveCountry(r), practices.map((w) => w.postcode)),
    settings: r.settings ?? [],
    clientTypes: r.clientTypes ?? [],
    workTypes: r.workTypes ?? [],
    tradingName: r.tradingName ?? "",
    website: r.website ?? "",
    languages: r.languages ?? "",
    lat: places[0]?.lat ?? null,
    lng: places[0]?.lng ?? null,
    places,
    // District only: the full postcode never enters the returned shape. Every
    // practice address is listed, geocoded or not: one the map couldn't place is
    // still somewhere the member sees people.
    //
    // The member's own address leads the list when they publish it. It is the
    // default practice location, and nothing marks it as home. `town` stands in
    // for the postcode because it is what an international member has ("Paris,
    // France"). It carries its own access answers, from
    // members.home_access_features: a therapist who sees clients at home has no
    // other address to describe the door on.
    practices: [
      // isPlaceable, not a local postcode-or-town truthiness check: the shared
      // address rule trims, and it is the one every other address goes through.
      ...(r.useHome && isPlaceable({ postcode: r.postcode, town: r.town })
        ? [
            {
              label: null,
              town: r.town ?? null,
              outward: outwardCode(r.postcode),
              // Canonical ORDER, as below — two listings must not disagree
              // about how the same set of features reads.
              access: ACCESS_OPTIONS.filter((o) => (r.homeAccessFeatures ?? []).includes(o)),
            },
          ]
        : []),
      ...practices.map((w) => ({
        label: w.label,
        town: w.town,
        outward: outwardCode(w.postcode),
        // Canonical ORDER, not storage order, so two listings never disagree
        // about how the same set of features reads.
        access: ACCESS_OPTIONS.filter((o) => (w.accessFeatures ?? []).includes(o)),
      })),
    ],
    bio: r.bio ?? "",
    feePerSession: r.feePerSession ?? "",
    concessionaryRate: r.concessionaryRate ?? "",
    concessions: r.concessions ?? [],
    feesNote: r.feesNote ?? "",
    ukcpNumber: r.ukcpNumber ?? "",
    areasOfExperience: r.areasOfExperience ?? [],
    alsoTrainedIn: r.alsoTrainedIn ?? [],
    specialistTrainings: r.specialistTrainings ?? [],
    // Same union as the listing query, over the same set of published
    // addresses — their own included, on the same two conditions.
    access: accessAcrossLocations([
      ...(r.useHome && isPlaceable({ postcode: r.postcode, town: r.town }) ? [{ access: r.homeAccessFeatures ?? [] }] : []),
      ...practices.map((w) => ({ access: w.accessFeatures ?? [] })),
    ]),
    hasPhoto: r.avatarPath != null,
    updatedAt: r.updatedAt,
  };
}

// Server-only: the enquiry recipient for a listed member — their email, kept off
// the public profile. Resolved by the public URL slug. Null unless the member is
// opted into the directory (so you can't enquire to someone who isn't listed).
export async function getEnquiryRecipient(
  slug: string,
): Promise<{ id: string; email: string; first: string; last: string } | null> {
  if (!slug) return null;
  const [r] = await db
    // `id` so the enquiry log can name the member an attempt was aimed at —
    // including attempts refused before any email is composed.
    .select({ id: members.id, email: members.email, first: members.firstName, last: members.lastName })
    .from(members)
    .where(and(eq(members.slug, slug), listedInDirectory()))
    .limit(1);
  return r ?? null;
}

/** The listed member behind a public slug — id only.
 *
 *  Its own query rather than `getEnquiryRecipient`, which also reads the email
 *  address: a beacon that counts a click has no business loading one. Null
 *  unless the member is actually listed, so a click cannot be recorded against
 *  someone who has opted out. */
export async function listedMemberIdBySlug(slug: string): Promise<string | null> {
  if (!slug) return null;
  const [r] = await db.select({ id: members.id }).from(members).where(and(eq(members.slug, slug), listedInDirectory())).limit(1);
  return r?.id ?? null;
}

/** Whether this member is listed in the directory now, by listedInDirectory. */
export async function isListedInDirectory(memberId: string): Promise<boolean> {
  const [r] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), listedInDirectory())).limit(1);
  return r != null;
}

/** What a place or postcode search (`place`) found, for the page's count line. */
export type PlaceOutcome = {
  /** How many results are inside the place's boundary (0 without one). */
  inside: number;
  /** The area before any tick: how many, and how many inside. */
  areaTotal: number;
  areaInside: number;
  /** The reach (2.3), in miles; null when the place's own boundary holds the
   *  area alone, or nobody is within the cap. */
  reachMiles: number | null;
  /** Miles to the nearest listed therapist, whatever is ticked. */
  nearestMiles: number | null;
  /** The cap left fewer than 10. */
  capped: boolean;
  /** Nobody inside and nobody within the cap: the nearest 3. */
  beyondCap: boolean;
  /** The next step out (2.6) that finds more with the ticks on; null when none does. */
  widenMiles: number | null;
};

/** The largest count any one option of each group reaches over the WHOLE
 *  register. The page shows or hides a group on this, so the rail keeps its
 *  shape whatever the current search. */
export type RegisterReach = Record<keyof DirectoryFacets, number>;

// Pure search/facet/sort/paginate over an already-fetched opted-in population.
// Split out from the DB fetch so the faceting contract can be unit-tested.
export function facetDirectory(
  population: DirectoryEntry[],
  filters: DirectoryFilters = {},
): {
  entries: DirectoryEntry[];
  total: number;
  facets: DirectoryFacets;
  radiusMiles: number | null;
  place: PlaceOutcome | null;
  register: RegisterReach;
} {
  const limit = filters.limit ?? 24;
  const offset = filters.offset ?? 0;
  const q = (filters.q ?? "").trim();
  const nameWords = searchWords(filters.name ?? "");
  const country = filters.country ?? [];
  const setting = filters.setting ?? [];
  const clientTypes = filters.clientTypes ?? [];
  const workTypes = filters.workTypes ?? [];
  const registeredWith = filters.registeredWith ?? [];
  const memberOf = filters.memberOf ?? [];
  const languages = filters.languages ?? [];
  const areasOfExperience = filters.areasOfExperience ?? [];
  const alsoTrainedIn = filters.alsoTrainedIn ?? [];
  const specialistTrainings = filters.specialistTrainings ?? [];
  const fees = filters.fees ?? [];
  // Access is the in-person half of Setting, so its ticks count only beside an
  // In person tick. See accessInEffect.
  const access = accessInEffect(setting, filters.access ?? []);
  const place = filters.place ?? null;
  const near = place?.centre ?? filters.near ?? filters.areaFrom;
  const radius = filters.radiusMiles;
  const box = filters.box;
  const shape = place?.shape ?? null;
  const region = place?.boundary === "region";

  // A member is as near as their NEAREST published address, and is shown at the
  // address that matched: inside the place's boundary when one is, else the
  // nearest. Under "near Hammersmith", a therapist who lives in Brighton and
  // practises in Hammersmith belongs on the map in Hammersmith.
  const pop: Row[] = population.map((m) => {
    const places = placesOf(m);
    let shown: DirectoryPlace | null = null;
    let distance: number | null = null;
    if (near) {
      for (const p of places) {
        const d = milesBetween(near.lat, near.lng, p.lat, p.lng);
        if (distance == null || d < distance) {
          distance = d;
          shown = p;
        }
      }
    }
    const insideAt = shape ? (places.find((p) => insideShape(p, shape)) ?? null) : null;
    const boxHit = box ? (places.find((p) => p.lat >= box.south && p.lat <= box.north && p.lng >= box.west && p.lng <= box.east) ?? null) : null;
    shown = insideAt ?? boxHit ?? shown;
    return {
      ...m,
      langs: languagesOf(m.languages),
      distanceMiles: distance,
      matchesBox: boxHit != null,
      insidePlace: insideAt != null,
      ...(shown ? { lat: shown.lat, lng: shown.lng } : {}),
    };
  });

  // ── The area (2.2, 2.3) ────────────────────────────────────────────────────
  //
  // 🛑 THE PLACE DECIDES THE AREA; THE TICKS AND THE TEXT ONLY NARROW INSIDE IT
  //. Resolved over EVERYONE listed, before any tick, so a
  // facet's count is the number ticking it gives and the area cannot move
  // under the counts: a boundary place with 10 or more inside is everyone
  // inside; otherwise everyone inside and everyone out to the 10th-nearest,
  // rounded up to the mile, capped at 150 miles; with nobody inside or within
  // the cap, the nearest 3. A widened distance (`radiusMiles`) replaces the
  // reach and keeps the inside.
  const located = place ? pop.filter((m) => m.distanceMiles != null) : [];
  const insideAll = located.filter((m) => m.insidePlace);
  const byDistance = [...located].sort((a, b) => a.distanceMiles! - b.distanceMiles!);
  const allDistances = byDistance.map((m) => m.distanceMiles!);
  let areaIds: Set<string> | null = null;
  let reachMiles: number | null = null;
  let capped = false;
  let beyondCap = false;
  if (place) {
    const reach = placeReach(allDistances);
    if (insideAll.length >= PLACE_NEAREST && radius == null) {
      areaIds = new Set(insideAll.map((m) => m.id));
    } else if (radius != null) {
      reachMiles = radius;
      areaIds = new Set([...insideAll, ...byDistance.filter((m) => m.distanceMiles! <= radius)].map((m) => m.id));
    } else if (reach.beyondCap) {
      if (insideAll.length > 0) {
        capped = true;
        areaIds = new Set(insideAll.map((m) => m.id));
      } else {
        beyondCap = true;
        areaIds = new Set(byDistance.slice(0, reach.count).map((m) => m.id));
      }
    } else {
      reachMiles = reach.miles;
      capped = reach.capped;
      areaIds = new Set([...insideAll, ...byDistance.filter((m) => m.distanceMiles! <= reach.miles!)].map((m) => m.id));
    }
  }
  const nearWithin = (m: Row) => !near || filters.areaFrom != null || (m.distanceMiles != null && (radius == null || m.distanceMiles <= radius));
  const okLoc = (m: Row) => (areaIds ? areaIds.has(m.id) : nearWithin(m) && (!box || m.matchesBox === true));

  // ── The text, the name and the ticks (1.3, 4.2) ────────────────────────────
  //
  // 🛑 COUNTRY MEANS EITHER; EVERY OTHER GROUP MEANS BOTH:
  // United Kingdom and United States lists both countries' therapists; UKCP
  // and BACP means both, as do Pink Therapy and BPS, Italian and French, and In person and Online. Access
  // narrows the in-person half only:
  // a member answers to In person only while their addresses meet every Access
  // tick (`settingsOf`), and their Online answer is untouched by them.
  const okQ = (m: Row) => matchesListing(textOf(m), q);
  const okName = (m: Row) => nameWords.length === 0 || personNamed(m, nameWords);
  const okBase = (m: Row) => okQ(m) && okName(m) && okLoc(m);
  const meetsAccess = (m: Row, want: readonly string[] = access) => want.every((x) => m.access.includes(x));
  const settingsOf = (m: Row): string[] => (meetsAccess(m) ? m.settings : m.settings.filter((x) => x !== IN_PERSON));
  const feesOf = (m: Row): string[] => (offersConcessions(m) ? [OFFERS_CONCESSIONS, ...m.concessions] : m.concessions);
  // What the Access group counts: a member's access answers only when they see
  // people in person. Access is true of a building, and a member who sees
  // nobody in one has none to offer, whatever an old answer says.
  const accessOf = (m: Row): string[] => (m.settings.includes(IN_PERSON) ? m.access : []);

  type GroupKey = Exclude<keyof DirectoryFacets, "access">;
  const groups: Record<GroupKey, { ticks: string[]; of: (m: Row) => string[]; either?: true }> = {
    country: { ticks: country, of: (m) => (m.country ? [m.country] : []), either: true },
    registeredWith: { ticks: registeredWith, of: (m) => filterKeysOf(m.registeredWith) },
    memberOf: { ticks: memberOf, of: (m) => filterKeysOf(m.memberOf) },
    setting: { ticks: setting, of: settingsOf },
    clientTypes: { ticks: clientTypes, of: (m) => m.clientTypes },
    workTypes: { ticks: workTypes, of: (m) => m.workTypes },
    languages: { ticks: languages, of: (m) => m.langs },
    areasOfExperience: { ticks: areasOfExperience, of: (m) => m.areasOfExperience },
    alsoTrainedIn: { ticks: alsoTrainedIn, of: (m) => m.alsoTrainedIn },
    specialistTrainings: { ticks: specialistTrainings, of: (m) => m.specialistTrainings },
    fees: { ticks: fees, of: feesOf },
  };
  const holdsAll = (vs: string[], want: readonly string[]) => want.every((x) => vs.includes(x));
  const okGroup = (m: Row, k: GroupKey) => {
    const { of, ticks, either } = groups[k];
    return either ? ticks.length === 0 || of(m).some((x) => ticks.includes(x)) : holdsAll(of(m), ticks);
  };
  const KEYS = Object.keys(groups) as GroupKey[];
  const okExcept = (m: Row, skip: GroupKey | null) => okBase(m) && KEYS.every((k) => k === skip || okGroup(m, k));
  const okTicks = (m: Row) => KEYS.every((k) => okGroup(m, k));

  const filtered = pop.filter((m) => okExcept(m, null));

  // ── The order (3) ──────────────────────────────────────────────────────────
  const shuffleRank = (id: string): number => {
    let h = 0x811c9dc5;
    for (const ch of `${filters.shuffleSeed ?? ""}:${id}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };
  if (place && region) {
    // A county, nation or country: inside first, nearest its middle first, then
    // outside it, nearest first. No miles: a "47 mi" stamp reads oddly under
    // "Scotland".
    filtered.sort((a, b) => Number(b.insidePlace) - Number(a.insidePlace) || (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity));
  } else if (near) {
    filtered.sort((a, b) => (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity)); // nearest first
  } else if (box) {
    const mid = { lat: (box.south + box.north) / 2, lng: (box.west + box.east) / 2 };
    const d = (m: Row) => (m.lat != null && m.lng != null ? milesBetween(mid.lat, mid.lng, m.lat, m.lng) : Infinity);
    filtered.sort((a, b) => d(a) - d(b));
  } else if (filters.sort === "location") {
    filtered.sort((a, b) => a.town.localeCompare(b.town) || a.last.localeCompare(b.last));
  } else if (filters.sort === "name") {
    // explicit A→Z (already lastName, firstName from SQL)
  } else if (filters.sort === "updated") {
    filtered.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  } else if (filters.shuffleSeed) {
    // Default browse order: seeded shuffle for fair exposure. Deterministic per
    // seed (FNV-1a over seed+id), so page 2 continues page 1 within a visit. A
    // topic lists name matches, then the Society's topics, then other text,
    // shuffled within each.
    const tier = (m: Row) => (!q ? 0 : matchesListing({ words: m.name }, q) ? 0 : matchesListing({ words: [...m.alsoTrainedIn, ...m.specialistTrainings].join(" "), topics: m.areasOfExperience }, q) ? 1 : 2);
    filtered.sort((a, b) => tier(a) - tier(b) || shuffleRank(a.id) - shuffleRank(b.id));
  }

  // ── The numbers (4.3) ──────────────────────────────────────────────────────
  //
  // Counted inside the search's area and text with every other group's ticks
  // on. A both-group's number is how many of the list also hold the option
  // (the list ticking it gives), so it only goes down as you tick; Country's
  // is how many therapists that country has, its own ticks left out, never
  // added to them. A ticked option's number is the list; the page shows none.
  // An option nobody holds counts 0 and the page drops it, unless it is ticked.
  const tally = (k: GroupKey, values: string[]): Facet[] => {
    const g = groups[k];
    const subset = pop.filter((m) => okExcept(m, k));
    return values.map((value) => {
      const isTicked = g.ticks.includes(value);
      const held = isTicked || subset.some((m) => g.of(m).includes(value));
      const want = isTicked ? g.ticks : g.either ? [value] : [...g.ticks, value];
      const holds = (m: Row) => (g.either ? g.of(m).some((x) => want.includes(x)) : holdsAll(g.of(m), want));
      return { value, count: held ? subset.filter(holds).length : 0, selected: isTicked };
    }).filter((f) => f.count > 0 || f.selected);
  };

  // 🛑 AN OPTION KEEPS ITS PLACE WHEN A BOX IS TICKED. Ordered by the whole
  // register's count (most first, then A to Z), never by the live numbers:
  // re-sorted by them, the box just ticked jumped down the group and the next
  // tap in the same place ticked its neighbour. Setting keeps its own order,
  // In person then Online.
  const byReach = (values: string[], get: (m: Row) => string[]): string[] => {
    const n = new Map(values.map((v) => [v, pop.filter((m) => get(m).includes(v)).length]));
    return [...values].sort((a, b) => n.get(b)! - n.get(a)! || a.localeCompare(b));
  };
  const langOptions = languageOptions(pop);

  const facets: DirectoryFacets = {
    country: tally("country", countryOptions(pop)),
    setting: tally("setting", SETTING_OPTIONS),
    clientTypes: tally("clientTypes", byReach(CLIENT_TYPE_OPTIONS, (m) => m.clientTypes)),
    workTypes: tally("workTypes", byReach(WORK_TYPE_OPTIONS, (m) => m.workTypes)),
    registeredWith: tally("registeredWith", byReach(REGISTER_KEYS, (m) => filterKeysOf(m.registeredWith))),
    memberOf: tally("memberOf", byReach(MEMBERSHIP_KEYS, (m) => filterKeysOf(m.memberOf))),
    // Every language present in the register (common first), so a client can
    // find even a single therapist who offers a rare one.
    languages: tally("languages", langOptions),
    areasOfExperience: tally("areasOfExperience", byReach(AREAS_OF_EXPERIENCE_OPTIONS, (m) => m.areasOfExperience)),
    alsoTrainedIn: tally("alsoTrainedIn", byReach(ALSO_TRAINED_IN_OPTIONS, (m) => m.alsoTrainedIn)),
    specialistTrainings: tally("specialistTrainings", byReach(SPECIALIST_TRAINING_OPTIONS, (m) => m.specialistTrainings)),
    fees: tally("fees", byReach(FEES_FACET_OPTIONS, feesOf)),
    // The dependent group: counted over every group but Setting, each number
    // the list once its Access ticks (this one added) narrow In person.
    access: (() => {
      const subset = pop.filter((m) => okBase(m) && KEYS.every((k) => k === "setting" || okGroup(m, k)));
      return byReach(ACCESS_OPTIONS, accessOf).map((value) => {
        const isTicked = access.includes(value);
        const want = isTicked ? access : [...access, value];
        const held = isTicked || subset.some((m) => accessOf(m).includes(value));
        const count = !held
          ? 0
          : subset.filter((m) => {
              const meets = meetsAccess(m, want);
              if (setting.length === 0) return m.settings.includes(IN_PERSON) && meets;
              const s = meets ? m.settings : m.settings.filter((x) => x !== IN_PERSON);
              return setting.every((x) => s.includes(x));
            }).length;
        return { value, count, selected: isTicked };
      }).filter((f) => f.count > 0 || f.selected);
    })(),
  };

  // Miles are shown after a postcode, your location, a town, city, borough or
  // no-boundary place, and on a map area searched from a pin; never for a
  // county, nation or country.
  const showMiles = near != null && !(place && region);
  const entries: DirectoryEntry[] = filtered.slice(offset, offset + limit).map((m) => ({
    id: m.id,
    slug: m.slug,
    name: m.name,
    first: m.first,
    last: m.last,
    registeredWith: m.registeredWith,
    memberOf: m.memberOf,
    town: m.town,
    country: m.country,
    settings: m.settings,
    clientTypes: m.clientTypes,
    workTypes: m.workTypes,
    tradingName: m.tradingName,
    website: m.website,
    languages: m.languages,
    bio: m.bio,
    feePerSession: m.feePerSession,
    concessionaryRate: m.concessionaryRate,
    concessions: m.concessions,
    areasOfExperience: m.areasOfExperience,
    alsoTrainedIn: m.alsoTrainedIn,
    specialistTrainings: m.specialistTrainings,
    access: m.access,
    lat: m.lat,
    lng: m.lng,
    places: m.places,
    hasPhoto: m.hasPhoto,
    updatedAt: m.updatedAt,
    distanceMiles: showMiles && m.distanceMiles != null ? shownMiles(m.distanceMiles) : null,
  }));

  // 2.6: the next step out, for a short list. Counted over everyone the ticks
  // and the text let through, at that distance or inside the place.
  const widen = (): number | null => {
    if (!place || beyondCap) return null;
    const from = reachMiles ?? placeReach(allDistances).miles;
    if (from == null) return null;
    const ticked = located.filter((m) => okQ(m) && okName(m) && okTicks(m));
    for (const step of AREA_STEPS_MILES) {
      if (step <= from) continue;
      if (ticked.filter((m) => m.insidePlace || m.distanceMiles! <= step).length > filtered.length) return step;
    }
    return null;
  };
  const area = areaIds ? pop.filter((m) => areaIds!.has(m.id) && okQ(m) && okName(m)) : [];
  const placeOutcome: PlaceOutcome | null = place
    ? {
        inside: filtered.filter((m) => m.insidePlace).length,
        areaTotal: area.length,
        areaInside: area.filter((m) => m.insidePlace).length,
        reachMiles,
        nearestMiles: byDistance[0]?.distanceMiles ?? null,
        capped,
        beyondCap,
        widenMiles: widen(),
      }
    : null;

  // The whole register's reach per group, which the page shows a group on.
  const most = (values: string[], get: (m: Row) => string[]) =>
    values.reduce((best, v) => Math.max(best, pop.filter((m) => get(m).includes(v)).length), 0);
  const register: RegisterReach = {
    country: most(countryOptions(pop), (m) => (m.country ? [m.country] : [])),
    setting: most(SETTING_OPTIONS, (m) => m.settings),
    clientTypes: most(CLIENT_TYPE_OPTIONS, (m) => m.clientTypes),
    workTypes: most(WORK_TYPE_OPTIONS, (m) => m.workTypes),
    registeredWith: most(REGISTER_KEYS, (m) => filterKeysOf(m.registeredWith)),
    memberOf: most(MEMBERSHIP_KEYS, (m) => filterKeysOf(m.memberOf)),
    languages: most(langOptions, (m) => m.langs),
    areasOfExperience: most(AREAS_OF_EXPERIENCE_OPTIONS, (m) => m.areasOfExperience),
    alsoTrainedIn: most(ALSO_TRAINED_IN_OPTIONS, (m) => m.alsoTrainedIn),
    specialistTrainings: most(SPECIALIST_TRAINING_OPTIONS, (m) => m.specialistTrainings),
    fees: most(FEES_FACET_OPTIONS, feesOf),
    access: most(ACCESS_OPTIONS, accessOf),
  };
  return { entries, total: filtered.length, facets, radiusMiles: radius ?? null, place: placeOutcome, register };
}
