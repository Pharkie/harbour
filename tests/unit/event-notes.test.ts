import { describe, expect, it } from "vitest";

import { EVENT_NOTE_AUDIENCE_LABEL, eventNoteSentLine, programmeReachable, programmeRecipients, type ProgrammePerson } from "../../src/lib/event-notes";

// The note to speakers and hosts: who it goes to, one entry per address.
// The service feeds this linked members first, then guests (services/
// event-messages.ts, `eventProgramme`); the integration test covers that half.

const member = (name: string, email: string, role: ProgrammePerson["role"] = "speaker"): ProgrammePerson => ({ name, role, email, memberId: `m-${name}` });
const guest = (name: string, email: string | null): ProgrammePerson => ({ name, role: "speaker", email, memberId: null });

describe("programmeRecipients", () => {
  it("keeps everyone with a distinct address, in the order given", () => {
    const out = programmeRecipients([member("Dana Whitfield", "dana@example.org"), member("Sam Host", "sam@example.org", "host"), guest("Ada Nkemelu", "ada@example.org")]);
    expect(out.map((p) => p.name)).toEqual(["Dana Whitfield", "Sam Host", "Ada Nkemelu"]);
  });

  it("writes to an address once, and the FIRST entry wins, so a member beats a guest with their address", () => {
    const out = programmeRecipients([member("Dana Whitfield", "dana@example.org"), guest("Dana W.", " Dana@Example.org ")]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: "Dana Whitfield", memberId: "m-Dana Whitfield", email: "dana@example.org" });
  });

  it("collapses two guests sharing an address", () => {
    const out = programmeRecipients([guest("Nadia Okoro", "nadia@example.org"), guest("N. Okoro", "NADIA@example.org")]);
    expect(out.map((p) => p.name)).toEqual(["Nadia Okoro"]);
  });

  it("leaves out anyone with no address: they are not a recipient (whether that blocks the send is the service's rule)", () => {
    const out = programmeRecipients([guest("Old Guest", null), member("Dana Whitfield", "dana@example.org"), guest("Blank Guest", "   ")]);
    expect(out.map((p) => [p.name, p.email])).toEqual([["Dana Whitfield", "dana@example.org"]]);
  });

  it("trims the address it sends to", () => {
    expect(programmeRecipients([guest("Ada", "  ada@example.org ")])[0]!.email).toBe("ada@example.org");
  });
});

describe("programmeReachable", () => {
  it("is true for any linked member, who always has an address", () => {
    expect(programmeReachable([{ memberId: "x" }], [])).toBe(true);
  });

  it("is true for a guest with an email, false for guests without", () => {
    expect(programmeReachable([], [{ email: "ada@example.org" }])).toBe(true);
    expect(programmeReachable([], [{}, { email: "" }, { email: "  " }, { email: null }])).toBe(false);
  });

  it("is false for an event that names nobody", () => {
    expect(programmeReachable([], [])).toBe(false);
  });
});

describe("the log's audience tags", () => {
  it("names both audiences, in the words the buttons use", () => {
    expect(EVENT_NOTE_AUDIENCE_LABEL).toEqual({ attendees: "Attendees", speakers: "Speakers and hosts" });
  });
});

describe("the line after a note is sent", () => {
  const people = (n: number) => (n === 1 ? "person" : "people");
  it("says how many it went to when every message went", () => {
    expect(eventNoteSentLine({ sent: 7, addressed: 7 }, people)).toBe("Sent to 7 people.");
    expect(eventNoteSentLine({ sent: 1, addressed: 1 }, people)).toBe("Sent to 1 person.");
  });
  it("says how many of the list when some did not go, or none did", () => {
    expect(eventNoteSentLine({ sent: 5, addressed: 7 }, people)).toBe("Sent to 5 of 7 people.");
    expect(eventNoteSentLine({ sent: 0, addressed: 2 }, people)).toBe("Sent to 0 of 2 people.");
    expect(eventNoteSentLine({ sent: 0, addressed: 1 }, people)).toBe("Sent to 0 of 1 person.");
  });
});
