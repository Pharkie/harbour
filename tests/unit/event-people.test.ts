import { describe, expect, it } from "vitest";

import { cleanEventPeople } from "../../src/services/event-people.js";
import { EVENT_PERSON_ROLES, EVENT_PERSON_ROLE_LABEL, EVENT_PERSON_ROLE_OPTIONS, eventPeopleHeading, isEventPersonRole } from "../../src/lib/event-people.js";

// The vocabulary the admin picker, the public event page and the member record
// all read. It is in lib/ so there is one copy; these are the tests that one
// copy says what everybody expects it to.
describe("event person roles", () => {
  it("offers speaker and host, and nothing else", () => {
    // 🛑 PINNED DELIBERATELY. "Chair" is a committee post in this codebase
    // (lib/email-senders.ts), and adding it here would put the Society's word
    // for one thing on a page meaning another. A change to this list is a
    // decision, so it should fail a test rather than slip through.
    expect([...EVENT_PERSON_ROLES]).toEqual(["speaker", "host"]);
  });

  it("labels every role, and the options are in the same order", () => {
    for (const role of EVENT_PERSON_ROLES) expect(EVENT_PERSON_ROLE_LABEL[role]).toBeTruthy();
    expect(EVENT_PERSON_ROLE_OPTIONS.map((o) => o.value)).toEqual([...EVENT_PERSON_ROLES]);
    expect(EVENT_PERSON_ROLE_OPTIONS.map((o) => o.label)).toEqual(["Speaker", "Host"]);
  });

  it("recognises a role and refuses anything else", () => {
    expect(isEventPersonRole("speaker")).toBe(true);
    expect(isEventPersonRole("host")).toBe(true);
    expect(isEventPersonRole("chair")).toBe(false);
    expect(isEventPersonRole("")).toBe(false);
    expect(isEventPersonRole(null)).toBe(false);
    expect(isEventPersonRole(2)).toBe(false);
  });
});

describe("the heading over an event's people", () => {
  it("counts the linked people and the free-text speakers together", () => {
    expect(eventPeopleHeading(["speaker"], 0)).toBe("Speaker");
    expect(eventPeopleHeading([], 1)).toBe("Speaker");
    // One of each is two people, so the heading is plural even though neither
    // list has two in it — the bug this catches is a page saying "Speaker" over
    // a list of three.
    expect(eventPeopleHeading(["speaker"], 1)).toBe("Speakers");
    expect(eventPeopleHeading(["speaker", "host"], 0)).toBe("Speakers");
  });

  it("says Host only when everybody in the block is one", () => {
    expect(eventPeopleHeading(["host"], 0)).toBe("Host");
    expect(eventPeopleHeading(["host", "host"], 0)).toBe("Hosts");
    // A host beside a speaker is a speaker block; so is a host beside a guest,
    // because the guest is a speaker.
    expect(eventPeopleHeading(["host"], 1)).toBe("Speakers");
    expect(eventPeopleHeading(["host", "speaker"], 0)).toBe("Speakers");
  });

  it("is plural when there is nobody, which is what an empty block would say", () => {
    // The page does not render the block at all in this case; the function
    // still has to answer rather than throw.
    expect(eventPeopleHeading([], 0)).toBe("Speakers");
  });
});

// What the save path will accept off the wire. Pure, so it is tested here
// rather than against a database — the link/unlink/order behaviour it feeds is
// in tests/integration/event-people.integration.test.ts.
describe("cleanEventPeople", () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";

  it("keeps real ids in the order given, and files every one as a speaker (hosts are the Hosts list)", () => {
    expect(cleanEventPeople([{ memberId: b, role: "host" }, { memberId: a }])).toEqual([
      { memberId: b, name: "", role: "speaker" },
      { memberId: a, name: "", role: "speaker" },
    ]);
  });

  it("drops anything that is not a member id", () => {
    expect(cleanEventPeople([{ memberId: "not-a-uuid", role: "speaker" }, { memberId: 7 }, null, "x", { role: "host" }])).toEqual([]);
  });

  it("falls back to speaker for a role the enum does not have", () => {
    // 🛑 FALLS BACK RATHER THAN DROPS. An unknown role means a link somebody
    // made in the editor, and losing the person over the word is worse than
    // filing them as a speaker, which is what the picker starts them as.
    expect(cleanEventPeople([{ memberId: a, role: "chair" }])).toEqual([{ memberId: a, name: "", role: "speaker" }]);
  });

  it("keeps the first mention of a repeated member", () => {
    expect(cleanEventPeople([{ memberId: a, role: "host" }, { memberId: a, role: "speaker" }])).toEqual([{ memberId: a, name: "", role: "speaker" }]);
  });

  it("answers an empty list for anything that is not a list", () => {
    expect(cleanEventPeople(undefined)).toEqual([]);
    expect(cleanEventPeople("ada")).toEqual([]);
  });

  it("keeps every member of a long list: the limit is refused on save, never cut here", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ memberId: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}` }));
    expect(cleanEventPeople(many)).toHaveLength(120);
  });
});
