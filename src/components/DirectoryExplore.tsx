import L from "leaflet";
import "leaflet/dist/leaflet.css";
import "leaflet.markercluster";
import "leaflet.markercluster/dist/MarkerCluster.css";
// Vector basemap. Both are side-effect imports: the bridge registers
// `L.maplibreGL` on the Leaflet namespace (and augments its types), and
// maplibre's stylesheet positions the canvas it puts inside our Leaflet pane —
// without it the canvas lays out statically and the map draws in the wrong place.
import "@maplibre/maplibre-gl-leaflet";
import "maplibre-gl/dist/maplibre-gl.css";
// Sets maplibre's worker URL. Side-effect import, shared with the record's venue
// tile — the reasoning is in the module.
import "../lib/maplibre-worker";

import { DIRECTORY_EVENTS, emitDirectory, onDirectory } from "../lib/directory-bridge";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

import { avatarColors, initialsOf } from "../lib/avatar";
import { DEFAULT_BASEMAP, type BasemapStyles } from "../lib/basemap";
import { themeRootEl } from "../lib/theme-root";
import { anyPlaceWithin, pinsOf, type PinnableMember } from "../lib/directory-pins";
import { escapeHtml } from "../lib/escape";
import { readPageResults } from "../lib/directory-page-results";
import { lockPageScroll } from "../lib/scroll-lock";

// The directory "Map" view — a synced split: a scrollable list of result cards
// beside a clustered map. Hovering a card highlights its marker; clicking a card
// zooms the map in (revealing it from its cluster) and opens it; clicking a
// marker highlights + scrolls to its card. Members are plotted on a grid of
// about 250 m (privacy), only when listed + geocoded.

export type ExploreMember = PinnableMember & {
  id: string;
  /** Readable URL slug — the public profile link (/find-a-therapist/<slug>). */
  slug: string;
  /** The name to show, title and all; `initials`, or the pair, draws the monogram. */
  name: string;
  first?: string;
  last?: string;
  initials?: string;
  /** The registers' short names, "UKCP, BACP" (`registersShort`). */
  registers: string;
  town: string;
  distanceMiles: number | null;
  /** The portrait, where they have one (the website's phone sheet only). */
  photoUrl?: string;
  /** The fee as the list prints it (`cardFee`); absent says nothing. */
  fee?: string;
  /** The initials' colours, when `id` is not the member's own id (the public
   *  page keys rows by slug and these are read from the row). */
  colors?: { bg: string; fg: string };
};

// TOKENS, not hexes: a hex is invisible to the dark theme and to any palette
// change. Leaflet builds its markers from HTML strings, which is why they look
// like they can't use tokens — they can: a CSS variable in an inline style
// resolves exactly as it would in a stylesheet.
//
// Teal, the colour of something you press: a marker is a control, and red is
// About's and the Journal's and the danger colour (ds/colour.html). teal-700
// in both themes, so the white count on a cluster keeps its 5.81:1.
const MARKER = "var(--teal-700)";
const MARKER_RING = "var(--teal-200)";
const SEARCH_PIN = "var(--text-primary)";
/** The public directory's closest zoom (spec 5.1). */
const PUBLIC_MAX_ZOOM = 15;

// ── THE BASEMAP ────────────────────────────────────────────────────────────────
//
// VECTOR tiles, rendered by MapLibre GL inside this Leaflet map
// (`@maplibre/maplibre-gl-leaflet` bridges the two). The clusters, the radius
// circle, the divIcons and the mobile band are plain Leaflet and never touch
// the tiles.
//
// Which provider, and why the key is optional, is src/lib/basemap.ts. The short
// version: no key → OpenFreeMap, keyless and MIT; a key → CARTO. That branch is
// kept deliberately warm against CARTO's stated intent to key vector too.
//
// Data stops at z14 on both providers, and the same z14 tile from each carries
// the same `transportation_name` and `housenumber` layers. MapLibre overzooms
// past that: it keeps subdividing the z14 geometry and draws the labels itself
// at the real zoom, so street level stays sharp rather than turning to mush.
// One vector tile also serves every display density, so a retina reader does
// not fetch two of everything.

const dotHtml = (size: number, color: string, ring = "#fff") =>
  `<span style="display:block;width:${size}px;height:${size}px;border-radius:9999px;background:${color};border:2px solid ${ring};box-shadow:0 1px 3px rgba(0,0,0,.35)"></span>`;
const memberIcon = L.divIcon({ className: "", iconSize: [14, 14], iconAnchor: [7, 7], html: dotHtml(14, MARKER) });
const memberIconActive = L.divIcon({ className: "", iconSize: [22, 22], iconAnchor: [11, 11], html: dotHtml(22, MARKER, MARKER_RING) });
/** A searched point: where, and what to call it on the map. */
export type SearchOrigin = { lat: number; lng: number; label: string };

/**
 * THE SEARCH ORIGIN PIN. A dark teardrop with the search's
 * own name beside it, standing on a stem whose foot is the point. Not a dot: a
 * dot is a therapist, and the search drawn as one read as one more result. The
 * pin is the convention a visitor reads without help (Google Maps marks a
 * searched place this way), and the label means a phone, which has no hover,
 * still says what it is.
 *
 * Two markers (spec 5.3, "never clustered, always on top"): the head and label
 * are drawn above everything, the stem beneath the therapists. The stem is
 * taller than the largest cluster's radius (58 px, 64 hovered), so a cluster
 * at the search's own centre (London's, EC1A 1BB's pair) covers only the stem and
 * keeps its count readable, with the head clear above it.
 */
const ORIGIN_STEM = 34;
const ORIGIN_H = 38 + ORIGIN_STEM;
const originHead = (label: string) =>
  L.divIcon({
    className: "",
    iconSize: [28, ORIGIN_H],
    iconAnchor: [14, ORIGIN_H],
    html: `<span style="position:relative;display:block;width:28px;height:${ORIGIN_H}px;pointer-events:none"><svg width="28" height="38" viewBox="0 0 28 38" aria-hidden="true" style="display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))"><path d="M14 37C14 37 26.5 22.5 26.5 13.5A12.5 12.5 0 0 0 1.5 13.5C1.5 22.5 14 37 14 37Z" fill="${SEARCH_PIN}" stroke="#fff" stroke-width="2"/><circle cx="14" cy="13.5" r="4.5" fill="#fff"/></svg><span style="position:absolute;left:30px;top:2px;white-space:nowrap;background:var(--bg-page);color:${SEARCH_PIN};border:1px solid ${SEARCH_PIN};padding:1px 6px;font:600 13px/1.35 'Source Sans 3',system-ui,sans-serif">${escapeHtml(label)}</span></span>`,
  });
