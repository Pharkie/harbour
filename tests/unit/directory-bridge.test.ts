import { describe, expect, it, vi } from "vitest";

import {
  DIRECTORY_EVENTS,
  LEGS,
  emitDirectory,
  onDirectory,
  type DirectoryEventDetail,
  type DirectoryEventName,
} from "../../src/lib/directory-bridge.js";

// The bridge between the server-rendered list and the React map. These run
// against a plain EventTarget rather than a DOM, which is the reason emit/on
// take an injectable bus: the contract is testable without either half.
//
// What this module prevents: event names typed out as string literals at
// both ends, payload shapes living only in a cast at each listener, and a
// missing leg nobody can see — a pin hover that highlights the row in the
// admin and does nothing on the public page.

const bus = () => new EventTarget();

describe("the legs are all declared", () => {
  it("lists every event exactly once, with a direction", () => {
    const names = LEGS.map((l) => l.name).sort();
    const declared = Object.values(DIRECTORY_EVENTS).sort();
    expect(names).toEqual(declared);
    expect(new Set(names).size).toBe(names.length); // no duplicates
    for (const leg of LEGS) {
      expect(["map", "list"]).toContain(leg.from);
      expect(typeof leg.sticky, `${leg.name} has to say whether a late listener is handed its last payload`).toBe("boolean");
    }
  });

  it("keeps the map's reports of how things are, and no gesture", () => {
    // Who can be pinned, what is in view, which pin is chosen: a list that
    // starts listening after the map sent these is wrong until the map sends
    // another, which may be never. A hover, a pin click or "Show all" means
    // nothing once it has passed, and a replayed `select` or `pinHover` would
    // scroll the list to a row nobody is pointing at.
    const sticky = LEGS.filter((l) => l.sticky).map((l) => l.name).sort();
    expect(sticky).toEqual([DIRECTORY_EVENTS.clusterSelect, DIRECTORY_EVENTS.inView, DIRECTORY_EVENTS.mapped].sort());
  });

  it("names every event under one prefix, so they're greppable as a set", () => {
    for (const name of Object.values(DIRECTORY_EVENTS)) expect(name).toMatch(/^directory:/);
  });

  it("keeps the four legs that existed, the three that were missing, and the results swap", () => {
    // `select` makes the server-rendered list scroll to the person a pin click
    // selects. `clusterSelect`/`clusterClear` are the touch half of `pinHover` —
    // a phone has no hover, so the gesture that asks "who is in that pin" is a
    // tap, and the answer has to come back.
    expect(Object.keys(DIRECTORY_EVENTS).sort()).toEqual([
      "clusterClear",
      "clusterSelect",
      "hover",
      "inView",
      "mapped",
      "pinHover",
      "results",
      "select",
    ]);
  });

  it("sends the cluster legs in opposite directions", () => {
    // The pair only prevents the two halves disagreeing if the answer travels
    // back. A `clusterClear` also declared `from: "map"` would type-check and
    // leave "Show all" clearing the page while the map's sheet kept the pin.
    const from = (name: string) => LEGS.find((l) => l.name === name)?.from;
    expect(from(DIRECTORY_EVENTS.clusterSelect)).toBe("map");
    expect(from(DIRECTORY_EVENTS.clusterClear)).toBe("list");
  });
});

describe("emit → on", () => {
  it("carries each payload through unchanged", () => {
    const cases: { [K in DirectoryEventName]: DirectoryEventDetail[K] } = {
      [DIRECTORY_EVENTS.hover]: { id: "m1" },
      [DIRECTORY_EVENTS.pinHover]: { ids: null },
      [DIRECTORY_EVENTS.select]: { id: "m2" },
      [DIRECTORY_EVENTS.clusterSelect]: { ids: ["m1", "m2"], label: "London N1" },
      [DIRECTORY_EVENTS.clusterClear]: {},
      [DIRECTORY_EVENTS.inView]: { ids: ["a", "b"] },
      [DIRECTORY_EVENTS.mapped]: { ids: ["a"] },
      [DIRECTORY_EVENTS.results]: { members: [], center: { lat: 51.5, lng: -0.1 }, fitBox: null, origin: { lat: 51.5, lng: -0.1, label: "SW1A 2AA" } },
    };
    for (const [name, detail] of Object.entries(cases)) {
      const b = bus();
      const seen = vi.fn();
      onDirectory(name as DirectoryEventName, seen, b);
      emitDirectory(name as DirectoryEventName, detail as never, b);
      expect(seen, name).toHaveBeenCalledWith(detail);
    }
  });

  it("keeps null distinct from absent for inView — null means 'no constraint'", () => {
    const b = bus();
    const seen = vi.fn();
    onDirectory(DIRECTORY_EVENTS.inView, seen, b);
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: null }, b);
    expect(seen).toHaveBeenCalledWith({ ids: null });
  });

  it("doesn't deliver one leg's payload to another leg's listener", () => {
    const b = bus();
    const onHover = vi.fn();
    const onSelect = vi.fn();
    onDirectory(DIRECTORY_EVENTS.hover, onHover, b);
    onDirectory(DIRECTORY_EVENTS.select, onSelect, b);
    emitDirectory(DIRECTORY_EVENTS.select, { id: "m1" }, b);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onHover).not.toHaveBeenCalled();
  });

  it("delivers to every listener on a leg", () => {
    const b = bus();
    const a = vi.fn();
    const c = vi.fn();
    onDirectory(DIRECTORY_EVENTS.mapped, a, b);
    onDirectory(DIRECTORY_EVENTS.mapped, c, b);
    emitDirectory(DIRECTORY_EVENTS.mapped, { ids: ["x"] }, b);
    expect(a).toHaveBeenCalledTimes(1);
    expect(c).toHaveBeenCalledTimes(1);
  });
});

