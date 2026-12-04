import { describe, expect, it } from "vitest";

import { onSaleLabel } from "../../src/lib/event-on-sale";

describe("the event record's On sale row", () => {
  const upcoming = { cancelled: false, status: "Upcoming" as const, published: true, bookingOpen: true, tierCount: 2 };

  it("is on sale while a place can be bought", () => {
    expect(onSaleLabel(upcoming)).toBe("On sale");
  });

  it("🛑 is not on sale once the event has started, whatever the booking switch says", () => {
    expect(onSaleLabel({ ...upcoming, status: "Past" })).toBe("Not on sale");
    // Past first: a finished event with no tiers is not on sale, not "No ticket types".
    expect(onSaleLabel({ ...upcoming, status: "Past", tierCount: 0 })).toBe("Not on sale");
  });

  it("names the other states", () => {
    expect(onSaleLabel({ ...upcoming, cancelled: true, status: "Past" })).toBe("Cancelled");
    expect(onSaleLabel({ ...upcoming, published: false })).toBe("Not on sale");
    expect(onSaleLabel({ ...upcoming, bookingOpen: false })).toBe("Not on sale");
    expect(onSaleLabel({ ...upcoming, tierCount: 0 })).toBe("No ticket types");
  });
});
