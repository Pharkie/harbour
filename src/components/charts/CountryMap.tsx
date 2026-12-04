import { useContext, useEffect, useRef, useState } from "react";

import { BasemapContext } from "../../admin/basemap-context";
import { countryCentroid } from "../../lib/country-centroids";
import { isDarkNow, onThemeChange } from "../../lib/theme-root";
import type { Format } from "./index";

// A figure per country, on the map: a circle at each country's fixed point
// (lib/country-centroids.ts), its AREA in proportion to the figure.
//
// 🛑 AGGREGATES ONLY. It is handed one number per country by a report and
// draws nothing else: no member, no address, no point that came from one. So
// it is safe on a counting report that opens to staff without People (the
// Chair, the Treasurer). People's own map, of placed members, is a different
// thing and stays behind People's permissions.
//
// Lazy, like every MapLibre map in the admin (see record/MapTile.tsx): import
// this module with React.lazy, so the renderer stays an async chunk.
//
// Each circle is a button: Tab reaches it, focus or hover names the country
// and its figure, and the report's table is the text equivalent beside it.

export type Place = { name: string; value: number; detail?: string };

const diameter = (v: number, max: number) => Math.round(14 + Math.sqrt(v / Math.max(1, max)) * 50);

export default function CountryMap({ places, label, format = (n) => n.toLocaleString("en-GB"), height = 420 }: { places: Place[]; label: string; format?: Format; height?: number }) {
  const styles = useContext(BasemapContext);
  const node = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<{ place: Place; x: number; y: number; hit: number } | null>(null);
  // Read through a ref, so a caller passing a fresh function each render does
  // not rebuild the map.
  const fmt = useRef(format);
  fmt.current = format;
  const drawn = places.filter((p) => p.value > 0 && countryCentroid(p.name));
  const off = places.filter((p) => p.value > 0 && !countryCentroid(p.name));
  // The figures as a key, so the map is rebuilt when they change and not on
  // every render.
  const key = drawn.map((p) => `${p.name}:${p.value}`).join("|");

  useEffect(() => {
    if (!node.current || drawn.length === 0) return;
    let live = true;
    let cleanup = () => {};
    void (async () => {
      const [maplibre] = await Promise.all([import("maplibre-gl"), import("maplibre-gl/dist/maplibre-gl.css"), import("../../lib/maplibre-worker")]);
      if (!live || !node.current) return;
      const max = Math.max(...drawn.map((p) => p.value));
      const bounds = new maplibre.LngLatBounds();
      for (const p of drawn) bounds.extend(countryCentroid(p.name) as [number, number]);
      const m = new maplibre.Map({
        container: node.current,
        style: isDarkNow() ? styles.dark : styles.light,
        bounds,
        fitBoundsOptions: { padding: 60, maxZoom: 5 },
        // A report page scrolls: the wheel scrolls it, and the buttons zoom.
        scrollZoom: false,
        dragRotate: false,
        touchPitch: false,
        attributionControl: { compact: true, customAttribution: styles.attribution },
      });
      m.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
      // Largest first, so a small country's circle is drawn over a big one's.
      const markers = [...drawn]
        .sort((a, b) => b.value - a.value)
        .map((p) => {
          const d = diameter(p.value, max);
          const hit = Math.max(28, d);
          const el = document.createElement("button");
          el.type = "button";
          el.setAttribute("aria-label", `${p.name}: ${fmt.current(p.value)}${p.detail ? `. ${p.detail}` : ""}`);
          el.className = "country-marker";
          el.style.cssText = `width:${hit}px;height:${hit}px;display:flex;align-items:center;justify-content:center;background:none;border:0;padding:0;cursor:default;`;
          const dot = document.createElement("span");
          dot.setAttribute("aria-hidden", "true");
          dot.style.cssText = `width:${d}px;height:${d}px;border-radius:9999px;background:color-mix(in srgb, var(--action) 82%, transparent);border:2px solid var(--bg-surface);color:var(--bg-surface);font:500 11px/1 var(--font-mono, ui-monospace);display:flex;align-items:center;justify-content:center;font-variant-numeric:tabular-nums;`;
          if (d >= 26) dot.textContent = fmt.current(p.value);
          el.append(dot);
          const at = countryCentroid(p.name) as [number, number];
          const show = () => {
            const pt = m.project(at);
            setActive({ place: p, x: pt.x, y: pt.y - hit / 2, hit });
          };
          el.addEventListener("mouseenter", show);
          el.addEventListener("focus", show);
          el.addEventListener("click", show);
          el.addEventListener("mouseleave", () => setActive(null));
          el.addEventListener("blur", () => setActive(null));
          return new maplibre.Marker({ element: el }).setLngLat(at).addTo(m);
        });
      m.on("movestart", () => setActive(null));
      const ro = new ResizeObserver(() => m.resize());
      ro.observe(node.current);
      const stopTheme = onThemeChange((dark) => m.setStyle(dark ? styles.dark : styles.light));
      cleanup = () => {
        stopTheme();
        ro.disconnect();
        for (const mk of markers) mk.remove();
        m.remove();
      };
    })();
    return () => {
      live = false;
      cleanup();
    };
    // `drawn` is described by `key`.
  }, [key, styles]);

  return (
    <div className="flex flex-col gap-2">
      <div data-rec-map className="relative overflow-hidden rounded border border-border bg-recessed" style={{ height }}>
        <div ref={node} role="region" aria-label={label} className="h-full w-full" />
        {active && (
          <div
            role="presentation"
            // Above the circle, or below it when there is no room above.
            className={`pointer-events-none absolute z-10 max-w-72 -translate-x-1/2 rounded border border-border bg-surface px-2.5 py-1.5 text-ui-xs shadow-sm ${active.y > 120 ? "-translate-y-full" : ""}`}
            style={{ left: active.x, top: active.y > 120 ? active.y - 4 : active.y + active.hit + 4 }}
          >
            <div className="font-medium text-foreground">{active.place.name}</div>
            <div className="tabular-nums text-foreground-muted">{format(active.place.value)}</div>
            {active.place.detail && <div className="text-foreground-subtle">{active.place.detail}</div>}
          </div>
        )}
      </div>
      {off.length > 0 && (
        <p className="text-ui-xs text-foreground-subtle">
          Not on the map: {off.map((p) => `${p.name} ${format(p.value)}`).join(", ")}
        </p>
      )}
    </div>
  );
}
