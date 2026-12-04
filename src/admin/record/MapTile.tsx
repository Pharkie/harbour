import { useEffect, useRef, useState } from "react";

import { DEFAULT_BASEMAP, type BasemapStyles } from "../../lib/basemap";
import { lookupUrl } from "../../lib/postcode-lookup";
import { isDarkNow, onThemeChange } from "../../lib/theme-root";

// WHERE, DRAWN (§111). A postcode in mono tells you nothing you did not already
// know; a map tells you which end of town, and whether the station is near.
//
// 🛑 IT IS A MAP ENGINE DRAWING ONE FRAME, NOT AN INTERACTIVE MAP. §111 asks for
// "a static map image at that size, one request, no interactive map on a record",
// and there is no static-image provider in this build: the basemap is
// OpenFreeMap's vector tiles, which have no image endpoint (src/lib/basemap.ts).
// Buying one is a vendor decision nobody has taken. So this is MapLibre with
// `interactive: false` — no drag, no wheel, no double-click, no keyboard — which
// is the rule §111 is protecting (a record does not carry a map you can get lost
// in).
//
// THE ZOOM IS A COMPOSITION, NOT A POLICY. z14 puts the venue in its
// neighbourhood: at 118px tall that is a few streets and the main roads, which
// answers "which part of town, and is the station near" — the only question a
// tile this size can answer. There is no cap to set, because there is nothing to
// cap: the frame does not move.
//
// 🛑 DO NOT CITE §126's ZOOM CAP HERE. It is overridden (#222), and it was about
// the DIRECTORY map in any case — therapist pins are deliberately approximate,
// and the fix for implied precision is the marker, not a ceiling. A venue
// address is precise and published on the event page, so neither half of that
// argument reaches here.
//
// 🛑 THE ATTRIBUTION IS THE PROVIDER'S, NOT A DESIGN CONSTANT (§126, the half
// that stands). It comes from `basemapFor`, so it changes with the provider
// rather than being typed out beside a map it may no longer describe.

/** Postcode → centroid, once per postcode per page. postcodes.io is free, keyless
 *  and sets CORS, so this runs in the browser exactly as the postcode type-ahead
 *  does — no server round trip and nothing to store on the venue. The record's
 *  map dialog (AddressMap) falls back to it for an address with no stored point. */
const cache = new Map<string, { lat: number; lon: number } | null>();

export async function centroid(postcode: string): Promise<{ lat: number; lon: number } | null> {
  const key = postcode.trim().toUpperCase();
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  try {
    const r = await fetch(lookupUrl(postcode));
    if (!r.ok) throw new Error(String(r.status));
    const d = (await r.json()) as { result?: { latitude?: number; longitude?: number } };
    const lat = d.result?.latitude;
    const lon = d.result?.longitude;
    const out = typeof lat === "number" && typeof lon === "number" ? { lat, lon } : null;
    cache.set(key, out);
    return out;
  } catch {
    // A geocode that fails leaves the caller with no tile, which is the same
    // state as a venue with no postcode. It is never an error message: the
    // address underneath is the fact, and the map was the illustration.
    cache.set(key, null);
    return null;
  }
}

