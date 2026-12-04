import { describe, expect, it } from "vitest";

import { deriveEnded, derivePersonStatus, isLiveMembership, isPaidThrough } from "../../src/lib/member-status.js";
import { deriveStatus, listMembers, MEMBER_UPDATE_ACCESS, ServiceError, updateMember } from "../../src/services/members.js";

// Authorization is enforced in the service layer (not just at the REST edge),
// so the in-process SSR path can't bypass it. These tests pin that contract;
// they never reach the database — assertAdmin throws first.
describe("members service — authorization", () => {
  it("rejects an anonymous actor", async () => {
    await expect(listMembers(null)).rejects.toBeInstanceOf(ServiceError);
  });

  it("rejects a non-admin member", async () => {
    await expect(listMembers({ role: "member" })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("deriveStatus (Active / Former member / Pending)", () => {
  it("active is a member", () => {
    expect(deriveStatus("active")).toBe("Active");
  });

  it("lapsed and cancelled are both Former member (ex-members, not members)", () => {
    expect(deriveStatus("lapsed")).toBe("Former member");
    expect(deriveStatus("cancelled")).toBe("Former member");
  });

  it("pending is a started-but-unpaid join", () => {
    expect(deriveStatus("pending")).toBe("Pending");
  });

  // A person record for somebody who never joined said "Former member": a null
  // fell through to the lapsed line. The record's island still asks this for a
  // role that may read "member or not" and nothing more (MemberDetail).
  it("no membership at all is a Non-member, never a Former member", () => {
    expect(deriveStatus(null)).toBe("Non-member");
    expect(deriveStatus(null)).toBe(derivePersonStatus({ membershipStatus: null, hasTicket: false }));
  });
});

describe("deriveEnded (HOW a membership ended — the second fact)", () => {
  // Status says what somebody IS; this says how they got there. Splitting them
  // is what lets every export spell Status one way without losing the
  // distinction the People list filters on.
  it("distinguishes the two ways a membership ends", () => {
    expect(deriveEnded("lapsed")).toBe("Lapsed");
    expect(deriveEnded("cancelled")).toBe("Cancelled");
  });

  it("is blank for a membership that has not ended", () => {
    // Blank, never "None" or "-": these files are read by importers.
    expect(deriveEnded("active")).toBe("");
    expect(deriveEnded("pending")).toBe("");
    expect(deriveEnded(null)).toBe("");
  });

  it("stays a SEPARATE fact from Status, not a second spelling of it", () => {
    // One side of each assertion is the real function. A lapsed and a cancelled
    // member are the same Status and different Ended — collapse either half and
    // an export loses something it is the only record of.
    expect(deriveStatus("lapsed")).toBe(deriveStatus("cancelled"));
    expect(deriveEnded("lapsed")).not.toBe(deriveEnded("cancelled"));
  });
});

/**
 * 🛑 PAID-THROUGH COUNTS. `cancelled` is the state of the
 * MANDATE, written by Stripe on the day the member switches auto-renewal off,
 * with `cancel_at` set to the end of the period already paid for. It is not the
 * state of the MEMBERSHIP, which runs on for up to another year.
 *
 * The pure half of the rule. The SQL half — `liveMembership` in
 * services/membership-check.ts — is exercised against a real database in
 * tests/integration/membership-check; these two must agree, and the assertions
 * below are deliberately the same four cases.
 */
/**
 * `isLiveMembership`: the JS half of the SQL `liveMembership(now)`, for a row
 * already loaded, with no query to compose the SQL fragment into.
 *
 * 🛑 PENDING IS THE CASE `deriveStatus` CANNOT EXERCISE. It answers "Pending"
 * for a pending row and never reaches the live rule, so a version of this
 * predicate that treated an unpaid join as a member would pass every display
 * test in this file.
 */
describe("isLiveMembership (the JS half of the shared predicate)", () => {
  const NOW = new Date("2026-09-02T12:00:00Z");
  const AHEAD = new Date("2027-03-12T00:00:00Z");
  const BEHIND = new Date("2026-01-05T00:00:00Z");

  it("is true for active, whatever the dates say", () => {
    expect(isLiveMembership("active", null, NOW)).toBe(true);
    expect(isLiveMembership("active", { cancelAt: BEHIND }, NOW)).toBe(true);
  });

  it("is true for cancelled-but-paid-through, and false once it has run out", () => {
    expect(isLiveMembership("cancelled", { cancelAt: AHEAD }, NOW)).toBe(true);
    expect(isLiveMembership("cancelled", { cancelAt: null, currentPeriodEnd: AHEAD }, NOW)).toBe(true);
    expect(isLiveMembership("cancelled", { cancelAt: BEHIND }, NOW)).toBe(false);
    expect(isLiveMembership("cancelled", null, NOW)).toBe(false);
  });

  it("is FALSE for pending — a join whose first payment has not landed", () => {
    expect(isLiveMembership("pending", null, NOW)).toBe(false);
    expect(isLiveMembership("pending", { currentPeriodEnd: AHEAD }, NOW)).toBe(false);
  });

  it("is false for lapsed, and for no membership at all", () => {
    expect(isLiveMembership("lapsed", { currentPeriodEnd: AHEAD }, NOW)).toBe(false);
    expect(isLiveMembership(null, null, NOW)).toBe(false);
  });
});

describe("a cancelled membership that is paid through", () => {
  const NOW = new Date("2026-09-02T12:00:00Z");
  const AHEAD = new Date("2027-03-12T00:00:00Z");
  const BEHIND = new Date("2026-01-05T00:00:00Z");

  it("is a member while the date is ahead", () => {
    expect(isPaidThrough({ cancelAt: AHEAD, currentPeriodEnd: AHEAD }, NOW)).toBe(true);
    expect(deriveStatus("cancelled", { cancelAt: AHEAD, currentPeriodEnd: AHEAD }, NOW)).toBe("Active");
  });

  it("is a former member once it has passed", () => {
    expect(isPaidThrough({ cancelAt: BEHIND, currentPeriodEnd: BEHIND }, NOW)).toBe(false);
    expect(deriveStatus("cancelled", { cancelAt: BEHIND, currentPeriodEnd: BEHIND }, NOW)).toBe("Former member");
  });

  it("falls back to the period end when there is no cancel_at", () => {
    expect(deriveStatus("cancelled", { cancelAt: null, currentPeriodEnd: AHEAD }, NOW)).toBe("Active");
    expect(deriveStatus("cancelled", { cancelAt: null, currentPeriodEnd: BEHIND }, NOW)).toBe("Former member");
  });

  // `cancel_at` WINS over a later period end rather than the two being OR'd.
  // It is the date Stripe recorded as the end; a `current_period_end` sitting
  // beyond it is stale bookkeeping, and reading them as "either will do" would
  // keep somebody a member past the day their membership ended.
  it("reads cancel_at as the authority, not the later of the two", () => {
    expect(deriveStatus("cancelled", { cancelAt: BEHIND, currentPeriodEnd: AHEAD }, NOW)).toBe("Former member");
  });

  // No dates at all is not paid through. The asymmetry is deliberate: a
  // cancelled row with no end date says nothing about what was bought, and
  // reading the absence in the member's favour would hand out the journal, the
  // archive and a directory listing on the strength of a missing column.
  it("gives nothing away when there are no dates", () => {
    expect(isPaidThrough({}, NOW)).toBe(false);
    expect(isPaidThrough(null, NOW)).toBe(false);
    expect(deriveStatus("cancelled", null, NOW)).toBe("Former member");
    expect(deriveStatus("cancelled")).toBe("Former member");
  });

  // Only `cancelled` consults the dates. A lapsed membership expired unrenewed;
  // there is nothing paid-for left in it whatever the columns say.
  it("does not rescue a LAPSED membership carrying a future date", () => {
    expect(deriveStatus("lapsed", { cancelAt: AHEAD, currentPeriodEnd: AHEAD }, NOW)).toBe("Former member");
  });

  // The "Ended" column is the second fact, and while the membership is still
  // running it has not ended — a row reading Status "Active" beside Ended
  // "Cancelled" says the membership both is and is not over.
  it("has not ENDED either, until it has", () => {
    expect(deriveEnded("cancelled", { cancelAt: AHEAD, currentPeriodEnd: AHEAD }, NOW)).toBe("");
    expect(deriveEnded("cancelled", { cancelAt: BEHIND, currentPeriodEnd: BEHIND }, NOW)).toBe("Cancelled");
    // Date-blind callers are unchanged — adding this could not silently rewrite
    // a screen nobody had looked at.
    expect(deriveEnded("cancelled")).toBe("Cancelled");
  });

  // The People list's own entry point, which is what actually labels the row.
  it("reaches the People list through derivePersonStatus", () => {
    expect(derivePersonStatus({ membershipStatus: "cancelled", hasTicket: false, cancelAt: AHEAD, currentPeriodEnd: AHEAD }, NOW)).toBe("Active");
    expect(derivePersonStatus({ membershipStatus: "cancelled", hasTicket: false, cancelAt: BEHIND, currentPeriodEnd: BEHIND }, NOW)).toBe("Former member");
    // Nobody with no membership is affected, ticket or no ticket.
    expect(derivePersonStatus({ membershipStatus: null, hasTicket: true, cancelAt: AHEAD }, NOW)).toBe("Event attendee");
    expect(derivePersonStatus({ membershipStatus: null, hasTicket: false }, NOW)).toBe("Non-member");
  });
});

// What a key needs at Edit to change each field of a person: the contact
// details only (lib/mcp-tools.ts CONTACT_ARGS). Pinned whole: any other field
// is refused to every key until it is opened here on purpose.
describe("MEMBER_UPDATE_ACCESS", () => {
  it("names each field's permission", () => {
    expect(MEMBER_UPDATE_ACCESS).toEqual({
      name: "person.basic",
      legalName: "person.private",
      pronouns: "person.basic",
      accessNeeds: "person.private",
      email: "person.basic",
      phone: "person.contact",
      address: "person.contact",
      addressLine2: "person.contact",
      town: "person.contact",
      postcode: "person.contact",
      country: "person.contact",
      workEmail: "person.listing",
      directoryOptIn: "person.listing",
      registeredWith: "person.listing",
      memberOf: "person.listing",
      bio: "person.listing",
      settings: "person.listing",
      clientTypes: "person.listing",
      workTypes: "person.listing",
      tradingName: "person.listing",
      website: "person.listing",
      languages: "person.listing",
      storedStatus: "person.membership",
      renewalDate: "person.membership",
      ukcpRegistered: "person.ukcp-status",
      ukcpFirstRegistered: "person.ukcp-file",
      ukcpRound: "person.ukcp-file",
    });
  });

  it("refuses a key any field it does not name, whatever the key holds", async () => {
    const key = { id: "k", name: "Claude", grants: { "person.basic": "edit", "person.records": "edit", "person.membership": "edit" } as const };
    const actor = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin" as const], viaKey: key };
    const id = "00000000-0000-0000-0000-00000000aa01";
    for (const field of ["filingState", "committee", "role", "slug", "directoryOptIn", "ukcpRound", "trainedInstitutionIds", "pronounsPublic"]) {
      await expect(updateMember(actor, id, { [field]: "x" } as never)).rejects.toMatchObject({ code: "forbidden" });
    }
  });
});
