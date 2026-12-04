import { describe, expect, it } from "vitest";

import { byCountDesc, FACET_LIMIT, facetGroupRenders, facetOptionMatches, facetSearch, facetView, liveFacetOptions } from "../../src/lib/facets.js";

// The shared facet-rail logic, used by both the public FacetGroup.astro and the
// admin FacetGroup. Pins the long-list cap and the ticked-past-cut rule that the
// two renderers depend on.
const opt = (value: string, count: number, selected = false) => ({ value, label: value, count, selected });

describe("liveFacetOptions", () => {
  it("drops zero-count options that aren't ticked, keeps ticked ones", () => {
    const live = liveFacetOptions([opt("a", 3), opt("b", 0), opt("c", 0, true)]);
    expect(live.map((o) => o.value)).toEqual(["a", "c"]);
  });
});

describe("facetView", () => {
  it("shows everything when at or under the cap", () => {
    const items = Array.from({ length: FACET_LIMIT }, (_, i) => opt(`o${i}`, 1));
    const { visible, hidden } = facetView(items);
    expect(visible).toHaveLength(FACET_LIMIT);
    expect(hidden).toHaveLength(0);
  });

  it("caps at FACET_LIMIT and hides the rest", () => {
    const items = Array.from({ length: FACET_LIMIT + 3 }, (_, i) => opt(`o${i}`, 1));
    const { visible, hidden } = facetView(items);
    expect(visible).toHaveLength(FACET_LIMIT);
    expect(hidden).toHaveLength(3);
  });

  it("keeps a ticked option past the cut visible (never hidden)", () => {
    const items = Array.from({ length: FACET_LIMIT + 3 }, (_, i) => opt(`o${i}`, 1, i === FACET_LIMIT + 1));
    const { visible, hidden } = facetView(items);
    expect(visible).toHaveLength(FACET_LIMIT + 1); // the head plus the ticked overflow option
    expect(visible.some((o) => o.value === `o${FACET_LIMIT + 1}`)).toBe(true);
    expect(hidden).toHaveLength(2);
  });

  it("shows everything when open, with nothing hidden", () => {
    const items = Array.from({ length: FACET_LIMIT + 5 }, (_, i) => opt(`o${i}`, 1));
    const { visible, hidden } = facetView(items, { open: true });
    expect(visible).toHaveLength(FACET_LIMIT + 5);
    expect(hidden).toHaveLength(0);
  });

  // The default is what the admin rails, the journal rail and the profile form's
  // checkbox groups take: ten visible, an expander for any overflow at all. The
  // public directory overrides both, so these pin that the DEFAULT hasn't moved.
  it("defaults to FACET_LIMIT and an expander for a single overflow option", () => {
    const items = Array.from({ length: FACET_LIMIT + 1 }, (_, i) => opt(`o${i}`, 1));
    const { visible, hidden } = facetView(items);
    expect(visible).toHaveLength(FACET_LIMIT);
    expect(hidden).toHaveLength(1);
  });

  describe("per-instance limit", () => {
    it("caps at the caller's limit rather than FACET_LIMIT", () => {
      const items = Array.from({ length: 9 }, (_, i) => opt(`o${i}`, 1));
      const { visible, hidden } = facetView(items, { limit: 3 });
      expect(visible.map((o) => o.value)).toEqual(["o0", "o1", "o2"]);
      expect(hidden).toHaveLength(6);
    });

    it("still keeps a ticked option past a smaller cut visible", () => {
      const items = Array.from({ length: 9 }, (_, i) => opt(`o${i}`, 1, i === 7));
      const { visible, hidden } = facetView(items, { limit: 3 });
      expect(visible.map((o) => o.value)).toEqual(["o0", "o1", "o2", "o7"]);
      expect(hidden.some((o) => o.value === "o7")).toBe(false);
    });
  });

  describe("minHidden — the expander has to earn its row", () => {
    it("shows every option when the expander would hide fewer than minHidden", () => {
      // Five options at a limit of three: an expander would read "More (2)" and
      // cost the reader a click to reveal two rows it displaced one row to hide.
      const items = Array.from({ length: 5 }, (_, i) => opt(`o${i}`, 1));
      const { visible, hidden } = facetView(items, { limit: 3, minHidden: 3 });
      expect(visible).toHaveLength(5);
      expect(hidden).toHaveLength(0);
    });

    it("renders the expander once it would hide minHidden options", () => {
      const items = Array.from({ length: 6 }, (_, i) => opt(`o${i}`, 1));
      const { visible, hidden } = facetView(items, { limit: 3, minHidden: 3 });
      expect(visible).toHaveLength(3);
      expect(hidden).toHaveLength(3);
    });

    it("measures minHidden AFTER ticked overflow options are pulled back up", () => {
      // Six options, three past the cut ticked → only two would actually hide,
      // so the group opens out rather than offering a "More (2)".
      const items = Array.from({ length: 8 }, (_, i) => opt(`o${i}`, 1, i >= 3 && i <= 5));
      const { visible, hidden } = facetView(items, { limit: 3, minHidden: 3 });
      expect(visible).toHaveLength(8);
      expect(hidden).toHaveLength(0);
    });
  });
});

