import { describe, expect, it } from "vitest";

import {
  EMPTY_PEOPLE_FILTERS,
  censusOf,
  isInPeople,
  matchesPeopleFilter,
  normaliseStoredFilter,
  peopleCensus,
  type FilterablePerson,
} from "../../src/lib/people-filter.js";

// ONE DEFINITION OF WHO IS IN PEOPLE. The headline, the unfiltered list and
// the Everyone view count through the same predicate, so an archived person,
// whom the list hides by default (§29), cannot make the headline one more
// than the list it sits over.
describe("who is in People", () => {
  const person = (over: Partial<FilterablePerson>): FilterablePerson => ({
    first: "A",
    last: "B",
    email: "a@example.org",
    status: "Active",
    tier: "uk",
    renewal: "Manual",
    directoryOptIn: false,
    country: null,
    nation: null,
    filingState: "member",
    freeYearStage: null,
    ...over,
  });

  // One of each kind the census names, plus the two archived cases.
  const register = [
    { person: person({ status: "Active" }), hasOpenErasure: false },
    { person: person({ status: "Pending" }), hasOpenErasure: false },
    { person: person({ status: "Former member" }), hasOpenErasure: false },
    { person: person({ status: "Non-member", tier: null, filingState: "contact" }), hasOpenErasure: false },
    { person: person({ status: "Event attendee", tier: null, filingState: "contact" }), hasOpenErasure: false },
    // Filed away: not in People.
    { person: person({ status: "Former member", filingState: "archived" }), hasOpenErasure: false },
    // Archived by an erasure request that is still open: kept in the list.
    { person: person({ status: "Former member", filingState: "archived" }), hasOpenErasure: true },
  ];

  // What the Everyone view counts: its stored filter is `{}` (migration 0043),
  // loaded the way PeopleList loads every view.
  const everyone = { ...EMPTY_PEOPLE_FILTERS, ...normaliseStoredFilter({}) };
  const listed = register.filter(({ person: p, hasOpenErasure }) => matchesPeopleFilter(p, everyone, hasOpenErasure));

  it("the headline counts exactly the people the Everyone view and the unfiltered list show", () => {
    const census = peopleCensus(register);
    expect(census.total).toBe(listed.length);
    expect(census.total).toBe(register.length - 1);
    expect(register.filter(({ person: p, hasOpenErasure }) => isInPeople(p, hasOpenErasure))).toEqual(listed);
  });

  it("the headline's parts add up to its total", () => {
    const c = peopleCensus(register);
    expect(c).toEqual({ total: 6, current: 2, former: 1, archived: 1, noMembership: 2 });
    expect(c.current + c.former + c.archived + c.noMembership).toBe(c.total);
  });

  it("an archived person is out of the count until an erasure request holds them in the list", () => {
    const filedAway = person({ status: "Former member", filingState: "archived" });
    expect(isInPeople(filedAway)).toBe(false);
    expect(isInPeople(filedAway, true)).toBe(true);
    expect(peopleCensus([{ person: filedAway, hasOpenErasure: false }]).total).toBe(0);
  });
});

// THE HEADING FOLLOWS THE VIEW: the number staff read to know
// how many they are about to act on is the count of the people the view lists.
describe("the People heading under a view", () => {
  const p = (status: FilterablePerson["status"], over: Partial<FilterablePerson> = {}): FilterablePerson => ({
    first: "A", last: "B", email: "a@example.org", status, tier: "uk", renewal: "Manual", directoryOptIn: false,
    country: null, nation: null, filingState: "member", freeYearStage: null, ...over,
  });
  const register = [p("Active"), p("Active"), p("Pending"), p("Former member"), p("Non-member", { tier: null, filingState: "contact" })];
  // The shipped Active members view (migration 0043).
  const activeMembers = { ...EMPTY_PEOPLE_FILTERS, ...normaliseStoredFilter({ categories: ["member"], status: "Active" }) };

  it("counts the people the view lists, not everyone", () => {
    const listed = register.filter((m) => matchesPeopleFilter(m, activeMembers, false));
    expect(censusOf(listed)).toEqual({ total: 2, current: 2, former: 0, archived: 0, noMembership: 0 });
    expect(peopleCensus(register.map((person) => ({ person, hasOpenErasure: false }))).total).toBe(4 + 1);
  });

  it("'current' includes a Pending member whom the Active members view leaves out", () => {
    const everyone = peopleCensus(register.map((person) => ({ person, hasOpenErasure: false })));
    const listed = register.filter((m) => matchesPeopleFilter(m, activeMembers, false));
    expect(everyone.current - censusOf(listed).total).toBe(1);
  });
});
