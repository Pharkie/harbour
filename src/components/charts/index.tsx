import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { barPath, chartDomain, labelsShown, percentOf } from "../../lib/chart-scale";

// Harbour's charts: one module, plain SVG, no library. Every form is drawn in
// the design system's tokens, so both themes follow without a branch here.
// When to use which, and the rules every chart keeps: docs/charts.md.
//
// 🛑 A CHART IS A PICTURE OF FIGURES THE PAGE ALSO GIVES AS TEXT. Each one
// either sits beside the table that holds its figures or names them itself
// (BarList, Meter, Donut's legend). The interactive forms are one tab stop:
// arrow keys walk the points and a live region reads each one out.

/** One series of values, one per label. `key` is stable across filters, so a
 *  series keeps its colour when another one is dropped. */
export type ChartSeries = { key: string; label: string; values: number[] };

export type Format = (n: number) => string;
const plain: Format = (n) => n.toLocaleString("en-GB");

/** The colour of series `i`: the action colour when it is the only one, else
 *  the validated categorical slots (`--chart-1` to `--chart-4`, global.css). */
export const seriesColour = (i: number, count: number): string => (count === 1 ? "var(--action)" : `var(--chart-${(i % 4) + 1})`);

const GRID = "var(--border-subtle)";
const INK_SUBTLE = "var(--text-subtle)";
const SURFACE = "var(--bg-surface)";

/** The rendered width of a box, kept up to date, for charts drawn in pixels. */
function useWidth<T extends HTMLElement>(initial = 640): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || initial);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || initial));
    ro.observe(el);
    return () => ro.disconnect();
  }, [initial]);
  return [ref, width];
}

