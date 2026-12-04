// The arithmetic behind Harbour's charts (src/components/charts/): pure, so it
// is testable without a browser and shared by every chart form.

/** Round tick values for an axis from `min` to `max`: about `count` of them,
 *  each a 1, 2, 2.5 or 5 times a power of ten, covering the range. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (max < min) [min, max] = [max, min];
  if (max === min) {
    if (max === 0) return [0, 1];
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const raw = (max - min) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const out: number[] = [];
  // Rounded to the step's own precision, so 0.1 + 0.2 never prints as 0.30000000000000004.
  const digits = Math.max(0, -Math.floor(Math.log10(step)) + 1);
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Number(v.toFixed(digits)));
  return out;
}

/** The domain a chart draws, from its values. Bars always start at zero (a bar
 *  is a length); a line may fit its data so that a change of 2% is visible. */
export function chartDomain(values: number[], fromZero: boolean, count = 4): { ticks: number[]; lo: number; hi: number } {
  const finite = values.filter(Number.isFinite);
  const max = finite.length ? Math.max(...finite) : 0;
  const min = finite.length ? Math.min(...finite) : 0;
  const ticks = fromZero ? niceTicks(Math.min(0, min), Math.max(0, max), count) : niceTicks(min - (max - min) * 0.1, max + (max - min) * 0.05, count);
  return { ticks, lo: ticks[0]!, hi: ticks[ticks.length - 1]! };
}

/**
 * Which x labels to print: at most `fit` of them, counted back from the LAST,
 * so the latest point is always named. The rest keep their place unseen; a
 * label is thinned, never clipped.
 */
export function labelsShown(count: number, fit: number): boolean[] {
  const step = Math.max(1, Math.ceil(count / Math.max(1, fit)));
  return Array.from({ length: count }, (_, i) => (count - 1 - i) % step === 0);
}

/** The percentage `part` is of `whole`, rounded; 0 when there is no whole. */
export const percentOf = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** A bar's outline with its far end rounded and its base square. `r` is capped
 *  so a short or thin bar is still a bar rather than a pill. */
export function barPath(x: number, y: number, w: number, h: number, r = 4, horizontal = false): string {
  if (w <= 0 || h <= 0) return "";
  if (horizontal) {
    const rr = Math.min(r, h / 2, w);
    return `M${x},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h - rr}Q${x + w},${y + h} ${x + w - rr},${y + h}H${x}Z`;
  }
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}
