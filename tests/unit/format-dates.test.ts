import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as format from "../../src/lib/format.js";
import {
  cardExpiryLabel,
  dayMonthKey,
  eventDateParts,
  eventDays,
  eventDaysInWords,
  fullDate,
  fullDateTime,
  fullDayKey,
  longDate,
  longDayKey,
  monthYearKey,
  shortDate,
  shortDateTime,
  shortDayKey,
} from "../../src/lib/format.js";
import { formatBattery } from "./format-battery.js";

// 🛑 THE SAME STRING IN EVERY RUNTIME. Production runs on Bun, whose ICU
// abbreviates September "Sep"; vitest runs on Node, whose ICU says "Sept", as
// the browsers do. A formatter that asks `Intl` for a month's name passes here
// and prints the other word on the beta. So the words are pinned for every
// month, and the whole of format.ts is run again under Bun and compared.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The 14th of each month in 2026: its key, its short and long names, and its weekday. */
const MONTHS = [
  ["2026-01-14", "Jan", "January", "Wed"],
  ["2026-02-14", "Feb", "February", "Sat"],
  ["2026-03-14", "Mar", "March", "Sat"],
  ["2026-04-14", "Apr", "April", "Tue"],
  ["2026-05-14", "May", "May", "Thu"],
  ["2026-06-14", "Jun", "June", "Sun"],
  ["2026-07-14", "Jul", "July", "Tue"],
  ["2026-08-14", "Aug", "August", "Fri"],
  ["2026-09-14", "Sept", "September", "Mon"],
  ["2026-10-14", "Oct", "October", "Wed"],
  ["2026-11-14", "Nov", "November", "Sat"],
  ["2026-12-14", "Dec", "December", "Mon"],
] as const;

describe.each(MONTHS)("the words for %s", (key, mon, month, dow) => {
  const noon = new Date(`${key}T12:00:00Z`);

  it("are the same for a stored day and for an instant on it", () => {
    expect(shortDayKey(key)).toBe(`14 ${mon} 2026`);
    expect(shortDate(noon)).toBe(`14 ${mon} 2026`);
    expect(fullDayKey(key)).toBe(`${dow} 14 ${mon} 2026`);
    expect(fullDate(noon)).toBe(`${dow} 14 ${mon} 2026`);
    expect(longDayKey(key)).toBe(`14 ${month} 2026`);
    expect(longDate(noon)).toBe(`14 ${month} 2026`);
    expect(eventDateParts(noon)).toEqual({ dow, day: "14", mon, year: "2026" });
  });

  it("are the same without the year or without the day", () => {
    expect(dayMonthKey(key)).toBe(`14 ${month}`);
    expect(dayMonthKey(key, "short")).toBe(`14 ${mon}`);
    expect(monthYearKey(key)).toBe(`${mon} 2026`);
    expect(monthYearKey(key, "long")).toBe(`${month} 2026`);
    expect(cardExpiryLabel(Number(key.slice(5, 7)), 2027)).toBe(`${month} 2027`);
  });
});

describe("September and the time", () => {
  it("is Sept, and a time follows a date after a comma", () => {
    expect(shortDayKey("2026-09-30")).toBe("30 Sept 2026");
    const at = new Date("2026-09-03T13:05:00Z"); // 14:05 BST
    expect(shortDateTime(at)).toBe("3 Sept 2026, 14:05");
    expect(fullDateTime(at)).toBe("Thu 3 Sept 2026, 14:05");
    expect(eventDays(new Date("2026-08-29T09:00:00Z"), new Date("2026-09-01T16:00:00Z"))).toBe("Sat 29 Aug – Tue 1 Sept 2026");
    expect(eventDaysInWords(new Date("2026-08-29T09:00:00Z"), new Date("2026-09-01T16:00:00Z"))).toBe("Saturday 29 August – Tuesday 1 September 2026");
    expect(eventDaysInWords(new Date("2026-11-15T10:00:00Z"), null)).toBe("Sunday 15 November 2026");
  });

  it("names a key that is not a day by the key, not by 'Invalid Date'", () => {
    expect(shortDayKey("someday")).toBe("someday");
    expect(monthYearKey("")).toBe("");
  });
});

describe("format.ts under Bun", () => {
  it("prints exactly what it prints here", () => {
    const script = [
      'import * as f from "./src/lib/format.ts";',
      'import { formatBattery } from "./tests/unit/format-battery.ts";',
      "process.stdout.write(JSON.stringify(formatBattery(f)));",
    ].join("\n");
    // `env` explicitly: Bun as a child does not inherit an assigned process.env
    // (pdf-determinism.test.ts has the story).
    const underBun = JSON.parse(execFileSync("bun", ["-e", script], { cwd: ROOT, encoding: "utf8", env: process.env })) as Record<string, string>;
    expect(underBun).toEqual(formatBattery(format));
  });
});

describe("dates outside format.ts", () => {
  // A month or weekday NAME asked of `Intl` is a word the runtime's ICU
  // chooses, and `dateStyle`/`timeStyle` choose the joiner too. Numbers are
  // safe; names come from format.ts.
  const NAMED = /\b(?:month|weekday)\s*:\s*["'](?:short|long|narrow)["']|\b(?:dateStyle|timeStyle)\b/;

  it("never asks Intl for a month or weekday name", () => {
    const src = join(ROOT, "src");
    const offenders = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(?:ts|tsx|astro)$/.test(file) && file !== join("lib", "format.ts"))
      .flatMap((file) =>
        readFileSync(join(src, file), "utf8")
          .split("\n")
          .flatMap((line, i) => (NAMED.test(line) ? [`src/${file}:${i + 1}: ${line.trim()}`] : [])),
      );
    expect(offenders, "use a formatter from src/lib/format.ts").toEqual([]);
  });
});
