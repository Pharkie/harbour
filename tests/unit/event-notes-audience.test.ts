import { describe, expect, it } from "vitest";

import { audienceCounts, audienceLine, everyoneAtEvent } from "../../src/lib/event-notes";

const P = (name: string, role: "speaker" | "host", email: string | null, memberId: string | null = null) => ({ name, role, email, memberId });

describe("everyoneAtEvent", () => {
  it("puts booked first, then the programme, then the hosts, one entry per address", () => {
    const out = everyoneAtEvent({
      booked: [{ id: "b1", email: "Bea@example.org" }],
      programme: [P("Sam", "speaker", "sam@example.org", "s1"), P("Bea", "speaker", " bea@EXAMPLE.org ", "b1"), P("Hal", "host", "hal@example.org", "h1"), P("No email", "speaker", null)],
      hosts: [
        { id: "h1", email: "hal@example.org" },
        { id: "o1", email: "orla@example.org" },
      ],
    });
    expect(out.map((e) => [e.email, e.kind])).toEqual([
      ["Bea@example.org", "booked"],
      ["sam@example.org", "speaker"],
      ["hal@example.org", "host"],
      ["orla@example.org", "host"],
    ]);
  });

  it("keeps a guest speaker, who has no record, as an entry with no id", () => {
    const out = everyoneAtEvent({ booked: [], programme: [P("Gus", "speaker", "gus@example.org")], hosts: [] });
    expect(out).toEqual([{ id: null, email: "gus@example.org", kind: "speaker" }]);
  });
});

describe("audienceLine", () => {
  it("counts by kind, leaving out a kind nobody is", () => {
    expect(audienceLine({ total: 24, booked: 20, speakers: 3, hosts: 1 })).toBe("24 people: 20 booked, 3 speakers, 1 host");
    expect(audienceLine({ total: 1, booked: 0, speakers: 1, hosts: 0 })).toBe("1 person: 1 speaker");
    expect(audienceLine({ total: 0, booked: 0, speakers: 0, hosts: 0 })).toBe("Nobody to email yet");
  });

  it("is what audienceCounts adds up", () => {
    const entries = everyoneAtEvent({ booked: [{ id: "b", email: "b@example.com" }], programme: [P("S", "speaker", "s@example.com", "s")], hosts: [{ id: "h", email: "h@example.com" }] });
    expect(audienceLine(audienceCounts(entries))).toBe("3 people: 1 booked, 1 speaker, 1 host");
  });
});
