import { describe, expect, it } from "vitest";

import { supervisionDates } from "../../src/lib/registration-cycle";

// A supervision sign-off is read long after it was given, on both members'
// records. An open-ended block is what the member typed THEN; "– now" would say
// the supervision still runs, and Harbour does not know that. And every screen
// shows plain dates, never the stored "2024-06-01".
describe("supervisionDates", () => {
  it("states both dates when both were given, as plain dates", () => {
    expect(supervisionDates("2024-06-01", "2025-05-31")).toBe("1 Jun 2024 – 31 May 2025");
  });

  it("never says 'now' for an open end", () => {
    expect(supervisionDates("2025-06-01", null)).toBe("from 1 Jun 2025");
    expect(supervisionDates("2025-06-01", null)).not.toMatch(/now|present/i);
  });

  it("prints the day that was typed, whatever the clocks are doing", () => {
    // Both days the clocks change: a stored day is a day, not an instant.
    expect(supervisionDates("2025-03-30", "2025-10-26")).toBe("30 Mar 2025 – 26 Oct 2025");
  });

  it("formats each date another way when asked", () => {
    expect(supervisionDates("2024-06-01", "2025-05-31", (d) => d.slice(0, 4))).toBe("2024 – 2025");
    expect(supervisionDates("2024-06-01", null, (d) => d.slice(0, 4))).toBe("from 2024");
  });

  it("an end with no start, and nothing at all", () => {
    expect(supervisionDates(null, "2025-05-31")).toBe("to 31 May 2025");
    expect(supervisionDates(null, null)).toBeNull();
  });
});
