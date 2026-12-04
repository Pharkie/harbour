import { useContext, useEffect, useRef, useState } from "react";

import { isDarkNow, onThemeChange } from "../../lib/theme-root";
import { BasemapContext } from "../basemap-context";
import { Dialog } from "../Dialog";
import { centroid } from "./MapTile";

// AN ADDRESS ON A RECORD, ON A MAP, WHEN SOMEBODY ASKS.
//
// Two links beside the address: "View on map" opens Harbour's own map in a
// dialog, and "Google Maps ↗" hands the address to Google in a new tab. The
// record itself still carries no map you can get lost in (§111, MapTile): this
// one is opened on purpose and closed again, so here it pans and zooms.
//
// 🛑 ONLY A CLICK SENDS THE ADDRESS ANYWHERE. Google gets it when somebody
// follows the link; postcodes.io gets the postcode only when the dialog opens
// on an address with no stored point. Nothing is fetched to draw the links.
//
// 🛑 NO READ OF ITS OWN. The address and point come from the record the role
// was already sent, cut by `recordFor` (lib/member-admin.ts): a role that may
// not read the address is not sent it, and the caller draws no links.

export type MapPoint = { lat: number; lon: number };

/** Google Maps' documented search URL, for an address as one line. */
export const googleMapsUrl = (address: string): string =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;

export function AddressMapLinks({
  address,
  point,
  postcode,
  title,
  publicPin = false,
}: {
  /** The address as one line: what the dialog states and Google searches. */
  address: string;
  /** Where the address placed, as stored. Null when nothing placed. */
  point: MapPoint | null;
  /** For an address with no stored point: the postcode's centroid stands in. */
  postcode?: string | null;
  /** The dialog's title: which address this is ("Home address"). */
  title: string;
  /**
   * A Find a therapist address (the listing's work addresses): `point` is the
   * pin the public directory shows, already snapped to its ~250 m square on the
   * server (`publishedPoint`), and the dialog says so. No Google Maps link:
   * the listing's view is the one that matters there.
   */
  publicPin?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <span className="inline-flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1">
      <button ref={opener} type="button" data-address-map className="text-ui-sm text-primary hover:underline" onClick={() => setOpen(true)}>
        View on map
      </button>
      {!publicPin && (
        <a href={googleMapsUrl(address)} target="_blank" rel="noopener noreferrer" className="text-ui-sm text-primary hover:underline">
          Google Maps ↗
        </a>
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        size="review"
        title={title}
        consequence={publicPin ? "The pin Find a therapist shows, within about 250 m of the address" : address}
        returnFocusRef={opener}
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
            Close
          </button>
        }
      >
        {open && <AddressMap point={point} postcode={publicPin ? null : (postcode ?? null)} label={title} />}
      </Dialog>
    </span>
  );
}

/** The map itself: pinned where the address placed, at street level. */
function AddressMap({ point, postcode, label }: { point: MapPoint | null; postcode: string | null; label: string }) {
  const styles = useContext(BasemapContext);
  const node = useRef<HTMLDivElement>(null);
  // A stored point is used as it is; otherwise the postcode's centroid, as the
  // venue tile does; with neither, the address cannot be placed.
  const [at, setAt] = useState<MapPoint | null | undefined>(point ?? (postcode ? undefined : null));

  useEffect(() => {
    if (point || !postcode) return;
    let live = true;
    void centroid(postcode).then((c) => {
      if (live) setAt(c);
    });
    return () => {
      live = false;
    };
  }, [point, postcode]);

  useEffect(() => {
    if (!at || !node.current) return;
    let teardown: (() => void) | null = null;
    let live = true;
    void (async () => {
      // Dynamic, as in MapTile: maplibre-gl stays out of the main admin chunk.
      const [maplibre] = await Promise.all([
        import("maplibre-gl"),
        import("maplibre-gl/dist/maplibre-gl.css"),
        import("../../lib/maplibre-worker"),
      ]);
      if (!live || !node.current) return;
      const m = new maplibre.Map({
        container: node.current,
        style: isDarkNow() ? styles.dark : styles.light,
        center: [at.lon, at.lat],
        zoom: 15,
        // The style's own sources carry the provider's credit; adding
        // `styles.attribution` as well printed it twice.
        attributionControl: { compact: true },
      });
      m.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
      new maplibre.Marker({ color: "var(--action)" }).setLngLat([at.lon, at.lat]).addTo(m);
      // The dialog is still settling its width when the map is built.
      const ro = new ResizeObserver(() => m.resize());
      ro.observe(node.current);
      const stopTheme = onThemeChange((dark) => m.setStyle(dark ? styles.dark : styles.light));
      teardown = () => {
        stopTheme();
        ro.disconnect();
        m.remove();
      };
    })();
    return () => {
      live = false;
      teardown?.();
    };
  }, [at, styles]);

  if (at === null) {
    return <p className="py-2 text-ui-sm text-foreground-muted" data-address-unplaced>This address could not be placed on a map.</p>;
  }
  return (
    // `data-rec-map`: the credit folds to its ⓘ as on the venue tile
    // (styles/global.css), one hover or Tab away rather than over the streets.
    <div data-rec-map className="relative h-[min(60vh,440px)] border border-border bg-recessed">
      <div ref={node} role="region" aria-label={`Map of ${label}`} className="h-full w-full" />
    </div>
  );
}
