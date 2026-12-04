import { fullDayKey } from "../../lib/format";

// WHEN, DRAWN (§110).
//
// A date and two times in mono is a fact you have to assemble in your head. This
// is the working day as a bar with the event painted on it, so "most of Saturday"
// is legible before a single number is read. Hour ticks only: the precision is in
// the times on the bar.
//
// 🛑 A SHORT EVENT'S TIME SITS BESIDE ITS BAR. A bar is only as wide as its
// share of the window: two hours of an eleven-hour day is under 50px, and
// "10:00–12:00" needs about 70 with its padding, so inside the bar it was cut
// to "10:00–12", which reads as a different time. The bar is a container, and
// below 12ch wide the same range moves beside it, in full, on the side with
// more of the window left (`besideSide`). The width is in ch, the font's own
// figure width, so a change of typeface moves it with the text.
//
// 🛑 THE WINDOW MOVES TO FIT THE EVENT. The artboard draws 08:00–19:00 and every
// event it drew fits inside that. A real one need not: an evening reading
// group ending at 21:00, or a residential starting at 07:00, would be painted
// off the end of a fixed bar — silently, because a bar has no way of saying it
// clipped. So the window is the working day WIDENED to contain the event, and
// an event crossing midnight (or with no end time) falls back to stating the
// times, because a single-day bar cannot draw two days.

/** The window's ticks: every other hour, skipping the two ends where the axis
 *  labels already sit. */
function ticksFor(from: number, to: number): number[] {
  const out: number[] = [];
  const step = to - from > 14 ? 3 : 2;
  for (let h = from + step; h < to; h += step) out.push(h);
  return out;
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** The reader's own calendar day as "2026-09-03": the bar and its times are
 *  the browser's, so the day named above them is too. */
const localDayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** "7h 30m", "45m", "2h". The unit is always stated (docs/copy-style.md). */
export function durationLabel(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** Where a bar too narrow for its time puts it: after the bar, unless less of
 *  the window lies after it than before. Positions are percentages of the
 *  window. */
export function besideSide(startPct: number, endPct: number): "left" | "right" {
  return 100 - endPct >= startPct ? "right" : "left";
}

export function RecDayBlock({ startsAt, endsAt }: { startsAt: string; endsAt: string | null }) {
  const start = new Date(startsAt);
  const end = endsAt ? new Date(endsAt) : null;
  if (Number.isNaN(start.getTime())) return null;

  const day = fullDayKey(localDayKey(start));
  const sameDay = end !== null && !Number.isNaN(end.getTime()) && end.toDateString() === start.toDateString() && end > start;

  const head = (
    <div className="flex items-baseline justify-between gap-3">
      <span className="whitespace-nowrap font-serif text-ui-sm font-semibold">{day}</span>
      {sameDay && <span className="mono whitespace-nowrap text-ui-xs text-foreground-subtle">{durationLabel(end!.getTime() - start.getTime())}</span>}
    </div>
  );

  // No end, or it runs past midnight: there is no single day to paint it on, so
  // the times are stated rather than drawn. Drawing a bar that stops at 23:59
  // would say the event ends then, which is a different event.
  if (!sameDay) {
    return (
      <div>
        {head}
        <p className="mt-2 text-ui-sm text-foreground-muted">
          {hhmm(start)}
          {end && !Number.isNaN(end.getTime()) ? ` until ${fullDayKey(localDayKey(end))}, ${hhmm(end)}` : " · no end time set"}
        </p>
      </div>
    );
  }

  const startH = start.getHours() + start.getMinutes() / 60;
  const endH = end!.getHours() + end!.getMinutes() / 60;
  const from = Math.min(8, Math.floor(startH));
  const to = Math.max(19, Math.ceil(endH));
  const pct = (h: number) => ((h - from) / (to - from)) * 100;
  const range = `${hhmm(start)}–${hhmm(end!)}`;
  const side = besideSide(pct(startH), pct(endH));

  return (
    <div>
      {head}
      <div className="relative mt-2.5 h-[30px] border border-border bg-recessed" aria-hidden="true">
        {ticksFor(from, to).map((h) => (
          <span key={h} className="absolute bottom-0 top-0 w-px bg-border" style={{ left: `${pct(h)}%` }} />
        ))}
        {/* The 12ch is written out in both variants: Tailwind reads class
            names whole. */}
        <span
          data-day-bar=""
          className="@container absolute bottom-[3px] top-[3px] whitespace-nowrap text-ui-xs tabular-nums"
          style={{ left: `${pct(startH)}%`, width: `${pct(endH) - pct(startH)}%`, background: "var(--action)" }}
        >
          <span data-time="inside" className="flex h-full items-center overflow-hidden pl-2 @max-[12ch]:hidden" style={{ color: "var(--text-onfill)" }}>
            {range}
          </span>
          <span
            data-time="beside"
            data-side={side}
            className={`absolute -bottom-[3px] -top-[3px] hidden items-center bg-recessed px-1.5 text-foreground @max-[12ch]:flex ${side === "right" ? "left-full" : "right-full"}`}
          >
            {range}
          </span>
        </span>
      </div>
      {/* The bar is decoration for the eye; this is the fact, and it is what a
          screen reader gets. */}
      <p className="sr-only">
        {hhmm(start)} to {hhmm(end!)}, {durationLabel(end!.getTime() - start.getTime())}
      </p>
      <div className="mono mt-1 flex justify-between text-[9.5px] tracking-[0.08em] text-foreground-subtle" aria-hidden="true">
        <span>{String(from).padStart(2, "0")}</span>
        <span>{String(Math.round((from + to) / 2)).padStart(2, "0")}</span>
        <span>{String(to).padStart(2, "0")}</span>
      </div>
    </div>
  );
}
