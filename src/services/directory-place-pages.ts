import { boundaryOf, insideShape, type PlaceShape } from "../lib/directory-search.js";
import {
  ONLINE_PAGE,
  PLACE_PAGE_DEFS,
  PLACE_PAGE_MIN,
  placePagePath,
  type PlacePageDef,
  type PlaceRow,
} from "../lib/directory-place-pages.js";
import { facetDirectory, loadDirectoryPopulation, type DirectoryEntry } from "./directory.js";
import { searchWords } from "../lib/directory-search.js";
import { lookupPlace, storedPlaceKeys } from "./directory-places.js";

/**
 * HOW MANY LISTED THERAPISTS EACH PLACE PAGE HOLDS (docs/find-a-therapist-spec.md, 14).
 *
 * Which pages are indexed, linked in Places and in the sitemap. A place's count
 * is what its own page's count line says: the search for it
 * (`facetDirectory` with the place's stored boundary), so a member is inside
 * only where their PUBLISHED pin is (the ~250 m rounding of
 * `publishedPoint`), and the page and the list never disagree.
 *
 * 🛑 NO GEOCODER CALL: a place whose boundary is not stored yet (the one-off
 * scripts/dev/directory-places-warm.ts has not run) is counted as 0, so the
 * list costs a visitor nothing and a page without its boundary is not claimed.
 * Computed once per change of the register (or ten minutes), and kept in memory.
 */

export type PlaceCounts = {
  /** Inside each place, by slug, for every place whose boundary is stored. */
  inside: Map<string, number>;
  /** Those who ticked Online. */
  online: number;
  /** The boundaries, for the profile's line. */
  shapes: Map<string, PlaceShape>;
};

let cached: { key: string; at: number; counts: PlaceCounts } | null = null;
/** Boundaries arrive after the register does (the one-off), so a count is kept this long. */
const KEEP_MS = 10 * 60 * 1000;

/** A short fingerprint of what the counts depend on, so a changed register recounts. */
function fingerprint(pop: readonly DirectoryEntry[]): string {
  let h = 0x811c9dc5;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  for (const m of pop) {
    feed(m.id);
    feed(m.settings.join(","));
    for (const p of m.places ?? [{ lat: m.lat, lng: m.lng }]) feed(`${p.lat},${p.lng}`);
  }
  return `${pop.length}:${h >>> 0}`;
}

async function boundaryOfPage(d: PlacePageDef): Promise<{ centre: { lat: number; lng: number }; shape: PlaceShape; boundary: "settlement" | "region" } | null> {
  const found = await lookupPlace(d.words, { ip: "unknown", staff: true, storedOnly: true });
  if (found.status !== "found") return null;
  const p = found.chosen;
  const boundary = boundaryOf(p);
  // The page is this place only when typing its name answers with this kind of area.
  if (!p.shape || !boundary || p.kind !== d.kind) return null;
  return { centre: p.centre, shape: p.shape, boundary };
}

export async function placeCounts(population: readonly DirectoryEntry[], opts: { recount?: boolean } = {}): Promise<PlaceCounts> {
  // A boundary stored since (a first visit, the one-off) changes the counts too.
  const stored = await storedPlaceKeys(PLACE_PAGE_DEFS.map((d) => searchWords(d.words).join(" ")));
  const key = `${fingerprint(population)}:${stored.size}`;
  if (!opts.recount && cached?.key === key && Date.now() - cached.at < KEEP_MS) return cached.counts;
  const inside = new Map<string, number>();
  const shapes = new Map<string, PlaceShape>();
  const pop = [...population];
  await Promise.all(
    PLACE_PAGE_DEFS.map(async (d) => {
      const area = await boundaryOfPage(d);
      if (!area) return;
      shapes.set(d.slug, area.shape);
      inside.set(d.slug, facetDirectory(pop, { place: area, limit: 0 }).place?.inside ?? 0);
    }),
  );
  const counts = { inside, shapes, online: population.filter((m) => m.settings.includes(ONLINE_PAGE.setting)).length };
  cached = { key, at: Date.now(), counts };
  return counts;
}

let warming = false;

/**
 * Counting every place is the slow part of the directory page, so no visitor
 * should be the one to wait for it: count at start, then again a minute before
 * the kept counts expire, for as long as the process lives. Idempotent; a failed
 * round is retried in a minute, and a visitor meanwhile counts as before.
 */
export function warmPlaceCounts(): void {
  if (warming) return;
  warming = true;
  const round = async () => {
    let next = KEEP_MS - 60_000;
    try {
      await placeCounts(await loadDirectoryPopulation(), { recount: true });
    } catch (err) {
      console.warn("[directory] the place counts could not be warmed.", err);
      next = 60_000;
    }
    setTimeout(round, next).unref();
  };
  void round();
}

/** Does the place's page stand: indexed, in Places and in the sitemap? */
export const pageStands = (n: number | undefined): boolean => (n ?? 0) >= PLACE_PAGE_MIN;

/** The pages that stand, for the sitemap: addresses. */
export function standingPaths(counts: PlaceCounts): string[] {
  return [
    ...PLACE_PAGE_DEFS.filter((d) => pageStands(counts.inside.get(d.slug))).map(placePagePath),
    ...(pageStands(counts.online) ? [ONLINE_PAGE.path] : []),
  ];
}

const byCountThenName = (a: PlaceRow, b: PlaceRow) => b.count - a.count || a.label.localeCompare(b.label);

/** The Places list: London with its boroughs under it, England's regions, the
 *  nations, the countries abroad, then Online; only where a page stands. */
export function placeRows(counts: PlaceCounts): PlaceRow[] {
  const row = (d: PlacePageDef): PlaceRow => ({ label: d.name, href: placePagePath(d), count: counts.inside.get(d.slug) ?? 0 });
  const standing = (group: PlacePageDef["group"]) =>
    PLACE_PAGE_DEFS.filter((d) => d.group === group && pageStands(counts.inside.get(d.slug)))
      .map(row)
      .sort(byCountThenName);
  const london = PLACE_PAGE_DEFS.find((d) => d.group === "london")!;
  const boroughs = standing("borough");
  const rows: PlaceRow[] = [];
  if (pageStands(counts.inside.get(london.slug))) rows.push({ ...row(london), ...(boroughs.length > 0 ? { children: boroughs } : {}) });
  rows.push(...standing("region"), ...standing("nation"), ...standing("country"));
  if (pageStands(counts.online)) rows.push({ label: "Online", href: ONLINE_PAGE.path, count: counts.online });
  return rows;
}

const GROUP_ORDER: PlacePageDef["group"][] = ["borough", "london", "region", "nation", "country"];

/** The standing pages a listing's published pins fall in, the smallest first
 *  (a profile's "More therapists in Camden · London"). */
export function pagesHolding(pins: readonly { lat: number; lng: number }[], counts: PlaceCounts): { name: string; href: string }[] {
  return PLACE_PAGE_DEFS.filter((d) => pageStands(counts.inside.get(d.slug)) && pins.some((p) => insideShape(p, counts.shapes.get(d.slug))))
    .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group))
    .map((d) => ({ name: d.name, href: placePagePath(d) }));
}
