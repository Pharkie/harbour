// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { besideSide, RecDayBlock } from "../../src/admin/record/DayBlock";

// 🛑 A SHORT EVENT'S TIME IS NEVER CUT. Two hours of an eleven-hour window is a
// bar under 50px, and "10:00–12:00" inside it read "10:00–12". Below 12ch the
// bar's container query hides the time inside and shows the same range beside
// the bar. happy-dom lays nothing out, so these pin what the browser is given:
// the full range in both places, the switch on both at the same width, and the
// side with room. The review shots on the PR show it drawn.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

// Local times, as the record passes them (`startsAtLocal`), so the test reads
// the same in any timezone.
const draw = (startsAt: string, endsAt: string) => {
  act(() => root.render(<RecDayBlock startsAt={startsAt} endsAt={endsAt} />));
  const bar = host.querySelector<HTMLElement>("[data-day-bar]");
  return {
    bar,
    inside: bar?.querySelector<HTMLElement>('[data-time="inside"]') ?? null,
    beside: bar?.querySelector<HTMLElement>('[data-time="beside"]') ?? null,
  };
};

describe("besideSide", () => {
  it("puts the time after a bar with more of the window after it", () => {
    // 10:00–12:00 in 08–19.
    expect(besideSide((2 / 11) * 100, (4 / 11) * 100)).toBe("right");
  });

  it("puts it before a bar near the end of the window", () => {
    // 19:00–20:30 in 08–21.
    expect(besideSide((11 / 13) * 100, (12.5 / 13) * 100)).toBe("left");
  });

  it("takes the side after when the two are equal", () => {
    expect(besideSide(40, 60)).toBe("right");
  });
});

describe("RecDayBlock's time on a narrow bar", () => {
  it("states a two-hour morning in full, inside and beside, the beside one after the bar", () => {
    const { bar, inside, beside } = draw("2026-12-03T10:00", "2026-12-03T12:00");
    expect(bar?.className).toContain("@container");
    expect(inside?.textContent).toBe("10:00–12:00");
    expect(beside?.textContent).toBe("10:00–12:00");
    expect(beside?.dataset.side).toBe("right");
    expect(beside?.className).toContain("left-full");
  });

  it("puts an evening's time before its bar", () => {
    const { beside } = draw("2027-02-06T19:00", "2027-02-06T20:30");
    expect(beside?.textContent).toBe("19:00–20:30");
    expect(beside?.dataset.side).toBe("left");
    expect(beside?.className).toContain("right-full");
  });

  it("still gives a screen reader the range and its length, with the bar hidden from it", () => {
    draw("2026-12-03T10:00", "2026-12-03T12:00");
    expect(host.querySelector(".sr-only")?.textContent).toBe("10:00 to 12:00, 2h");
    expect(host.querySelector("[data-day-bar]")?.closest('[aria-hidden="true"]')).not.toBeNull();
  });
});
