import { COUNTRIES, ENGLISH_REGIONS, LONDON_BOROUGHS, knownAreaTitle, type KnownAreaKind } from "./directory-known-places.js";

/**
 * FIND A THERAPIST'S PLACE PAGES (docs/find-a-therapist-spec.md, section 14).
 *
 * A page for each place the search knows by its boundary, at
 * `/find-a-therapist/in/<slug>`, and one for Online at
 * `/find-a-therapist/online`, each holding the search for that place. The page
 * is INDEXED only where PLACE_PAGE_MIN or more listed therapists are in it
 * (counted by the published pin, services/directory-place-pages.ts); below
 * that it still works and says `noindex`, and drops out of the sitemap and the
 * Places list.
 *
 * The candidates are the places typing their name already answers with a
 * boundary: Greater London, the London boroughs, Scotland, Wales, Northern
 * Ireland, the countries abroad and England's regions. Not England or the UK
 * (the list page is that), and not a county (a region page holds it).
 */

/** A page is indexed, listed in Places and in the sitemap from this many. . */
export const PLACE_PAGE_MIN = 5;

/** Under `/find-a-therapist/`, so no member's slug may be either (services/directory.ts). */
export const RESERVED_DIRECTORY_SLUGS = ["in", "online"] as const;

export type PlaceGroup = "borough" | "london" | "region" | "nation" | "country";

export type PlacePageDef = {
  /** The address's last part: `/find-a-therapist/in/<slug>`. */
  slug: string;
  /** What the search is typed as, and what its box holds. */
  words: string;
  /** The place as the page names it ("Kensington and Chelsea"). */
  name: string;
  /** "in London", "in the United States": the heading's tail. */
  inName: string;
  group: PlaceGroup;
  /** The kind the geocoder's answer must have for the page to be this place. */
  kind: KnownAreaKind;
};

const slugOf = (words: string) => words.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Names that read with "the" ("in the United States"). */
const WITH_THE = new Set([
  "united states", "netherlands", "philippines", "bahamas", "gambia", "united arab emirates", "central african republic",
  "dominican republic", "maldives", "seychelles", "comoros",
]);

/** The list holds two names for these; the first is the page's. */
const COUNTRY_ALIASES = new Set(["usa", "united states of america", "czech republic", "united kingdom"]);

const def = (words: string, group: PlaceGroup, kind: KnownAreaKind): PlacePageDef => {
  const name = knownAreaTitle(words);
  return { slug: slugOf(words), words: name, name, inName: `in ${WITH_THE.has(words) ? "the " : ""}${name}`, group, kind };
};

export const PLACE_PAGE_DEFS: readonly PlacePageDef[] = [
  def("london", "london", "city"),
  ...LONDON_BOROUGHS.map((b) => def(b, "borough", "council")),
  ...ENGLISH_REGIONS.map((r) => def(r, "region", "county")),
  ...["scotland", "wales", "northern ireland"].map((n) => def(n, "nation", "nation")),
  ...COUNTRIES.filter((c) => !COUNTRY_ALIASES.has(c)).map((c) => def(c, "country", "country")),
];

const BY_SLUG = new Map(PLACE_PAGE_DEFS.map((d) => [d.slug, d]));

/** The page for this address's slug, or null: no such page. */
export function placePageDef(slug: string | undefined): PlacePageDef | null {
  return (slug && BY_SLUG.get(slug)) || null;
}

export const placePagePath = (d: PlacePageDef) => `/find-a-therapist/in/${d.slug}`;

/** The Online page: `?setting=Online` as its own address. */
export const ONLINE_PAGE = {
  path: "/find-a-therapist/online",
  heading: "Existential therapists working online",
  /** The Setting option it is the search for. */
  setting: "Online",
} as const;

/** The page's heading ("Existential therapists in London"). */
export const placePageHeading = (d: PlacePageDef) => `Existential therapists ${d.inName}`;

/** A line of the Places list. */
export type PlaceRow = { label: string; href: string; count: number; children?: PlaceRow[] };

/**
 * Where a place page sends a typed search: the list page, with everything else
 * on the address kept (`extra` joins it: Online's tick). Null when the box holds
 * the page's own words, or the address carries no `q`: that is the page itself,
 * a tick or no JavaScript submitting the form.
 */
export function placePageSearchRedirect(url: URL, words: string, extra: Record<string, string> = {}): string | null {
  const typed = url.searchParams.get("q");
  if (typed == null || typed.trim().toLowerCase() === words.toLowerCase()) return null;
  const p = new URLSearchParams(url.searchParams);
  for (const [k, v] of Object.entries(extra)) if (!p.getAll(k).includes(v)) p.append(k, v);
  p.delete("page");
  return `/find-a-therapist?${p.toString()}`;
}