describe("unsubscribing", () => {
  it("returns a working unsubscribe, so an effect can just return it", () => {
    // A matching removeEventListener hand-written at each site leaks a listener
    // on a mistyped name, and nothing says so.
    const b = bus();
    const seen = vi.fn();
    const off = onDirectory(DIRECTORY_EVENTS.hover, seen, b);
    emitDirectory(DIRECTORY_EVENTS.hover, { id: "m1" }, b);
    off();
    emitDirectory(DIRECTORY_EVENTS.hover, { id: "m2" }, b);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith({ id: "m1" });
  });

  it("unsubscribing twice is harmless", () => {
    const b = bus();
    const off = onDirectory(DIRECTORY_EVENTS.hover, vi.fn(), b);
    off();
    expect(() => off()).not.toThrow();
  });
});

// 🛑 THE DEFECT THESE EXIST FOR. The island hydrates above ~500 rows of HTML and
// reports as soon as it has; the page's script runs only once the whole document
// is parsed. On a slow load the reports go out before anyone is listening, and
// without the kept report the list would ignore the map for the whole visit
// (#781).
describe("a listener that arrives late", () => {
  it("is handed the last report on a sticky leg, before onDirectory returns", () => {
    const b = bus();
    emitDirectory(DIRECTORY_EVENTS.mapped, { ids: ["a"] }, b);
    emitDirectory(DIRECTORY_EVENTS.mapped, { ids: ["a", "b"] }, b);
    const seen = vi.fn();
    onDirectory(DIRECTORY_EVENTS.mapped, seen, b);
    expect(seen.mock.calls).toEqual([[{ ids: ["a", "b"] }]]);
  });

  it("then hears every later report in order, never the older one after a newer", () => {
    const b = bus();
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: ["a"] }, b);
    const seen = vi.fn();
    onDirectory(DIRECTORY_EVENTS.inView, seen, b);
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: ["b"] }, b);
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: null }, b);
    expect(seen.mock.calls).toEqual([[{ ids: ["a"] }], [{ ids: ["b"] }], [{ ids: null }]]);
  });

  it("gets the report being delivered when it subscribes during that delivery, not the one before", () => {
    // A listener added mid-dispatch is not called for that event (the DOM's
    // rule, and Node's). If the report were kept only AFTER dispatch, this one
    // would be handed the previous report and then miss the current one.
    const b = bus();
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: ["old"] }, b);
    const late = vi.fn();
    let subscribed = false;
    onDirectory(
      DIRECTORY_EVENTS.inView,
      ({ ids }) => {
        if (ids?.[0] === "new" && !subscribed) {
          subscribed = true;
          onDirectory(DIRECTORY_EVENTS.inView, late, b);
        }
      },
      b,
    );
    emitDirectory(DIRECTORY_EVENTS.inView, { ids: ["new"] }, b);
    expect(late.mock.calls).toEqual([[{ ids: ["new"] }]]);
  });

  it("gets nothing on a leg that is a gesture", () => {
    const gestures: { [K in DirectoryEventName]?: DirectoryEventDetail[K] } = {
      [DIRECTORY_EVENTS.hover]: { id: "m1" },
      [DIRECTORY_EVENTS.pinHover]: { ids: ["m1"] },
      [DIRECTORY_EVENTS.select]: { id: "m1" },
      [DIRECTORY_EVENTS.clusterClear]: {},
    };
    for (const [name, detail] of Object.entries(gestures)) {
      const b = bus();
      emitDirectory(name as DirectoryEventName, detail as never, b);
      const seen = vi.fn();
      onDirectory(name as DirectoryEventName, seen, b);
      expect(seen, name).not.toHaveBeenCalled();
    }
  });

  it("gets nothing before anything was sent", () => {
    const seen = vi.fn();
    onDirectory(DIRECTORY_EVENTS.mapped, seen, bus());
    expect(seen).not.toHaveBeenCalled();
  });

  it("hears only its own bus's reports", () => {
    const one = bus();
    emitDirectory(DIRECTORY_EVENTS.clusterSelect, { ids: ["m1"], label: null }, one);
    const seen = vi.fn();
    onDirectory(DIRECTORY_EVENTS.clusterSelect, seen, bus());
    expect(seen).not.toHaveBeenCalled();
  });

  it("is handed the report by a second copy of this module", async () => {
    // The island and the page are separate bundles. Whether they share one copy
    // of this module is the bundler's choice, so the memory lives on the bus.
    const b = bus();
    emitDirectory(DIRECTORY_EVENTS.mapped, { ids: ["a"] }, b);
    vi.resetModules();
    const second = await import("../../src/lib/directory-bridge.js");
    expect(second.onDirectory, "resetModules has to give a second copy, or this proves nothing").not.toBe(onDirectory);
    const seen = vi.fn();
    second.onDirectory(second.DIRECTORY_EVENTS.mapped, seen, b);
    expect(seen).toHaveBeenCalledWith({ ids: ["a"] });
  });
});