const originStem = L.divIcon({
  className: "",
  iconSize: [28, ORIGIN_H],
  iconAnchor: [14, ORIGIN_H],
  html: `<svg width="28" height="${ORIGIN_H}" viewBox="0 0 28 ${ORIGIN_H}" aria-hidden="true" style="display:block;pointer-events:none"><path d="M14 35V${ORIGIN_H - 3}" stroke="#fff" stroke-width="5" stroke-linecap="round"/><path d="M14 35V${ORIGIN_H - 3}" stroke="${SEARCH_PIN}" stroke-width="2.5" stroke-linecap="round"/><circle cx="14" cy="${ORIGIN_H - 3}" r="3" fill="${SEARCH_PIN}" stroke="#fff" stroke-width="1.5"/></svg>`,
});
/** `active` is the emphasis a hovered row (or a hovered cluster) puts on the pin
 *  that contains it. A clustered member gets it too, or a list hover would look
 *  broken for everyone at a shared address. Same treatment as memberIconActive
 *  — a wash-coloured ring — so the two read as one behaviour. */
const clusterIcon = (n: number, active = false) => {
  const base = n < 10 ? 34 : n < 50 ? 42 : n < 200 ? 50 : 58;
  const size = active ? base + 6 : base;
  const ring = active ? `4px solid ${MARKER_RING}` : "3px solid rgba(255,255,255,.85)";
  return L.divIcon({
    className: "",
    iconSize: [size, size],
    html: `<div style="display:flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;border-radius:9999px;background:${MARKER};color:#fff;font:600 13px/1 'Source Sans 3',system-ui,sans-serif;border:${ring};box-shadow:0 2px 8px rgba(0,0,0,.3)">${n}</div>`,
  });
};

