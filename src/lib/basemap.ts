// The directory map's basemap: which style the MapLibre GL layer draws, and who
// gets credited for it. Client-safe (no DB, no node built-ins) because
// DirectoryExplore is an island; the KEY itself is read server-side in
// src/lib/env.ts and threaded down as a prop.
//
// Here rather than inside DirectoryExplore.tsx so the URLs and the attribution
// that must accompany them cannot drift apart, and so the switch has a unit test
// — see tests/unit/basemap.test.ts. Every basemap the map has ever drawn is
// OpenStreetMap data; what a provider supplies is the CARTOGRAPHY.
//
// Full evaluation: docs/basemap-provider.md.

/** A provider: two styles, and the credit its terms require. */
type Basemap = {
  light: string;
  dark: string;
  /** Rendered into the map's own attribution control. Trusted HTML, ours. */
  attribution: string;
};

/**
 * OpenFreeMap — the default, and the one that needs nothing.
 *
 * No key, no account, no allowance, no per-domain scoping to keep in step, and
 * MIT-licensed, so if it ever stops the same tiles can be self-hosted from the
 * box rather than renegotiated (docs/basemap-provider.md §7).
 *
 * Positron and Dark are the same two OpenMapTiles styles CARTO's raster
 * `light_all` / `dark_all` derived from, so the map reads as it always has: a
 * near-white (or near-black) ground with no POI icons, which is what lets the
 * coral pins carry the eye.
 */
const OPENFREEMAP: Basemap = {
  light: "https://tiles.openfreemap.org/styles/positron",
  dark: "https://tiles.openfreemap.org/styles/dark",
  attribution:
    '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
};

/**
 * CARTO's vector styles — used only when a key is configured.
 *
 * 🛑 THIS BRANCH IS DELIBERATE AND IT IS NOT DEAD CODE. "Keyless" describes one
 * vendor's current terms, not a permanent escape from the key question: CARTO
 * has ended its keyless raster tier and said it intends to key vector too.
 * Keeping the path warm means the day OpenFreeMap changes terms or goes down is
 * a config change, not a rebuild under time pressure.
 *
 * 🛑 AND IT IS UNEXERCISED, so treat these two URLs as the part to check first.
 * No key exists in any checkout, so nothing here has ever been run against a real
 * one. `?key=` is the form CARTO takes on its raster path; that it is also the
 * form the `gl/` style path takes is an assumption, and the one thing to confirm
 * against CARTO's docs on the day a key is set. If the style 401s or comes back
 * unstyled, that is where to look, not at the renderer.
 *
 * On looks: at UK-wide zoom these two are near enough indistinguishable from
 * OpenFreeMap's. At STREET level CARTO's come apart under overzoom — every road
 * turns into a dashed line and the street names vanish entirely — which is why
 * OpenFreeMap is the default rather than the fallback.
 */
const CARTO: Basemap = {
  light: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
  dark: "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
};

/**
 * Which provider a given key (or the absence of one) selects.
 *
 * No key is the normal state and the shipped one: OpenFreeMap. A key means
 * somebody set `PUBLIC_CARTO_BASEMAP_KEY`, which is only worth doing to reach
 * CARTO, so the key IS the switch — there is no third env var choosing a
 * provider that the key then has to agree with.
 */
export const basemapFor = (key?: string): Basemap => (key ? CARTO : OPENFREEMAP);

/**
 * The style URL to hand MapLibre, keyed if there is a key. The key rides as a
 * query parameter on the style URL.
 */
export const basemapStyleUrl = (dark: boolean, key?: string): string => {
  const map = basemapFor(key);
  const url = dark ? map.dark : map.light;
  return key ? `${url}?key=${encodeURIComponent(key)}` : url;
};

/** What a map is handed: the style for each theme, and the credit. */
export type BasemapStyles = { light: string; dark: string; attribution: string };

/**
 * The basemap a page's maps draw, worked out on the server and passed down as
 * a prop. `styleUrl` replaces the provider with one style for both themes;
 * only the e2e suite sets it (`BASEMAP_STYLE_URL`, a plain style served by
 * tests/e2e/_fat-geo.ts), so the suite never fetches a real provider's tiles.
 */
export const basemapStyles = (key?: string, styleUrl?: string): BasemapStyles =>
  styleUrl
    ? { light: styleUrl, dark: styleUrl, attribution: "" }
    : { light: basemapStyleUrl(false, key), dark: basemapStyleUrl(true, key), attribution: basemapFor(key).attribution };

/** The provider's own, for a map mounted without a `basemap` prop. */
export const DEFAULT_BASEMAP: BasemapStyles = basemapStyles();