export function RecMapTile({
  postcode,
  label,
  basemap: styles = DEFAULT_BASEMAP,
  height = 118,
}: {
  postcode: string;
  /** What the pin is, for the accessible name. */
  label: string;
  basemap?: BasemapStyles;
  height?: number;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ lat: number; lon: number } | null>(null);
  const [dead, setDead] = useState(false);

  useEffect(() => {
    let live = true;
    void centroid(postcode).then((c) => {
      if (!live) return;
      if (c) setAt(c);
      else setDead(true);
    });
    return () => {
      live = false;
    };
  }, [postcode]);

  useEffect(() => {
    if (!at || !node.current) return;
    let map: { remove: () => void } | null = null;
    let live = true;
    void (async () => {
      // 🛑 EVERY MAPLIBRE IMPORT IS DYNAMIC, INCLUDING THE STYLESHEET AND THE
      // WORKER BOOTSTRAP. maplibre-gl is ~800KB and the admin does not carry it:
      // the only other map is the People list's, and PeopleList reaches it
      // through `lazy(() => import("../components/DirectoryExplore"))`. A static
      // import here would move the whole renderer into the main admin chunk, so
      // that opening ANY admin screen paid for a map almost nobody scrolls to.
      // Reached this way it stays an async chunk, shared with the directory's.
      const [maplibre] = await Promise.all([
        import("maplibre-gl"),
        import("maplibre-gl/dist/maplibre-gl.css"),
        import("../../lib/maplibre-worker"),
      ]);
      if (!live || !node.current) return;
      // 🛑 NOT `document.documentElement` — the admin shell carries the class, and
      // on "System" nothing carries it at all. See lib/theme-root.
      const m = new maplibre.Map({
        container: node.current,
        style: isDarkNow() ? styles.dark : styles.light,
        center: [at.lon, at.lat],
        zoom: 14,
        interactive: false,
        attributionControl: { compact: true, customAttribution: styles.attribution },
      });
      new maplibre.Marker({ color: "var(--action)" }).setLngLat([at.lon, at.lat]).addTo(m);

      // 🛑 IT MUST BE TOLD TO RESIZE, AND THIS IS NOT BELT-AND-BRACES. MapLibre
      // measures its container once, at construction. This tile is inside a card
      // in a grid column that is still settling when the effect runs, and it does
      // not notice a later width: you get a correctly-drawn map of the wrong width
      // with a strip of background beside it, which reads as a half-loaded tile.
      // The observer covers the rest of the column's life too, since the record
      // column reflows at xl and again when the rail's Money block loads.
      const ro = new ResizeObserver(() => m.resize());
      ro.observe(node.current);

      // The attribution's own size problem is solved in the cascade, not here —
      // see the note on the wrapper below and the rule in styles/global.css.
      // The theme can change while the record is open — the header's toggle is
      // three states and one of them follows the operating system.
      const stopTheme = onThemeChange((dark) => m.setStyle(dark ? styles.dark : styles.light));

      map = { remove: () => { stopTheme(); ro.disconnect(); m.remove(); } };
    })();
    return () => {
      live = false;
      map?.remove();
    };
  }, [at, styles]);

  // No tile rather than an empty box: a grey rectangle where a map should be
  // reads as a map that failed, and this is the ordinary state of a venue whose
  // postcode we do not hold.
  if (dead) return null;

  return (
    // 🛑 THE ATTRIBUTION IS COLLAPSED IN CSS. The licence requires the live
    // provider's credit, so it is never removed — but maplibre's control is sized
    // for a full-page map and on a 118px card it covers the streets. Setting
    // `compact` does not help: the control renders EXPANDED and maplibre re-adds
    // `maplibregl-compact-show` as its attributions resolve, so removing the
    // class on `load` or `idle` loses the race, silently.
    //
    // So it is done in the CASCADE, scoped to `[data-rec-map]` in
    // styles/global.css, where a re-render cannot undo it and where Tailwind
    // arbitrary variants could not win on specificity. The ⓘ button keeps its own
    // size and stays in the tab order, so the credit is one hover or one Tab
    // away rather than permanently covering the thing it credits.
    <div
      data-rec-map
      className="relative border border-border bg-recessed"
      style={{ height }}
    >
      <div ref={node} role="img" aria-label={`Map of ${label}`} className="h-full w-full" />
      <span className="mono absolute bottom-1.5 left-2 z-10 border border-border bg-surface px-1.5 py-0.5 text-ui-xs">
        {postcode}
      </span>
    </div>
  );
}

/** The online counterpart: there is no place to draw, so the platform is stated
 *  in the space the map would have taken (§111). */
export function RecPlatformTile({ platform, height = 118 }: { platform: string; height?: number }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 border border-border bg-recessed" style={{ height }}>
      <span aria-hidden="true" className="text-[20px] text-foreground-subtle">▷</span>
      <span className="kicker">{platform}</span>
    </div>
  );
}
