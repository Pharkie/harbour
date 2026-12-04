import type * as Format from "../../src/lib/format.js";

/**
 * Every date and number formatter in src/lib/format.ts, called over every
 * month, both sides of the clock change and the edges where a runtime could
 * spell something its own way: one string per call, keyed by the call.
 *
 * format-dates.test.ts runs this in vitest's own runtime (Node) and again
 * under Bun, which serves production, and requires the two to agree. The
 * formatters come in as an argument so both runs call the same module.
 */
export function formatBattery(f: typeof Format): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (call: string, value: unknown) => {
    out[call] = typeof value === "string" ? value : JSON.stringify(value);
  };

  for (let m = 1; m <= 12; m++) {
    const key = `2026-${String(m).padStart(2, "0")}-14`;
    const noon = new Date(`${key}T12:00:00Z`);
    // 23:30 UTC: the next London day in summer, the same one in winter.
    const late = new Date(`${key}T23:30:00Z`);
    put(`shortDayKey(${key})`, f.shortDayKey(key));
    put(`fullDayKey(${key})`, f.fullDayKey(key));
    put(`longDayKey(${key})`, f.longDayKey(key));
    put(`dayMonthKey(${key})`, f.dayMonthKey(key));
    put(`dayMonthKey(${key}, short)`, f.dayMonthKey(key, "short"));
    put(`monthYearKey(${key})`, f.monthYearKey(key));
    put(`monthYearKey(${key}, long)`, f.monthYearKey(key, "long"));
    for (const [label, at] of [["noon", noon], ["late", late]] as const) {
      put(`shortDate(${key} ${label})`, f.shortDate(at));
      put(`fullDate(${key} ${label})`, f.fullDate(at));
      put(`longDate(${key} ${label})`, f.longDate(at));
      put(`shortDateTime(${key} ${label})`, f.shortDateTime(at));
      put(`fullDateTime(${key} ${label})`, f.fullDateTime(at));
      put(`londonTime(${key} ${label})`, f.londonTime(at));
      put(`londonDayKey(${key} ${label})`, f.londonDayKey(at));
      put(`eventDateParts(${key} ${label})`, f.eventDateParts(at));
    }
    // An event over a weekend that may cross into the next month.
    const ends = new Date(noon.getTime() + 17 * 86_400_000);
    put(`eventDays(${key}, +17d)`, f.eventDays(noon, ends));
    put(`eventDays(${key}, +17d, short)`, f.eventDays(noon, ends, { short: true }));
    put(`eventWhen(${key}, +2h)`, f.eventWhen(noon, new Date(noon.getTime() + 7_200_000)));
    put(`timeRange(${key}, +2h)`, f.timeRange(noon, new Date(noon.getTime() + 7_200_000)));
    put(`dayHeading(${key}, a week on)`, f.dayHeading(noon, new Date(noon.getTime() + 7 * 86_400_000)));
    put(`cardExpiryLabel(${m}, 2027)`, f.cardExpiryLabel(m, 2027));
  }

  // The night the clocks go back, and an event spanning the year's end.
  put("timeRange(clocks back)", f.timeRange(new Date("2026-10-25T00:30:00Z"), new Date("2026-10-25T02:30:00Z")));
  put("eventDays(across the year)", f.eventDays(new Date("2026-12-31T10:00:00Z"), new Date("2027-01-01T16:00:00Z")));
  put("dayHeading(today)", f.dayHeading(new Date("2026-09-30T08:00:00Z"), new Date("2026-09-30T20:00:00Z")));
  put("dayHeading(yesterday)", f.dayHeading(new Date("2026-09-29T08:00:00Z"), new Date("2026-09-30T20:00:00Z")));
  put("shortDayKey(not a day)", f.shortDayKey("someday"));

  // Numbers: grouping and pence.
  put("pounds(3474100)", f.pounds(3_474_100));
  put("pounds(1850)", f.pounds(1_850));
  put("countOf(1204)", f.countOf(1_204, "payment"));
  return out;
}
