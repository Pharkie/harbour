import { describe, expect, it } from "vitest";

import { cleanUkcpTesters, parseUkcpRenewalsMode, ukcpRenewalsPath, ukcpRenewalsVisible, ukcpSupervisorPath, type UkcpRenewalsMode } from "../../src/lib/ukcp-renewals";

// THE UKCP RENEWALS SWITCH: one answer to "can this person
// see UKCP renewals?", for members and staff alike. A staff member's roles
// decide what of the feature they then reach; the switch decides whether it is
// there at all.

const MEMBER = "11111111-1111-4111-8111-111111111111";
const TESTER = "22222222-2222-4222-8222-222222222222";
const STAFF = "33333333-3333-4333-8333-333333333333";
const STAFF_TESTER = "44444444-4444-4444-8444-444444444444";
const testers = [TESTER, STAFF_TESTER];

const TABLE: [UkcpRenewalsMode, string, string | null, boolean][] = [
  ["on", "member", MEMBER, true],
  ["on", "tester", TESTER, true],
  ["on", "staff", STAFF, true],
  ["on", "staff tester", STAFF_TESTER, true],
  ["on", "signed out", null, true],
  ["testers", "member", MEMBER, false],
  ["testers", "tester", TESTER, true],
  ["testers", "staff", STAFF, false],
  ["testers", "staff tester", STAFF_TESTER, true],
  ["testers", "signed out", null, false],
  ["off", "member", MEMBER, false],
  ["off", "tester", TESTER, false],
  ["off", "staff", STAFF, false],
  ["off", "staff tester", STAFF_TESTER, false],
  ["off", "signed out", null, false],
];

describe("ukcpRenewalsVisible", () => {
  it.each(TABLE)("%s: a %s sees renewals = %s", (mode, _who, id, sees) => {
    expect(ukcpRenewalsVisible({ mode, testers }, id)).toBe(sees);
  });

  it("matches a tester's id whatever its case", () => {
    expect(ukcpRenewalsVisible({ mode: "testers", testers: cleanUkcpTesters([TESTER.toUpperCase()]) }, TESTER)).toBe(true);
  });
});

describe("the stored setting", () => {
  it("reads an unknown mode as on, the column's default", () => {
    expect(parseUkcpRenewalsMode("off")).toBe("off");
    expect(parseUkcpRenewalsMode("testers")).toBe("testers");
    expect(parseUkcpRenewalsMode("Off")).toBe("on");
    expect(parseUkcpRenewalsMode(null)).toBe("on");
  });

  it("keeps member ids only, each once", () => {
    expect(cleanUkcpTesters(JSON.stringify([TESTER, "junk", TESTER, 7]))).toEqual([TESTER]);
    expect(cleanUkcpTesters("not json")).toEqual([]);
  });
});

describe("the addresses the renewal feature owns", () => {
  it.each([
    "/account/accreditation",
    "/account/accreditation/",
    "/api/account/accreditation",
    "/api/account/accreditation/pay-fee",
    "/api/accreditation/queue",
    `/api/members/${MEMBER}/accreditation`,
    `/api/members/${MEMBER}/cpd-history`,
    `/api/members/${MEMBER}/renewals/2026`,
    `/api/members/${MEMBER}/supervision-confirmations`,
  ])("%s is the feature's", (p) => expect(ukcpRenewalsPath(p)).toBe(true));

  // The registration itself is membership data: the account, the record and
  // Find a Therapist keep it.
  it.each(["/account", "/account/details", `/api/members/${MEMBER}`, "/find-a-therapist/jane-smith", "/api/accreditations"])("%s is not", (p) =>
    expect(ukcpRenewalsPath(p)).toBe(false),
  );

  it("knows the supervisor's link apart", () => {
    expect(ukcpSupervisorPath("/confirm-supervision/abc")).toBe(true);
    expect(ukcpSupervisorPath("/api/confirm-supervision")).toBe(true);
    expect(ukcpRenewalsPath("/confirm-supervision/abc")).toBe(false);
  });
});

describe("the Registration officer's People while renewals are hidden", () => {
  it("is the UKCP register, not nothing, and she lands there", async () => {
    const { landingPathFor, peopleHomeFor } = await import("../../src/admin/data");
    const officer = { roles: ["registration_officer" as const] };
    expect(peopleHomeFor({ ...officer, ukcpRenewals: true })).toBe("/renewals");
    expect(peopleHomeFor({ ...officer, ukcpRenewals: false })).toBe("/reports/ukcp-register");
    expect(landingPathFor({ ...officer, ukcpRenewals: false })).toBe("/reports/ukcp-register");
    // Everyone with the People list keeps it either way.
    expect(peopleHomeFor({ roles: ["superadmin"], ukcpRenewals: false })).toBe("/");
  });
});
