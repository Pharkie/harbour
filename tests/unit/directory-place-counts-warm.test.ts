import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadPopulation = vi.fn(async () => []);
vi.mock("../../src/services/directory.js", () => ({ facetDirectory: () => ({ place: { inside: 0 } }), loadDirectoryPopulation: () => loadPopulation() }));
const stored = vi.fn(async (_keys: string[]) => new Set<string>());
vi.mock("../../src/services/directory-places.js", () => ({ storedPlaceKeys: (k: string[]) => stored(k), lookupPlace: async () => ({ status: "none" }) }));

import { placeCounts, warmPlaceCounts } from "../../src/services/directory-place-pages.js";

describe("the place counts are kept warm", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("counts at start, and again before the kept counts expire, so no visitor waits for it", async () => {
    warmPlaceCounts();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadPopulation).toHaveBeenCalledTimes(1);

    // A visitor inside the ten minutes is served what is kept.
    const before = await placeCounts([]);
    expect(await placeCounts([])).toBe(before);

    // A minute before expiry the counts are made again, whatever the clock of the kept ones says.
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(loadPopulation).toHaveBeenCalledTimes(2);
    expect(await placeCounts([])).not.toBe(before);

    // Calling it again does not start a second loop.
    warmPlaceCounts();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadPopulation).toHaveBeenCalledTimes(2);
  });
});