/** A row of swatches naming each series: only drawn for two or more. */
export function Legend({ items }: { items: { label: string; colour: string; value?: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-ui-xs text-foreground-muted">
      {items.map((it) => (
        <li key={it.label} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block size-2.5 rounded-sm" style={{ background: it.colour }} />
          {it.label}
          {it.value && <span className="tabular-nums text-foreground">{it.value}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Arrow keys, Home and End over `count` points; returns the handler. */
function useWalk(count: number, active: number | null, setActive: (i: number | null) => void) {
  return (e: KeyboardEvent) => {
    if (count === 0) return;
    const at = active ?? count - 1;
    const next = e.key === "ArrowRight" ? Math.min(count - 1, at + 1) : e.key === "ArrowLeft" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : e.key === "Escape" ? null : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setActive(next);
  };
}

/** The tooltip and the screen reader's copy of it. */
function Readout({ title, rows, x, width, visible }: { title: string; rows: { label: string; value: string; colour: string }[]; x: number; width: number; visible: boolean }) {
  // Kept inside the plot: it flips to the left of the point past the middle.
  const left = x > width / 2;
  return (
    <>
      {visible && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 z-10 min-w-28 rounded border border-border bg-surface px-2.5 py-1.5 text-ui-xs shadow-sm"
          style={left ? { right: Math.max(0, width - x + 10) } : { left: x + 10 }}
        >
          <div className="font-medium text-foreground">{title}</div>
          {rows.map((r) => (
            <div key={r.label} className="flex items-center gap-1.5 text-foreground-muted">
              {rows.length > 1 && <span className="inline-block size-2 rounded-sm" style={{ background: r.colour }} />}
              {rows.length > 1 && <span>{r.label}</span>}
              <span className="ml-auto pl-2 tabular-nums text-foreground">{r.value}</span>
            </div>
          ))}
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {visible ? `${title}: ${rows.map((r) => (rows.length > 1 ? `${r.label} ${r.value}` : r.value)).join(", ")}` : ""}
      </span>
    </>
  );
}

type XYProps = {
  labels: string[];
  series: ChartSeries[];
  /** What the chart shows, for a screen reader: "Members, month by month". */
  label: string;
  format?: Format;
  /** A shorter form for the axis (£1.2k rather than £1,200.00). */
  axisFormat?: Format;
  height?: number;
};

/** Plot geometry shared by the line and column charts. */
function useFrame(labels: string[], values: number[], fromZero: boolean, axisFormat: Format, height: number, width: number) {
  const { ticks, lo, hi } = chartDomain(values, fromZero);
  const left = Math.min(72, 10 + Math.max(...ticks.map((t) => axisFormat(t).length)) * 7);
  const top = 8;
  const bottom = 22;
  const plotW = Math.max(40, width - left - 4);
  const plotH = height - top - bottom;
  const y = (v: number) => top + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
  const longest = Math.max(3, ...labels.map((l) => l.length));
  const shown = labelsShown(labels.length, Math.floor(plotW / (longest * 6.5 + 12)));
  return { ticks, left, top, plotW, plotH, y, shown, base: y(Math.max(lo, 0)) };
}

function Axes({ f, labels, xAt, axisFormat, width, edges = false }: { f: ReturnType<typeof useFrame>; labels: string[]; xAt: (i: number) => number; axisFormat: Format; width: number; edges?: boolean }) {
  return (
    <g aria-hidden="true" fontSize={11} fill={INK_SUBTLE}>
      {f.ticks.map((t) => (
        <g key={t}>
          <line x1={f.left} x2={width - 4} y1={f.y(t)} y2={f.y(t)} stroke={GRID} strokeWidth={1} />
          <text x={f.left - 6} y={f.y(t)} dy="0.32em" textAnchor="end" className="tabular-nums">
            {axisFormat(t)}
          </text>
        </g>
      ))}
      {labels.map((l, i) =>
        f.shown[i] ? (
          <text key={`${l}-${i}`} x={xAt(i)} y={f.top + f.plotH + 15} textAnchor={!edges ? "middle" : i === labels.length - 1 && labels.length > 1 ? "end" : i === 0 && labels.length > 1 ? "start" : "middle"}>
            {l}
          </text>
        ) : null,
      )}
    </g>
  );
}

/**
 * A change over time: one to four series as 2px lines. The axis fits the data
 * (it does not start at zero) so that a membership moving from 550 to 636 shows
 * as a climb; `fromZero` when the size matters more than the change.
 */
export function LineChart({ labels, series, label, format = plain, axisFormat = format, height = 180, fromZero = false }: XYProps & { fromZero?: boolean }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const f = useFrame(labels, series.flatMap((s) => s.values), fromZero, axisFormat, height, width);
  const step = labels.length > 1 ? f.plotW / (labels.length - 1) : 0;
  const xAt = (i: number) => (labels.length > 1 ? f.left + i * step : f.left + f.plotW / 2);
  const walk = useWalk(labels.length, active, setActive);
  const markers = labels.length <= 24;
  const pick = (clientX: number, el: Element) => {
    const x = clientX - el.getBoundingClientRect().left - f.left;
    setActive(Math.max(0, Math.min(labels.length - 1, Math.round(step ? x / step : 0))));
  };
  return (
    <div ref={box} className="relative">
      {series.length > 1 && <div className="mb-2"><Legend items={series.map((s, i) => ({ label: s.label, colour: seriesColour(i, series.length) }))} /></div>}
      <svg
        width={width}
        height={height}
        role="group"
        aria-label={`${label}. Arrow keys move between points.`}
        tabIndex={0}
        className="block touch-pan-y rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
        onKeyDown={walk}
        onFocus={() => setActive((a) => a ?? labels.length - 1)}
        onBlur={() => setActive(null)}
        onPointerMove={(e) => pick(e.clientX, e.currentTarget)}
        onPointerLeave={() => setActive(null)}
      >
        <Axes f={f} labels={labels} xAt={xAt} axisFormat={axisFormat} width={width} edges />
        {active !== null && <line x1={xAt(active)} x2={xAt(active)} y1={f.top} y2={f.top + f.plotH} stroke={INK_SUBTLE} strokeWidth={1} strokeDasharray="3 3" />}
        {series.map((s, si) => {
          const colour = seriesColour(si, series.length);
          const d = s.values.map((v, i) => `${i === 0 ? "M" : "L"}${xAt(i)},${f.y(v)}`).join("");
          return (
            <g key={s.key}>
              <path d={d} fill="none" stroke={colour} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {s.values.map((v, i) =>
                markers || i === active || i === s.values.length - 1 ? (
                  <circle key={i} cx={xAt(i)} cy={f.y(v)} r={i === active ? 5 : 3.5} fill={colour} stroke={SURFACE} strokeWidth={2} />
                ) : null,
              )}
            </g>
          );
        })}
      </svg>
      <Readout
        title={active === null ? "" : labels[active]!}
        rows={active === null ? [] : series.map((s, i) => ({ label: s.label, value: format(s.values[active] ?? 0), colour: seriesColour(i, series.length) }))}
        x={active === null ? 0 : xAt(active)}
        width={width}
        visible={active !== null}
      />
    </div>
  );
}

/**
 * Amounts per period or per category, as columns from a zero baseline. One
 * series, or up to four side by side (`stacked` puts them on top of each other
 * when their sum is the figure that matters).
 */
export function ColumnChart({ labels, titles, series, label, format = plain, axisFormat = format, height = 180, stacked = false }: XYProps & { stacked?: boolean; titles?: string[] }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const totals = labels.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0));
  const f = useFrame(labels, stacked ? totals : series.flatMap((s) => s.values), true, axisFormat, height, width);
  const band = f.plotW / Math.max(1, labels.length);
  // A 2px surface gap between neighbours, and a column never wider than 48px.
  const groupW = Math.min(48 * (stacked ? 1 : series.length), Math.max(2, band * 0.72));
  const colW = stacked ? groupW : Math.max(1, (groupW - 2 * (series.length - 1)) / series.length);
  const xAt = (i: number) => f.left + band * i + band / 2;
  const walk = useWalk(labels.length, active, setActive);
  return (
    <div ref={box} className="relative">
      {series.length > 1 && <div className="mb-2"><Legend items={series.map((s, i) => ({ label: s.label, colour: seriesColour(i, series.length) }))} /></div>}
      <svg
        width={width}
        height={height}
        role="group"
        aria-label={`${label}. Arrow keys move between columns.`}
        tabIndex={0}
        className="block touch-pan-y rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
        onKeyDown={walk}
        onFocus={() => setActive((a) => a ?? labels.length - 1)}
        onBlur={() => setActive(null)}
        onPointerMove={(e) => {
          const x = e.clientX - e.currentTarget.getBoundingClientRect().left - f.left;
          setActive(Math.max(0, Math.min(labels.length - 1, Math.floor(x / band))));
        }}
        onPointerLeave={() => setActive(null)}
      >
        <Axes f={f} labels={labels} xAt={xAt} axisFormat={axisFormat} width={width} />
        {labels.map((_, i) => {
          const x0 = xAt(i) - groupW / 2;
          let stackTop = f.base;
          return (
            <g key={i} opacity={active === null || active === i ? 1 : 0.55}>
              {series.map((s, si) => {
                const v = Math.max(0, s.values[i] ?? 0);
                const colour = seriesColour(si, series.length);
                if (stacked) {
                  const h = f.base - f.y(v);
                  const top = stackTop - h;
                  stackTop = top;
                  const last = si === series.length - 1 || series.slice(si + 1).every((n) => (n.values[i] ?? 0) <= 0);
                  // A 2px gap of surface under every segment but the first.
                  const gap = si > 0 && h > 2 ? 2 : 0;
                  return <path key={s.key} d={last ? barPath(x0, top, colW, h - gap) : `M${x0},${top}h${colW}v${h - gap}h${-colW}Z`} fill={colour} />;
                }
                const x = x0 + si * (colW + 2);
                const y = f.y(v);
                return <path key={s.key} d={barPath(x, y, colW, Math.max(v > 0 ? 1.5 : 0, f.base - y))} fill={colour} />;
              })}
            </g>
          );
        })}
      </svg>
      <Readout
        title={active === null ? "" : titles?.[active] ? `${titles[active]}, ${labels[active]}` : labels[active]!}
        rows={
          active === null
            ? []
            : [
                ...series.map((s, i) => ({ label: s.label, value: format(s.values[active] ?? 0), colour: seriesColour(i, series.length) })),
                ...(stacked && series.length > 1 ? [{ label: "Total", value: format(totals[active] ?? 0), colour: "transparent" }] : []),
              ]
        }
        x={active === null ? 0 : xAt(active)}
        width={width}
        visible={active !== null}
      />
    </div>
  );
}

export type BarItem = {
  label: string;
  value: number;
  /** A second figure after the value, quieter: its share, say "12%". */
  note?: string;
  /** Where the label leads, when the bar stands for rows elsewhere. */
  href?: string;
};

/**
 * Categories compared by size: a labelled row each, one hue, the figure beside
 * the bar. The answer for "which is biggest" across up to a dozen named
 * things; the labels wrap rather than clip.
 *
 * Bars are scaled to `scale` (default: the largest value), so a bar list of
 * published figures never leaves a gap the width of something withheld.
 */
export function BarList({ items, scale, labelWidth = "wide", format = plain }: { items: BarItem[]; scale?: number; labelWidth?: "wide" | "narrow"; format?: Format }) {
  const max = Math.max(1, scale ?? Math.max(0, ...items.map((i) => i.value)));
  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((it) => (
        <li key={it.label} className="flex items-center gap-2 text-ui-xs">
          <span className={labelWidth === "wide" ? "w-[44%] shrink-0 break-words leading-tight text-foreground" : "w-5 shrink-0 text-right tabular-nums text-foreground"}>
            {it.href ? (
              <a href={it.href} className="no-underline hover:underline">
                {it.label}
              </a>
            ) : (
              it.label
            )}
          </span>
          <svg aria-hidden="true" className="h-2 min-w-0 flex-1 overflow-visible" preserveAspectRatio="none" viewBox="0 0 100 8">
            <rect width={100} height={8} rx={2} fill="var(--border-subtle)" />
            {it.value > 0 && <rect width={Math.max(2, (it.value / max) * 100)} height={8} rx={2} fill="var(--action)" />}
          </svg>
          <span className="w-9 shrink-0 text-right tabular-nums text-foreground">{format(it.value)}</span>
          {it.note !== undefined && <span className="w-8 shrink-0 text-right tabular-nums text-foreground-subtle">{it.note}</span>}
        </li>
      ))}
    </ul>
  );
}

/** One figure against its whole: a thin track and a fill. The caller prints
 *  the figures; the meter is their picture, named for a screen reader. */
export function Meter({ value, of, label }: { value: number; of: number; label: string }) {
  const share = Math.min(100, percentOf(value, of));
  return (
    <svg role="img" aria-label={`${label}: ${share}%`} className="block h-2 w-full" preserveAspectRatio="none" viewBox="0 0 100 8">
      <rect width={100} height={8} rx={2} fill="var(--border-subtle)" />
      {share > 0 && <rect width={share} height={8} rx={2} fill="var(--action)" />}
    </svg>
  );
}

/**
 * A trend in the space of a word, beside a headline figure. No axis: the
 * figure beside it carries the number, and the line only the direction.
 */
export function Sparkline({ values, label, width = 96, height = 24 }: { values: number[]; label?: string; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const x = (i: number) => 2 + (i / (values.length - 1)) * (width - 4);
  const y = (v: number) => 2 + (height - 4) * (1 - (v - lo) / (hi - lo || 1));
  const d = values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i)},${y(v)}`).join("");
  return (
    <svg width={width} height={height} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} className="block overflow-visible">
      <path d={d} fill="none" stroke="var(--action)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(values.length - 1)} cy={y(values.at(-1)!)} r={2.5} fill="var(--action)" />
    </svg>
  );
}

/**
 * A whole in two to four parts, as a ring with the parts named and counted in
 * its legend. 🛑 NOT FOR MORE THAN FOUR, and not for comparing parts across
 * wholes: those are a BarList or a ColumnChart. Five slices read as a guess.
 */
export function Donut({ parts, label, centre, format = plain, size = 120 }: { parts: { label: string; value: number; neutral?: boolean }[]; label: string; centre?: ReactNode; format?: Format; size?: number }) {
  const shown = parts.slice(0, 4);
  // A `neutral` part is "the rest" (paywall beside open access): a grey, so
  // the ring reads as one thing against everything else and no part looks
  // like a warning. The others take the series colours in order.
  const coloured = shown.filter((p) => !p.neutral);
  const colourOf = (p: (typeof shown)[number]) => (p.neutral ? "var(--border-strong)" : seriesColour(coloured.indexOf(p), coloured.length));
  const total = shown.reduce((a, p) => a + p.value, 0);
  const r = size / 2 - 8;
  const c = 2 * Math.PI * r;
  let offset = 0;
  return (
    <div className="flex flex-wrap items-center gap-4">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg width={size} height={size} role="img" aria-label={label} className="-rotate-90">
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border-subtle)" strokeWidth={14} />
          {total > 0 &&
            shown.map((p) => {
              const len = (p.value / total) * c;
              // A 2px surface gap between parts, but not round a lone one.
              const gap = shown.filter((q) => q.value > 0).length > 1 ? 2 : 0;
              const el = <circle key={p.label} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={colourOf(p)} strokeWidth={14} strokeDasharray={`${Math.max(0, len - gap)} ${c}`} strokeDashoffset={-offset} />;
              offset += len;
              return p.value > 0 ? el : null;
            })}
        </svg>
        {centre && <div className="absolute inset-0 flex items-center justify-center text-center font-mono text-ui-sm tabular-nums text-foreground">{centre}</div>}
      </div>
      <div>
        <Legend items={shown.map((p) => ({ label: p.label, colour: colourOf(p), value: `${format(p.value)} (${percentOf(p.value, total)}%)` }))} />
      </div>
    </div>
  );
}
