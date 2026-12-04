import { describe, expect, it } from "vitest";

import { EMPTY_PEOPLE_FILTERS, filterIsHandled, matchesPeopleFilter, NO, spokeAtLabel, YES, type FilterablePerson } from "../../src/lib/people-filter.js";

// The four person facets, derived from the record rather than hand-set. The
// predicate is shared by the People list, its counts, the
// saved-view counts and every campaign audience, so its edges are the edges of
// who gets mailed.
describe("the People predicate's person facets", () => {
  const person = (over: Partial<FilterablePerson>): FilterablePerson => ({
    first: "A",
    last: "B",
    email: "a@example.org",
    status: "Non-member",
    tier: null,
    renewal: "Manual",
    directoryOptIn: false,
    country: null,
    nation: null,
    filingState: "contact",
    freeYearStage: null,
    spokeAt: [],
    donatedYears: [],
    onCommittee: false,
    newsletter: false,
    ...over,
  });
  const f = (over: Partial<typeof EMPTY_PEOPLE_FILTERS>) => ({ ...EMPTY_PEOPLE_FILTERS, ...over });

  it("Spoke at: any ticked event, OR within the group", () => {
    const speaker = person({ spokeAt: ["ev-1", "ev-2"] });
    expect(matchesPeopleFilter(speaker, f({ spokeAt: ["ev-2"] }))).toBe(true);
    expect(matchesPeopleFilter(speaker, f({ spokeAt: ["ev-3", "ev-1"] }))).toBe(true);
    expect(matchesPeopleFilter(speaker, f({ spokeAt: ["ev-3"] }))).toBe(false);
    expect(matchesPeopleFilter(person({}), f({ spokeAt: ["ev-1"] }))).toBe(false);
  });

  it("Donated: any ticked year", () => {
    const donor = person({ donatedYears: ["2025", "2023"] });
    expect(matchesPeopleFilter(donor, f({ donated: ["2023"] }))).toBe(true);
    expect(matchesPeopleFilter(donor, f({ donated: ["2024"] }))).toBe(false);
  });

  it("On the committee and Newsletter subscriber: Yes, No, or both", () => {
    const chair = person({ onCommittee: true, newsletter: true });
    const other = person({ onCommittee: false, newsletter: false });
    expect(matchesPeopleFilter(chair, f({ committee: [YES] }))).toBe(true);
    expect(matchesPeopleFilter(other, f({ committee: [YES] }))).toBe(false);
    expect(matchesPeopleFilter(other, f({ committee: [NO] }))).toBe(true);
    expect(matchesPeopleFilter(chair, f({ committee: [YES, NO] }))).toBe(true);
    expect(matchesPeopleFilter(chair, f({ newsletter: [NO] }))).toBe(false);
    expect(matchesPeopleFilter(other, f({ newsletter: [NO] }))).toBe(true);
  });

  it("fails CLOSED for a caller that did not carry a fact: neither Yes nor No matches", () => {
    const bare: FilterablePerson = { first: "A", last: "B", email: null, status: "Non-member", tier: null, renewal: "Manual", directoryOptIn: false, country: null, nation: null, filingState: null, freeYearStage: null };
    expect(matchesPeopleFilter(bare, f({}))).toBe(true);
    expect(matchesPeopleFilter(bare, f({ committee: [YES] }))).toBe(false);
    expect(matchesPeopleFilter(bare, f({ committee: [NO] }))).toBe(false);
    expect(matchesPeopleFilter(bare, f({ newsletter: [NO] }))).toBe(false);
    expect(matchesPeopleFilter(bare, f({ spokeAt: ["ev-1"] }))).toBe(false);
    expect(matchesPeopleFilter(bare, f({ donated: ["2025"] }))).toBe(false);
  });

  it("a retired tag value in Category matches nobody, rather than everybody", () => {
    expect(matchesPeopleFilter(person({}), f({ categories: ["press"] }))).toBe(false);
    expect(matchesPeopleFilter(person({}), f({ categories: ["non_member", "press"] }))).toBe(true);
  });

  it("a stored filter naming the four facets is one the audience builder understands", () => {
    expect(filterIsHandled({ spokeAt: ["x"], donated: ["2025"], committee: [YES], newsletter: [NO] })).toBe(true);
    // A key it does not know is refused as an audience, never resolved without it.
    expect(filterIsHandled({ tags: ["press"] } as never)).toBe(false);
  });
});

describe("spokeAtLabel", () => {
  it("adds the year, so two annual conferences stay two", () => {
    expect(spokeAtLabel("Annual Conference", "2024-11-16T10:00:00Z")).toBe("Annual Conference (2024)");
  });
  it("does not repeat a year the title already carries", () => {
    expect(spokeAtLabel("Annual Conference 2026", "2026-11-14T10:00:00Z")).toBe("Annual Conference 2026");
  });
});