export default function DirectoryExplore({
  members: membersProp,
  center: centerProp,
  origin: originProp,
  radiusMiles,
  hrefFor,
  heightClass = "lg:h-[600px]",
  syncToViewport = false,
  externalList = false,
  mobileBand = false,
  basemap: styles = DEFAULT_BASEMAP,
  fitBox: fitBoxProp,
  emptyText,
  noun = ["member", "members"],
  searchArea = false,
}: {
  /** Absent on the public directory, whose results are read from the page. */
  members?: ExploreMember[];
  center?: { lat: number; lng: number } | null;
  /** The point that was searched, drawn as a labelled pin: "EC1A 1BB",
   *  "Cambridge", "Your location". Never clustered, always above the members. */
  origin?: SearchOrigin | null;
  radiusMiles?: number | null;
  /** Open on this box rather than fitting the pins: a "Search this area" result
   *  shows the area that was searched. */
  fitBox?: { south: number; west: number; north: number; east: number } | null;
  /** What an empty list says; null when the page says it already. */
  emptyText?: string | null;
  /** What the list calls one and many: the People map says "person", "people". */
  noun?: readonly [string, string];
  /**
   * Moving the map offers "Search this area", which reloads the page with the
   * view as `bounds=south,west,north,east`, keeping the search and the ticks
   * (spec 5.4). The public directory only, which also caps the zoom at 15. Moving the map never filters the list
   * by itself: the list is the server's answer to a search, and this is a search.
   */
  searchArea?: boolean;
  /** Where a card / map popup links to. Defaults to the public profile; the admin
   *  People map points it at the member record instead. */
  hrefFor?: (m: ExploreMember) => string;
  /** The lg+ height of the split (both the map and the scrolling card list share
   *  it). A DEFINITE height — a viewport calc like `lg:h-[calc(100dvh-13rem)]` —
   *  so the list scrolls inside it instead of stretching the page. Mobile keeps
   *  its own stacked heights. */
  heightClass?: string;
  /** Map-driven list: show only the members within the current map view, updating
   *  as you pan/zoom (the markers always show everyone). Off by default — the
   *  public directory lists the whole result set; the admin all-members map (1000+)
   *  turns it on so the list stays a sensible length. The list is virtualised
   *  either way, so even the full set renders only the on-screen rows. */
  syncToViewport?: boolean;
  /**
   * Render ONLY the map, and let the page own the result list.
   *
   * The public directory needs its list in the HTML: a client:only island is
   * invisible to search engines, and the directory is the page that should rank
   * for "existential therapist <place>". So Astro server-renders the rows and
   * this component drives them by id over a custom event, instead of rendering
   * its own copy in React.
   *
   * The admin maps leave this off. They sit behind a login where nothing is
   * crawled, and their virtualised list handles 1000+ members, which the
   * server-rendered approach would not.
   */
  externalList?: boolean;
  /**
   * Phone layout (design Rev B §10): the map is a 190px BAND above the results
   * that expands to full screen, never a List/Map toggle — the desktop page's
   * rule is that the map is always in view, and a toggle makes it a place you
   * have to remember to go.
   *
   * The island owns both halves of this, and that is the whole point. Driven
   * from the page, `heightClass="h-full …"` inside an auto-height parent
   * resolves to zero, and a `client:only` island measures once at init — so
   * Leaflet comes up 0px tall and never paints; and an expand toggle that
   * dispatches a window resize goes unheard, so the map keeps its band-sized
   * canvas at full screen. Hence a DEFINITE height at every breakpoint, and
   * `invalidateSize()` called by the component that owns the map.
   */
  mobileBand?: boolean;
  /**
   * The basemap's styles and credit, from the server's `basemap()`
   * (src/lib/env.ts): OpenFreeMap, CARTO when `PUBLIC_CARTO_BASEMAP_KEY` is
   * set, or the e2e suite's local style.
   *
   * 🛑 The CARTO key is NOT a secret. It ships in the page and any visitor can read it off the
   * network tab; CARTO scopes it by domain, not by concealment. It lives in an
   * env var so it is rotatable without a code change, not because it is private.
   *
   * Passed down from the Astro page rather than read from `import.meta.env`
   * here, and that is load-bearing: this is a `client:only` island, so an
   * `import.meta.env` read would be INLINED AT IMAGE BUILD TIME. `bun run build`
   * runs inside the Dockerfile, which takes no build args, so the value would
   * bake in as undefined and setting it on the box afterwards would silently do
   * nothing — the same trap `deploy/docker-compose.yml` documents for the R2
   * keys. Threaded as a prop, it is read from the server's environment per
   * request and a rotation is a container restart.
   *
   * Which provider it selects, and why the keyed path is kept warm rather than
   * deleted, is src/lib/basemap.ts.
   */
  basemap?: BasemapStyles;
}) {
  // Both columns and the map share this so the list scrolls within the same
  // envelope as the map.
  const tall = heightClass;
  const link = hrefFor ?? ((m: ExploreMember) => `/find-a-therapist/${m.slug}`);
  // Stable ref so the marker-building effect (which bakes the href into popup HTML)
  // doesn't need `link` in its deps and re-run every render.
  const linkRef = useRef(link);
  linkRef.current = link;
  // THE RESULTS, from the props, or from the page's `results` leg when a tick
  // has swapped the list in place. A new set of props (the admin map's filters)
  // replaces whatever the page last sent.
  // `client:only`, so the page is there to read at the first render.
  const [live, setLive] = useState(
    () => (membersProp ? null : readPageResults()) ?? { members: membersProp ?? [], center: centerProp ?? null, fitBox: fitBoxProp ?? null, origin: originProp ?? null },
  );
  useEffect(() => {
    if (!membersProp) return;
    setLive({ members: membersProp, center: centerProp ?? null, fitBox: fitBoxProp ?? null, origin: originProp ?? null });
  }, [membersProp, centerProp, fitBoxProp, originProp]);
  useEffect(() => {
    if (!externalList) return;
    return onDirectory(DIRECTORY_EVENTS.results, (d) => setLive({ members: d.members as ExploreMember[], center: d.center, fitBox: d.fitBox, origin: d.origin }));
  }, [externalList]);
  const { members, center, fitBox, origin } = live;
  /** The pins drawn now, for handlers bound once to the map. */
  const pinnedRef = useRef<ExploreMember[]>(members);
  /** The layers drawn beside the clusters: the circle and the origin pin. */
  const overlayRef = useRef<L.LayerGroup | null>(null);
  /** The search the view was last fitted to. A tick keeps the view. */
  const fittedKeyRef = useRef<string | null>(null);
  /** Where the search left the view, for "Search this area". */
  const startViewRef = useRef<{ zoom: number; centre: L.LatLng } | null>(null);
  /** Bumped when a map is built, so the pins are drawn onto it. */
  const [mapReady, setMapReady] = useState(0);
  const mapEl = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const clustersRef = useRef<L.MarkerClusterGroup | null>(null);
  /** Keyed by PIN, because a member can have several. */
  const markersRef = useRef<Map<string, L.Marker>>(new Map());
  /** memberId → all of that member's markers, for hover emphasis and selection. */
  const memberMarkersRef = useRef<Map<string, L.Marker[]>>(new Map());
  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  /** marker → the member it belongs to, so a cluster can name its occupants.
   *  A WeakMap rather than a property on the marker: markers are Leaflet's, and
   *  hanging untyped fields off them is how the pin/member mapping drifted. */
  const markerMemberRef = useRef<WeakMap<L.Marker, string>>(new WeakMap());
  /** The cluster currently wearing the active icon, so it can be put back. */
  const hotClusterRef = useRef<L.MarkerCluster | null>(null);
  /**
   * The distinct MEMBERS inside a cluster, in marker order.
   *
   * 🛑 A PIN'S NUMBER IS PEOPLE, NOT MARKERS. A member publishes one marker per
   * address, so a therapist whose home and practice share a district is two
   * markers on one point; `getChildCount()` would draw "14" over a list of 12.
   * The list de-duplicates by member id, and so does this.
   *
   * At component scope rather than inside the map effect because BOTH need it:
   * the effect that builds the icons, and the hover effect that redraws them.
   * Defined in only the first, the marker count would come back on first hover.
   *
   * Reads the marker→member map by ref, filled as markers are added and before
   * any icon is drawn.
   */
  const distinctMembersIn = (cluster: L.MarkerCluster): string[] => [
    ...new Set(
      cluster
        .getAllChildMarkers()
        .map((child) => markerMemberRef.current.get(child as L.Marker))
        .filter((id): id is string => id != null),
    ),
  ];
  const nounRef = useRef(noun);
  nounRef.current = noun;
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  /** Everyone inside a hovered CLUSTER. Hovering one pin that happens to hold six
   *  people is a statement about six people, so the highlight has to be plural. */
  const [hoveredCluster, setHoveredCluster] = useState<string[] | null>(null);
  /** The occupants of a TAPPED cluster, and what to call the place. Distinct from
   *  `hoveredCluster`: hovering is a passing emphasis, tapping is a choice that
   *  stays until it is cleared. */
  const [tappedCluster, setTappedCluster] = useState<{ ids: string[]; label: string | null } | null>(null);
  /** Full-screen map. Band ⇄ full screen, not a mode you switch into. */
  const [expanded, setExpanded] = useState(false);
  // Current map bounds (set on load + every pan/zoom) — drives the viewport-synced list.
  const [bounds, setBounds] = useState<L.LatLngBounds | null>(null);
  /** The reader has moved the map since the search drew it (`searchArea`). */
  const [moved, setMoved] = useState(false);
  const searchThisArea = () => {
    const b = mapRef.current?.getBounds();
    if (!b) return;
    // 🛑 THE SEARCH IS KEPT (spec 5.4, : a topic keeps
    // filtering, a place keeps its pin where it is, the ticks stay. `areaFor`
    // ties the box to the search it was drawn for, so a newly typed search
    // drops it even without the page's script. A widened distance belongs to
    // the search's own area and goes.
    const p = new URLSearchParams(window.location.search);
    for (const k of ["radius", "radiusFor", "page", "others", "areaFor"]) p.delete(k);
    const q = (p.get("q") ?? "").trim() || (p.get("near") ?? "").trim();
    if (q) p.set("areaFor", q);
    const f = (n: number) => n.toFixed(4);
    p.set("bounds", [f(b.getSouth()), f(b.getWest()), f(b.getNorth()), f(b.getEast())].join(","));
    window.location.assign(`${window.location.pathname}?${p.toString()}`);
  };

  // The cards to list: everyone, or just those inside the current map view.
  // ── Bridge to a server-rendered list (externalList) ────────────────────────
  // Two one-line custom events rather than a shared store: the list lives in
  // Astro-rendered HTML, so there is no React tree to share state through.
  useEffect(() => {
    if (!externalList) return;
    return onDirectory(DIRECTORY_EVENTS.hover, ({ id }) => setHovered(id));
  }, [externalList]);

  useEffect(() => {
    if (!externalList) return;
    return onDirectory(DIRECTORY_EVENTS.clusterClear, () => setTappedCluster(null));
  }, [externalList]);

  const listMembers = useMemo(() => {
    if (!syncToViewport || !bounds) return members;
    // In view if ANY of their addresses is: panning to Hammersmith should keep a
    // therapist who practises there, whatever their other addresses.
    return members.filter((m) => anyPlaceWithin(m, (lat, lng) => bounds.contains([lat, lng])));
  }, [members, syncToViewport, bounds]);

  // Virtualise the card list so even 1000+ members render only the on-screen rows.
  const rowVirtualizer = useVirtualizer({
    count: listMembers.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 78, // card (~72) + the 6px gap; measured precisely on mount
    overscan: 8,
  });

  // Marker handlers are baked into the map once, so they reach the latest list +
  // virtualizer through refs (avoids rebuilding the map on every render).
  const listMembersRef = useRef(listMembers);
  listMembersRef.current = listMembers;
  const virtualizerRef = useRef(rowVirtualizer);
  virtualizerRef.current = rowVirtualizer;

  // Click a card → reveal its marker from any cluster and open it; or a marker →
  // scroll its card into view (via the virtualizer, since the row may not be in
  // the DOM). Stable identity (refs for the changing list/virtualizer) so the
  // marker handlers baked into the map stay valid.
  // `from` is the marker actually clicked. Without it this opened
  // memberMarkersRef.get(id)[0] — the member's FIRST pin — so clicking a
  // therapist's second practice location popped a bubble open somewhere else on
  // the map, over an address you hadn't clicked. A card click has no particular
  // pin in mind, so it still falls back to the first.
  const selectMember = useCallback((id: string, smooth: boolean, from?: L.Marker) => {
    setSelected(id);
    // THE PIN-CHOSEN EVENT. With a server-rendered list the virtualizer scroll
    // below reaches nothing — that list isn't React — so without this, clicking a
    // pin would select a person the page never hears about. Emitted
    // unconditionally: "a pin was chosen" is true whoever is listening, and a page
    // with its own React list simply has no listener.
    emitDirectory(DIRECTORY_EVENTS.select, { id });
    const marker = from ?? memberMarkersRef.current.get(id)?.[0];
    const clusters = clustersRef.current;
    if (marker && clusters) clusters.zoomToShowLayer(marker, () => marker.openPopup());
    const idx = listMembersRef.current.findIndex((m) => m.id === id);
    if (idx >= 0) virtualizerRef.current.scrollToIndex(idx, { align: "center", behavior: smooth ? "smooth" : "auto" });
  }, []);

  // Build the map once; the pins are the next effect's.
  useEffect(() => {
    const node = mapEl.current;
    if (!node || mapRef.current) return;
    // 🛑 maxZoom belongs on the MAP. Leaflet takes its zoom ceiling from whichever
    // layer declares one, and a GL layer declares nothing, which leaves the map
    // unbounded. Street level is the resolution "is this therapist near me?" is
    // asked at, and beyond it the overzoom below stops buying anything.
    // 🛑 A ZOOM CLICK MUST NOT SCROLL THE PAGE. Leaflet hands focus back to the
    // map after a control is clicked, with a plain focus(), and the browser
    // scrolls the whole map into view: on a scrolled page "+" moved the page
    // and the next click landed on the map. Same hand-back, without the scroll.
    (L.Control.prototype as unknown as { _refocusOnMap: (e?: MouseEvent) => void })._refocusOnMap = function (this: { _map?: L.Map }, e?: MouseEvent) {
      if (this._map && e && e.screenX > 0 && e.screenY > 0) this._map.getContainer().focus({ preventScroll: true });
    };
    // The public map stops at about zoom 15 (spec 5.1): a pin is a spot in a
    // ~250 m square, and street level would read it as a front door. A cluster
    // still together there fans out on click (markercluster's spiderfy).
    const map = L.map(node, { scrollWheelZoom: false, zoomControl: true, maxZoom: searchArea ? PUBLIC_MAX_ZOOM : 19 });
    mapRef.current = map;
    // Scroll-zoom only after the map is clicked (no scroll-hijack while reading).
    map.on("focus", () => map.scrollWheelZoom.enable());
    map.on("blur", () => map.scrollWheelZoom.disable());
    // Keep the viewport-synced list in step with pan/zoom.
    map.on("moveend", () => setBounds(map.getBounds()));

    // Match the admin's light/dark theme: the basemap ships light and dark. The
    // theme lives as a `.dark` class on the admin shell (the parent of
    // #admin-main); swap the style live when it toggles. Public site has no dark
    // mode → light.
    // Shared with the record's venue tile — one definition of which element
    // carries the theme, because checking the wrong one fails silently
    // (lib/theme-root).
    const themeRoot = themeRootEl();
    const basemap = L.maplibreGL({
      style: themeRoot?.classList.contains("dark") ? styles.dark : styles.light,
      // The bridge's own default reads attribution off the style's sources, which
      // arrives only after the style loads — so the map draws unattributed for a
      // moment and then grows a line. Ours is a constant, so it is there from the
      // first frame.
      attributionControl: { customAttribution: styles.attribution },
    });
    // THE PAINT SIGNAL, and it exists for a test. A GL map paints into one canvas
    // and advertises nothing at all, and tests/e2e/directory.spec.ts asserts the
    // map really painted rather than merely being the right size, so the
    // renderer has to say so.
    //
    // 🛑 On the layer's `add`, NOT straight after `addTo`. Leaflet DEFERS a
    // layer's `onAdd` until the map has a view, and the view is set below — so
    // `getMaplibreMap()` is undefined at this point in the effect and reading
    // `.once` off it throws inside the island, which React renders as an empty
    // map area with the error only in the console.
    //
    // 🛑 And `load`, NOT `idle`. `idle` reads like the safer choice and is the
    // wrong one: it additionally waits for nothing to be queued, and the bridge
    // keeps the GL map busy by re-`jumpTo`ing it on every Leaflet move, so a map
    // that has visibly drawn every street can sit un-idle indefinitely. `load` is
    // the event that means what this attribute claims — the first visually
    // complete rendering — and a signal that lags the pixels is a signal that
    // makes the spec flake under load rather than catch anything.
    basemap.on("add", () => {
      basemap.getMaplibreMap().once("load", () => {
        node.dataset.basemap = "painted";
      });
    });
    basemap.addTo(map);
    let themeObserver: MutationObserver | null = null;
    if (themeRoot) {
      let wasDark = themeRoot.classList.contains("dark");
      themeObserver = new MutationObserver(() => {
        const isDark = themeRoot.classList.contains("dark");
        if (isDark !== wasDark) {
          wasDark = isDark;
          // A GL layer re-styles rather than re-fetching: the vector tiles already in
          // memory are the same tiles, and only the paint rules change.
          basemap.getMaplibreMap().setStyle(isDark ? styles.dark : styles.light);
        }
      });
      themeObserver.observe(themeRoot, { attributes: true, attributeFilter: ["class"] });
    }


    // A test hook, and an honest one: how many of the results' pins the view
    // holds, so a spec can prove the map is fitted to the results. Read through
    // a ref, since the pins change under a map that stays.
    map.on("moveend", () => {
      const b = map.getBounds();
      const pins = pinsOf(pinnedRef.current);
      node.dataset.pins = String(pins.length);
      node.dataset.pinsInView = String(pins.filter((p) => b.contains([p.lat, p.lng])).length);
      const start = startViewRef.current;
      if (!searchArea || !start) return;
      const c = map.getCenter();
      const size = map.getSize();
      const shifted = map.latLngToContainerPoint(start.centre).distanceTo(map.latLngToContainerPoint(c));
      setMoved(map.getZoom() !== start.zoom || shifted > Math.min(size.x, size.y) * 0.05);
    });
    setMapReady((n) => n + 1);

    return () => {
      themeObserver?.disconnect();
      map.remove();
      mapRef.current = null;
      clustersRef.current = null;
      overlayRef.current = null;
      fittedKeyRef.current = null;
      startViewRef.current = null;
      markersRef.current = new Map();
      memberMarkersRef.current = new Map();
    };
  }, [mobileBand, styles, searchArea]);

  // THE PINS, the circle and the search origin, rebuilt on a map that stays.
  // A tick swaps the results in place (the page's `results` leg), and rebuilding
  // the whole map for it would repaint the basemap under the reader's eyes.
  // The view is fitted only when the SEARCH changed, never for a tick: the area
  // is the place's, and the ticks only narrow inside it.
  useEffect(() => {
    const map = mapRef.current;
    const node = mapEl.current;
    if (!map || !node) return;
    if (clustersRef.current) map.removeLayer(clustersRef.current);
    overlayRef.current?.remove();
    markersRef.current = new Map();
    memberMarkersRef.current = new Map();
    hotClusterRef.current = null;
    setTappedCluster(null);
    pinnedRef.current = members;
    const overlay = L.layerGroup().addTo(map);
    overlayRef.current = overlay;
    const searchKey = JSON.stringify([center, fitBox, radiusMiles, origin]);
    const refit = searchKey !== fittedKeyRef.current;
    fittedKeyRef.current = searchKey;

    const ringMeters = center && radiusMiles ? radiusMiles * 1609.34 : null;
    if (!refit) {
      // A tick: the view stays where the reader has it.
    } else if (fitBox) {
      map.fitBounds(L.latLngBounds([fitBox.south, fitBox.west], [fitBox.north, fitBox.east]), { animate: false });
    } else if (ringMeters) {
      map.fitBounds(L.latLng(center!.lat, center!.lng).toBounds(ringMeters * 2).pad(0.1), { animate: false });
    } else if (members.length || center) {
      const pts: [number, number][] = pinsOf(members).map((p) => [p.lat, p.lng]);
      if (center) pts.push([center.lat, center.lng]);
      // Room for the origin pin, which stands above its point, and its label,
      // which runs to its right, so neither is cut at the map's edge.
      // The label is about 7.5 px a letter at 13 px, plus the pin and padding.
      const room = origin ? { paddingTopLeft: L.point(10, ORIGIN_H + 6), paddingBottomRight: L.point(Math.min(296, 60 + origin.label.length * 7.5), 10) } : {};
      if (pts.length > 1) map.fitBounds(L.latLngBounds(pts).pad(0.15), { animate: false, ...room });
      else map.setView(pts[0]!, 11, { animate: false });
    } else {
      map.setView([54.0, -2.5], 5);
    }
    if (ringMeters) {
      // Read the token's COMPUTED value rather than passing var(--teal-700):
      // this is a Leaflet vector, and the colour lands on an SVG presentation
      // attribute, where a CSS variable is not reliably resolved. Everything else
      // here is a div and takes the variable directly.
      const teal = getComputedStyle(document.documentElement).getPropertyValue("--teal-700").trim() || "#1c7073";
      L.circle([center!.lat, center!.lng], { radius: ringMeters, color: teal, weight: 1.5, opacity: 0.5, fillColor: teal, fillOpacity: 0.06 }).addTo(overlay);
    }

    /** id → town, so a tapped cluster can say where it is. */
    const townById = new Map(members.map((m) => [m.id, m.town]));
    // "On a phone there is no hover" is the design's reason, so the pointer is
    // what this asks about — not a width. A coarse pointer gets the tap
    // behaviour at any width; a mouse keeps zoom-to-bounds, which is the right
    // answer when hover already names the occupants.
    //
    // Also gated on `mobileBand`, so this is the public directory only. The
    // admin maps have nowhere to show a tapped cluster's occupants — no sheet,
    // no page list listening — so turning zoom-to-bounds off there would take
    // the tablet behaviour away and put nothing in its place.
    const coarsePointer = mobileBand && window.matchMedia("(hover: none)").matches;
    const clusters = L.markerClusterGroup({
      showCoverageOnHover: false,
      maxClusterRadius: 48,
      animate: false,
      // At the closest zoom a cluster fans out on click (spec 5.2).
      spiderfyOnMaxZoom: true,
      // Tapping a cluster has to ANSWER "who is in there". Zooming in breaks the
      // group apart and names nobody, which is markercluster's default and is
      // wrong for the one gesture a phone has.
      zoomToBoundsOnClick: !coarsePointer,
      // People, not markers — see distinctMembersIn.
      iconCreateFunction: (c) => clusterIcon(distinctMembersIn(c).length),
    });
    clustersRef.current = clusters;
    // A cluster is named for the people in it, as its number counts them.
    const nameCluster = (e: L.LayerEvent) => {
      const layer = e.layer as L.MarkerCluster;
      if (typeof layer.getChildCount !== "function") return;
      const n = distinctMembersIn(layer).length;
      const [one, many] = nounRef.current;
      layer.getElement()?.setAttribute("aria-label", `${n} ${n === 1 ? one : many}`);
    };
    map.on("layeradd", nameCluster);
    for (const pin of pinsOf(members)) {
      const m = pin.member;
      // The practice name replaces the town on a pin that has one: on a map, "which
      // of their rooms is this" is the question a second pin raises.
      const where = pin.label?.trim() ? pin.label : m.town;
      const marker = L.marker([pin.lat, pin.lng], { icon: memberIcon, riseOnHover: true })
        .bindPopup(`<strong>${escapeHtml(m.name)}</strong><br>${escapeHtml(where)}<br><a href="${escapeHtml(linkRef.current(m))}">View profile &rarr;</a>`);
      // Leaflet makes the pin a button with no name; a screen reader hears the
      // member. A redrawn icon (setIcon) reuses the element, so it keeps this.
      marker.on("add", () => marker.getElement()?.setAttribute("aria-label", m.name));
      marker.on("click", () => selectMember(m.id, false, marker));
      marker.on("mouseover", () => setHovered(m.id));
      marker.on("mouseout", () => setHovered(null));
      markersRef.current.set(pin.key, marker);
      markerMemberRef.current.set(marker, m.id);
      memberMarkersRef.current.set(m.id, [...(memberMarkersRef.current.get(m.id) ?? []), marker]);
      clusters.addLayer(marker);
    }

    // Hovering a CLUSTER names everyone in it. Without this leg the map→list
    // highlight only worked on pins holding exactly one person, so sweeping
    // across N5 lit up the singles and skipped the groups — which reads as a
    // broken highlight rather than as "that pin is six people".
    // Named for what it means here; one implementation, so the pin's number and
    // the list it opens can never disagree.
    const occupantsOf = distinctMembersIn;
    clusters.on("clustermouseover", (e) => {
      const ids = occupantsOf(e.layer as L.MarkerCluster);
      setHoveredCluster(ids.length > 0 ? ids : null);
    });
    clusters.on("clustermouseout", () => setHoveredCluster(null));

    // THE TOUCH HALF of the hover highlight. `pinHover` already carries plural
    // ids and the page already lights every row in a cluster — none of which a
    // phone can reach, because the gesture that produces it doesn't exist there.
    clusters.on("clusterclick", (e) => {
      if (!coarsePointer) return; // a mouse zooms, and hover has already answered
      const cluster = e.layer as L.MarkerCluster;
      const ids = occupantsOf(cluster);
      if (ids.length === 0) return;
      // Name the pin only when its occupants agree on a town. Six people in one
      // dot is "London N1" when they share it and "6 therapists" when they don't
      // — picking the commonest would put a place name on a pin that spans two.
      const towns = new Set(ids.map((id) => townById.get(id)).filter((t): t is string => Boolean(t)));
      setTappedCluster({ ids, label: towns.size === 1 ? [...towns][0]! : null });
    });
    // Clusters are rebuilt on zoom, so a remembered one is stale by then; the
    // fresh icons are already un-emphasised.
    const onZoomEnd = () => {
      hotClusterRef.current = null;
      // The tapped cluster is gone too — zooming is what splits one into
      // several, so a list still headed "6 therapists" would name a pin that no
      // longer exists.
      setTappedCluster(null);
    };
    map.on("zoomend", onZoomEnd);

    map.addLayer(clusters);

    // THE SEARCH ORIGIN: a dark pin naming what was searched, never clustered
    // with the therapists (it is not in `clusters`). Its head and label are on
    // top of everything; its stem is beneath, so a cluster at the search's own
    // centre hides only the stem (see originHead).
    // It marks the visitor's search, not a member, so the ~250 m grid that
    // every member pin keeps does not apply to it.
    if (origin) {
      const at: [number, number] = [origin.lat, origin.lng];
      L.marker(at, { icon: originStem, zIndexOffset: -10000, keyboard: false, interactive: false }).addTo(overlay);
      L.marker(at, { icon: originHead(origin.label), zIndexOffset: 10000, keyboard: false, interactive: false }).addTo(overlay);
    }


    setBounds(map.getBounds()); // seed the viewport-synced list
    const b = map.getBounds();
    node.dataset.pins = String(pinsOf(members).length);
    node.dataset.pinsInView = String(pinsOf(members).filter((p) => b.contains([p.lat, p.lng])).length);
    // "Search this area" appears once the reader has MOVED the map from where
    // the search left it. Judged by the view, not by events: the initial fit and
    // a resize (the phone band expanding) fire moveend too, and neither is a move.
    if (refit || !startViewRef.current) {
      startViewRef.current = { zoom: map.getZoom(), centre: map.getCenter() };
      setMoved(false);
    }
    return () => {
      map.off("zoomend", onZoomEnd);
      map.off("layeradd", nameCluster);
    };
  }, [members, center, radiusMiles, selectMember, fitBox, origin, mapReady]);

  // Card hover ⇄ pin emphasis. A hovered member is emphasised WHEREVER they are:
  // on their own pin when the map is zoomed in far enough, and on the cluster
  // holding them when it isn't. Touching only un-clustered markers would make
  // hovering a row for anyone at a shared address do nothing at all.
  useEffect(() => {
    const clusters = clustersRef.current;
    if (!clusters) return;

    // Put back the cluster emphasised last time before working out the new one.
    const previous = hotClusterRef.current;
    if (previous) {
      previous.setIcon(clusterIcon(distinctMembersIn(previous).length));
      hotClusterRef.current = null;
    }

    // Keyed by pin, so the member is read off the key's prefix rather than
    // assuming one marker per person.
    markersRef.current.forEach((marker, key) => {
      const memberId = key.slice(0, key.lastIndexOf(":"));
      const isHot = memberId === hovered;
      const parent = clusters.getVisibleParent(marker);
      if (parent === marker) {
        marker.setIcon(isHot ? memberIconActive : memberIcon);
      } else if (isHot && parent) {
        // Inside a cluster: emphasise the cluster instead. Only one can be hot,
        // which is right — a hovered row is one person, in one visible pin.
        const cluster = parent as L.MarkerCluster;
        cluster.setIcon(clusterIcon(distinctMembersIn(cluster).length, true));
        hotClusterRef.current = cluster;
      }
    });
  }, [hovered]);

  // Tell the page which members are inside the current viewport. null means "no
  // constraint", so the page shows everything the server gave it.
  useEffect(() => {
    if (!externalList) return;
    const ids = syncToViewport && bounds ? listMembers.map((m) => m.id) : null;
    emitDirectory(DIRECTORY_EVENTS.inView, { ids });
  }, [externalList, syncToViewport, bounds, listMembers]);

  // Map → list. With an internal (React) list, `hovered` highlights the card
  // directly; a server-rendered list can't see React state, so the highlight has to
  // cross the same bridge the other direction already uses. Without this the two
  // views behave differently — list→map lights up a pin, map→list did nothing —
  // and they are meant to be the same component.
  useEffect(() => {
    if (!externalList) return;
    // A hovered cluster wins: you are pointing at the group, not at whichever of
    // its members the list happened to hover last.
    const ids = hoveredCluster ?? (hovered ? [hovered] : null);
    emitDirectory(DIRECTORY_EVENTS.pinHover, { ids });
  }, [externalList, hovered, hoveredCluster]);

  // Tell the page which members are pinnable at all, so it can leave the
  // un-geocoded ones alone when the viewport changes.
  useEffect(() => {
    if (!externalList) return;
    emitDirectory(DIRECTORY_EVENTS.mapped, { ids: members.map((m) => m.id) });
  }, [externalList, members]);

  // A tapped cluster narrows the page's list to its occupants. Emitted even
  // while expanded — the island's own sheet is showing them, and when the reader
  // closes the map the list underneath is already on the pin they chose.
  useEffect(() => {
    if (!externalList) return;
    emitDirectory(DIRECTORY_EVENTS.clusterSelect, { ids: tappedCluster?.ids ?? null, label: tappedCluster?.label ?? null });
  }, [externalList, tappedCluster]);

  // THE LEG THE LAST ATTEMPT MISSED. Leaflet measures its container at init and
  // caches the size; a container that changes shape afterwards has to say so.
  // The previous version dispatched a `window` resize from the page script,
  // which this island never listened for, so the full-screen map went on
  // painting tiles for a 190px band with every pin crushed into the top strip.
  // The island owns the map, so the island owns the resize.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.invalidateSize();
    // Zoom moves out of the way of Close, which takes the top-left corner a
    // back control is expected in. The artboard draws the same swap.
    map.zoomControl?.setPosition(expanded ? "topright" : "topleft");
    // Again next frame, for a container whose height lands after style recalc.
    const raf = requestAnimationFrame(() => map.invalidateSize());
    return () => cancelAnimationFrame(raf);
  }, [expanded]);

  // A full-screen map is a sheet: the page behind it must not scroll, and
  // Escape has to be a way out. Without the lock, a phone scrolls the document
  // under the overlay and closing lands you somewhere you never went.
  useEffect(() => {
    if (!expanded) return;
    const unlock = lockPageScroll();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      unlock();
      document.removeEventListener("keydown", onKey);
    };
  }, [expanded]);

  const heading = useMemo(() => {
    if (members.length === 0) return `No ${noun[1]}`;
    if (syncToViewport && bounds && listMembers.length !== members.length) {
      return `${listMembers.length} in view · ${members.length} total`;
    }
    return `${members.length} ${members.length === 1 ? noun[0] : noun[1]}`;
  }, [members.length, syncToViewport, bounds, listMembers.length, noun]);

  // Who the full-screen sheet lists: the pin you tapped, or what is in view.
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const sheetMembers = useMemo(
    () => (tappedCluster ? tappedCluster.ids.map((id) => byId.get(id)).filter((m): m is ExploreMember => m != null) : listMembers),
    [tappedCluster, byId, listMembers],
  );

  // Map only: the page renders the list beside this.
  if (externalList) {
    // A DEFINITE height at every breakpoint, because a client:only island
    // measures once. `h-full` inside an auto-height parent is how the last
    // attempt got a 0px map that never painted.
    const bandHeight = mobileBand ? `h-[190px] sm:h-[240px] ${tall}` : `h-[320px] sm:h-[420px] ${tall}`;
    return (
      <div
        className={
          expanded
            ? // Over Leaflet's own stacking context (its panes run to 1000) and
              // over the filter sheet's 1100.
              "fixed inset-0 z-[1200] flex flex-col bg-background"
            : "relative lg:sticky lg:top-4"
        }
      >
        <div className={expanded ? "relative min-h-0 flex-1" : "relative"}>
          {/* TWO divs, and the split is load-bearing. Leaflet writes its own
              classes (`leaflet-container`, `leaflet-touch`, the animation
              classes) onto the element it initialises. React owns `className`
              on any element it renders it on — so the moment `expanded` changed,
              React rewrote the attribute and took Leaflet's classes with it,
              leaving a map with no `position: relative` and no height. The
              sizing lives out here where React can change it; the map's own node
              keeps a CONSTANT className, which React never writes again. */}
          <div className={expanded ? "h-full w-full" : `w-full border-y border-border lg:rounded lg:border ${bandHeight}`}>
            <div ref={mapEl} className="h-full w-full" aria-label="Map of members" />
          </div>
          {/* The desktop hint names gestures a phone doesn't have.

              No "click a marker for the listing" (§83): a marker on a directory
              map is obviously the thing you click, and the sentence would be
              the help file baked into the interface. Scroll-zoom stays, because the map
              GATES it — a plain wheel scrolls the page — and that is a rule the
              reader cannot see and would otherwise fight. */}
          <div className="pointer-events-none absolute bottom-2 left-2 z-[500] hidden rounded bg-white/85 px-2 py-1 text-caption text-foreground-subtle lg:block">
            Click the map to scroll-zoom
          </div>
          {searchArea && moved && (
            <button
              type="button"
              onClick={searchThisArea}
              className="absolute left-1/2 top-3 z-[500] flex min-h-11 -translate-x-1/2 items-center border border-foreground bg-background px-3.5 text-caption text-foreground shadow-sm pointer-fine:min-h-9"
            >
              Search this area
            </button>
          )}
          {/* Clear of Leaflet's own attribution, which sits along the bottom and
              on a 390px band runs the full width. */}
          {mobileBand && !expanded && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="absolute bottom-6 right-3 z-[500] flex min-h-11 items-center border border-foreground bg-background px-3.5 text-caption text-foreground lg:hidden"
            >
              Expand map
            </button>
          )}
          {expanded && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="absolute left-3 top-3 z-[500] flex min-h-11 items-center border border-foreground bg-background px-3.5 text-caption text-foreground"
            >
              ‹ Close map
            </button>
          )}
        </div>

        {/* The results stay present while the map is full screen — they are the
            thing you came for, and a map with no list is the Map mode the design
            ruled out. A tapped cluster is what fills this. */}
        {expanded && (
          // THE LIST'S OWN ROWS (ds/patterns.html, "Directory cards"): the
          // count a kicker over the section rule, then each person as the
          // page's result row, parted by the same rule, every rule inset alike.
          <div className="flex max-h-[46dvh] flex-col border-t border-section bg-background">
            <div className="mx-4 flex items-baseline justify-between gap-3 border-b border-section px-1 pb-2 pt-3">
              <span className="kicker">
                {tappedCluster
                  ? `${tappedCluster.label ? `${tappedCluster.label} · ` : ""}${sheetMembers.length} ${sheetMembers.length === 1 ? "therapist" : "therapists"}`
                  : `${sheetMembers.length} ${sheetMembers.length === 1 ? "therapist" : "therapists"}${syncToViewport ? " in view" : ""}`}
              </span>
              {tappedCluster && (
                <button type="button" onClick={() => setTappedCluster(null)} className="pm-control shrink-0 text-caption text-primary underline underline-offset-2">
                  All {members.length}
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4">
              {sheetMembers.length === 0 && (
                <p className="py-8 text-center text-caption text-foreground-subtle">No therapists in this part of the map.</p>
              )}
              {sheetMembers.map((m) => (
                <a
                  key={m.id}
                  href={link(m)}
                  className="group flex items-start gap-3 border-b border-section px-1 py-3 no-underline last:border-b-0"
                >
                  {/* The monogram under the portrait, so a portrait that does
                      not arrive leaves initials, never a broken image. */}
                  <span className="relative flex h-8 w-8 shrink-0" aria-hidden="true">
                    <span
                      className="flex h-full w-full select-none items-center justify-center rounded-full font-serif text-caption font-semibold"
                      style={{ background: (m.colors ?? avatarColors(m.id)).bg, color: (m.colors ?? avatarColors(m.id)).fg }}
                    >
                      {m.initials ?? initialsOf(m.first ?? "", m.last ?? "")}
                    </span>
                    {m.photoUrl && (
                      <img
                        src={m.photoUrl}
                        alt=""
                        width={32}
                        height={32}
                        loading="lazy"
                        className="absolute inset-0 h-full w-full select-none rounded-full object-cover"
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-serif text-body font-semibold leading-snug text-foreground group-hover:text-primary">
                      {m.name}
                    </span>
                    {/* The page's row: the registers and the distance, the
                        town, the fee. A line with nothing in it is not drawn. */}
                    {(m.registers || m.distanceMiles != null) && (
                      <span className="mt-0.5 block truncate text-caption text-foreground-muted">
                        {[m.registers, m.distanceMiles != null ? `${m.distanceMiles} mi` : ""].filter(Boolean).join(" · ")}
                      </span>
                    )}
                    {m.town && <span className="mt-0.5 block truncate text-caption text-foreground-muted">{m.town}</span>}
                    {m.fee && <span className="mt-0.5 block text-caption text-foreground-muted">{m.fee}</span>}
                  </span>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(300px,360px)_1fr] lg:items-start">
      <div className={`order-2 flex flex-col lg:order-1 ${tall}`}>
        <div className="mono mb-2 shrink-0 text-kicker tracking-[0.1em] text-foreground-subtle">{heading.toUpperCase()}</div>
        <div ref={scrollParentRef} className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:pr-1">
          {listMembers.length === 0 && (members.length > 0 || emptyText !== null) && (
            <p className="py-8 text-center text-caption text-foreground-subtle">
              {syncToViewport && members.length > 0 ? `No ${noun[1]} in this area. Zoom out or pan the map.` : (emptyText ?? (center ? `No ${noun[1]} in this area.` : `No ${noun[1]} match.`))}
            </p>
          )}
          {/* Windowed: a full-height spacer with only the on-screen rows positioned absolutely. */}
          <div style={{ height: rowVirtualizer.getTotalSize(), position: "relative", width: "100%" }}>
            {rowVirtualizer.getVirtualItems().map((vi) => {
              const m = listMembers[vi.index]!;
              const active = selected === m.id || hovered === m.id || (hoveredCluster?.includes(m.id) ?? false);
              return (
                <div
                  key={m.id}
                  data-index={vi.index}
                  ref={rowVirtualizer.measureElement}
                  style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${vi.start}px)`, paddingBottom: 6 }}
                >
                  {/* Two sibling controls (never nested): the row body selects/zooms; the
                      link navigates. Hover state covers the whole row via the wrapper. */}
                  <div
                    onMouseEnter={() => setHovered(m.id)}
                    onMouseLeave={() => setHovered(null)}
                    className={`flex w-full items-stretch gap-3 rounded border pr-3 transition-colors ${
                      active ? "border-primary bg-accent" : "border-border hover:bg-surface"
                    }`}
                  >
                    <button
                      type="button"
                      onFocus={() => setHovered(m.id)}
                      onBlur={() => setHovered(null)}
                      onClick={() => selectMember(m.id, false)}
                      aria-pressed={selected === m.id}
                      className="flex min-w-0 flex-1 items-start gap-3 px-3 py-2.5 text-left"
                    >
                      <span
                        className="mt-0.5 flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full font-serif text-caption font-semibold"
                        style={{ background: (m.colors ?? avatarColors(m.id)).bg, color: (m.colors ?? avatarColors(m.id)).fg }}
                        aria-hidden="true"
                      >
                        {m.initials ?? initialsOf(m.first ?? "", m.last ?? "")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-serif text-small text-foreground">
                          {m.name}
                        </span>
                        <span className="block truncate text-ui-sm text-foreground-subtle">
                          {m.registers}
                          {m.distanceMiles != null ? ` · ${m.distanceMiles} mi` : ""}
                        </span>
                        <span className="mt-0.5 block truncate text-caption text-foreground-muted">
                          {m.town}
                        </span>
                      </span>
                    </button>
                    <a
                      href={link(m)}
                      onFocus={() => setHovered(m.id)}
                      onBlur={() => setHovered(null)}
                      className="shrink-0 self-center text-ui-sm text-primary no-underline hover:underline"
                    >
                      View →
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className="relative order-1 lg:order-2 lg:sticky lg:top-4">
        <div ref={mapEl} className={`h-[420px] w-full rounded border border-border ${tall}`} aria-label="Map of members" />
        <div className="pointer-events-none absolute bottom-2 left-2 z-[500] rounded bg-white/85 px-2 py-1 text-caption text-foreground-subtle">
          Click the map to scroll-zoom
        </div>
      </div>
    </div>
  );
}