describe("byCountDesc", () => {
  it("orders by member count, most numerous first", () => {
    // The Fees rail's real shape (docs/facets.md): the derived roll-up leads,
    // and code order (Sliding scale 73 above Low-cost places 78) does not.
    const items = [opt("Offers concessions", 308), opt("Sliding scale", 73), opt("Low-cost places", 78), opt("Trainee rate", 78)];
    expect([...items].sort(byCountDesc).map((o) => o.value)).toEqual([
      "Offers concessions",
      "Low-cost places",
      "Trainee rate",
      "Sliding scale",
    ]);
  });

  it("breaks a tie alphabetically, so equal counts render in a stable order", () => {
    const items = [opt("Zebra", 5), opt("Apple", 5), opt("Mango", 5)];
    expect([...items].sort(byCountDesc).map((o) => o.value)).toEqual(["Apple", "Mango", "Zebra"]);
  });

  it("sorts the whole list before the cap, so the tail behind More stays ordered", () => {
    const items = [opt("a", 1), opt("b", 9), opt("c", 4), opt("d", 7), opt("e", 2), opt("f", 6)];
    const { visible, hidden } = facetView([...items].sort(byCountDesc), { limit: 3, minHidden: 3 });
    expect(visible.map((o) => o.count)).toEqual([9, 7, 6]);
    expect(hidden.map((o) => o.count)).toEqual([4, 2, 1]);
  });
});

describe("facetGroupRenders — whether a group appears at all", () => {
  it("hides a group with one usable option, because there is nothing to choose between", () => {
    expect(facetGroupRenders([opt("a", 4), opt("b", 0)])).toBe(false);
  });

  it("shows a group with two", () => {
    expect(facetGroupRenders([opt("a", 4), opt("b", 1)])).toBe(true);
  });

  it("counts a TICKED zero-count option as usable, so a selection is never orphaned", () => {
    // liveFacetOptions keeps it; without that the group could vanish around a
    // tick the reader then has no way to remove.
    expect(facetGroupRenders([opt("a", 4), opt("b", 0, true)])).toBe(true);
  });

  // People: Category "member" ticked beside an Attended tick. Every
  // attendee is a member, so Event attendee and Non-member count nought, the
  // tick is the group's one live option, and the ≤1 rule would take the group
  // off the rail while the list stays members only.
  it("shows a group whose only live option is ticked, so the tick can still be cleared", () => {
    expect(facetGroupRenders([opt("member", 12, true), opt("event_attendee", 0), opt("non_member", 0)])).toBe(true);
  });

  // 🛑 THE WORK-QUEUE EXEMPTION. People's Applications group — "Awaiting email
  // confirmation" / "Awaiting approval" — is the membership secretary's queue,
  // and on the real membership one applicant means exactly one live option. The
  // ≤1 rule would hide the whole group, making the queue invisible on the
  // screen built for it, and hardest to find precisely when it is shortest.
  it("shows a work queue with ONE waiting item, which the general rule would hide", () => {
    const oneApplicant = [opt("awaiting_email", 1), opt("awaiting_approval", 0)];
    expect(facetGroupRenders(oneApplicant), "the ordinary rule hides it — this is the bug").toBe(false);
    expect(facetGroupRenders(oneApplicant, { workQueue: true }), "a work queue renders on one").toBe(true);
  });

  it("still hides an EMPTY work queue, because nought is the honest 'nothing waiting'", () => {
    // A control reading zero is a control that has to be explained. The
    // exemption is about one being interesting, not about the group being
    // permanent.
    expect(facetGroupRenders([opt("awaiting_email", 0), opt("awaiting_approval", 0)], { workQueue: true })).toBe(false);
  });

  it("is the same answer the ordinary rule gives once a queue has two", () => {
    const two = [opt("awaiting_email", 2), opt("awaiting_approval", 3)];
    expect(facetGroupRenders(two)).toBe(true);
    expect(facetGroupRenders(two, { workQueue: true })).toBe(true);
  });
});

describe("facetSearch", () => {
  const events = [opt("Spring lecture (2025)", 4), opt("Annual Conference 2024", 9), opt("Émigré voices (2023)", 2), opt("Deleted event", 0, true)];

  it("keeps the options holding every word typed, in any order, ignoring case and accents", () => {
    expect(facetOptionMatches("Spring lecture (2025)", "2025 SPRING")).toBe(true);
    expect(facetOptionMatches("Spring lecture (2025)", "spring 2024")).toBe(false);
    expect(facetSearch(events, "emigre").map((o) => o.value)).toEqual(["Émigré voices (2023)", "Deleted event"]);
  });

  it("keeps a ticked option that does not match, so it can still be cleared", () => {
    expect(facetSearch(events, "conference").map((o) => o.value)).toEqual(["Annual Conference 2024", "Deleted event"]);
  });

  it("leaves the list alone for a blank search", () => {
    expect(facetSearch(events, "   ")).toEqual(events);
  });
});
