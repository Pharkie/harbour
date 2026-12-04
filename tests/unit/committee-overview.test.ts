import { describe, expect, it } from "vitest";

import { adminHome, CAPABILITIES, can, figuresOnly, opensRecord, OVERVIEW_PATH, peopleHome, reaches, roleReaches, SECTIONS, STAFF_ROLES, type AccessLevel, type Capability, type Level, type StaffRole } from "../../src/lib/capabilities.js";
import { maskCount, maskGroup, maskMoney, SMALL_COUNT_LABEL } from "../../src/lib/committee-overview.js";
import { allReports, canOpenReport, canSeeAnyReport, EXTERNAL_REPORTS, REPORT_DOWNLOADS, reportsInNav } from "../../src/lib/reports.js";
import { needOf, TABLE, type Need } from "./staff-actions-table.js";

// The Committee overview role (docs/roles.md): the Society's figures as totals
// and trends, and no person. A holder of only that role gets the overview and
// is refused every person-level screen, API and export.

const ROLE: StaffRole = "committee_overview";
const OVERVIEW = "reports.committee-overview" as const;

describe("a holder of only committee_overview", () => {
  it("holds the overview and no other capability", () => {
    for (const cap of CAPABILITIES) expect(can(ROLE, cap, "read"), cap).toBe(cap === OVERVIEW);
    for (const cap of CAPABILITIES) expect(can(ROLE, cap, "edit"), cap).toBe(false);
    for (const cap of CAPABILITIES) expect(reaches(ROLE, cap), cap).toBe(cap === OVERVIEW);
  });

  it("opens no section, record, People list or other report", () => {
    for (const s of SECTIONS) expect(roleReaches(ROLE, s), s).toBe(false);
    expect(opensRecord(ROLE)).toBe(false);
    expect(peopleHome(ROLE)).toBeNull();
    expect(allReports().filter((r) => canOpenReport(ROLE, r))).toEqual([]);
    expect(REPORT_DOWNLOADS.filter((r) => canOpenReport(ROLE, r))).toEqual([]);
    expect(EXTERNAL_REPORTS.filter((r) => canOpenReport(ROLE, r)).map((r) => r.key)).toEqual(["committee-overview"]);
  });

  it("lands on the overview, and sees Reports in the nav", () => {
    expect(adminHome(ROLE)).toBe(`/admin${OVERVIEW_PATH}`);
    expect(canSeeAnyReport(ROLE)).toBe(true);
    expect(reportsInNav(ROLE)).toBe(true);
  });

  it("is a figures-only holder, and stops being one once any other role is held", () => {
    expect(figuresOnly(ROLE)).toBe(true);
    expect(figuresOnly([ROLE, "treasurer"])).toBe(false);
    expect(figuresOnly("treasurer")).toBe(false);
    expect(figuresOnly(null)).toBe(false);
  });

  it("is held by the superadmin too, and by no other role", () => {
    for (const role of STAFF_ROLES) expect(can(role, OVERVIEW, "read"), role).toBe(role === ROLE || role === "superadmin");
  });
});

/** What an entry of the staff-action table needs, answered for the overview's
 *  only holder: refused by at least one of its gates. */
function refused(needs: string): boolean {
  if (needs.includes(" or ")) return needs.split(" or ").every(refused);
  return needs.split(" + ").some((n) => {
    const need = n as Need;
    if (need === "superadmin" || need === "record") return true;
    if (need === "staff") return false;
    if (need === "self" || need === "none") return false;
    const [cap, level] = need.split(" ") as [string, string];
    if (cap === "People") return !can(ROLE, "people.list", level === "write" ? "edit" : "read");
    if (cap === "event") return !can(ROLE, "events", level as AccessLevel);
    if (level === "part") return !reaches(ROLE, cap as Capability);
    return !can(ROLE, cap as Capability, level as AccessLevel);
  });
}

describe("every staff action, for a holder of only committee_overview", () => {
  const classified = [...TABLE].filter(([, e]) => !["self", "none"].includes(needOf(e)));

  it("is refused by its capability gate, except the overview itself and the any-staff gates", () => {
    const open = classified.filter(([, e]) => !refused(needOf(e))).map(([name]) => name);
    // The any-staff gates (saved views) refuse it in `assertStaff`, which the
    // integration sweep (staff-actions.integration.test.ts) runs.
    expect(open.filter((n) => needOf(TABLE.get(n)!) !== "staff").sort()).toEqual(["committee-overview.committeeOverview"]);
  });

  it("holds no person-level capability, so every table entry that reads or exports one is refused", () => {
    const personal = classified.filter(([, e]) => /\bperson\.|people\.|^People|\brecord\b/.test(needOf(e)));
    expect(personal.length).toBeGreaterThan(20);
    for (const [name, e] of personal) expect(refused(needOf(e)), name).toBe(true);
    const exports = classified.filter(([name]) => /export|csv|download/i.test(name));
    expect(exports.length).toBeGreaterThan(3);
    for (const [name, e] of exports) expect(refused(needOf(e)), name).toBe(true);
  });
});

describe("small numbers are withheld", () => {
  it("withholds a count of 1 to 4 and nothing else", () => {
    expect([0, 1, 4, 5, 6, 120].map(maskCount)).toEqual([0, null, null, 5, 6, 120]);
    expect(SMALL_COUNT_LABEL).toBe("fewer than 5");
  });

  it("withholds the amount of fewer than five payments, as it would their count", () => {
    expect(maskMoney(12_000, 3)).toBeNull();
    expect(maskMoney(0, 0)).toBe(0);
    expect(maskMoney(12_000, 5)).toBe(12_000);
  });

  it("shows a total beside a withheld cell from the visible cells alone", () => {
    expect(maskGroup([80, 1, 1])).toEqual({ cells: [80, null, null], total: { about: 80 } });
    expect(maskGroup([80, 4, 4])).toEqual({ cells: [80, null, null], total: { about: 80 } });
    expect(maskGroup([600, 3])).toEqual({ cells: [600, null], total: { about: 600 } });
    // At the rounding boundary the hidden cells move nothing: 73 + 1 and 73 + 4 read alike.
    for (const visible of [73, 71]) {
      const shown = new Set([1, 2, 3, 4].map((h) => JSON.stringify(maskGroup([visible, h]).total)));
      expect(shown.size, `visible ${visible}`).toBe(1);
      expect(JSON.stringify(maskGroup([visible, 1, 2]).total)).toBe([...shown][0]);
    }
    // Nothing visible: fewer than 5 for each withheld cell.
    expect(maskGroup([3])).toEqual({ cells: [null], total: { fewerThan: 5 } });
    expect(maskGroup([1, 2])).toEqual({ cells: [null, null], total: { fewerThan: 10 } });
    expect(maskGroup([1, 2, 4, 0])).toEqual({ cells: [null, null, null, 0], total: { fewerThan: 15 } });
    // Nothing hidden: zeros say nobody, and the total is exact.
    expect(maskGroup([80, 0, 17])).toEqual({ cells: [80, 0, 17], total: 97 });
  });
});

describe("Outline sign-in", () => {
  it("is open to a holder of only the Committee overview, who reads the documentation there", async () => {
    const { canUseOidc } = await import("../../src/services/oidc.js");
    expect(canUseOidc({ role: ROLE })).toBe(true);
    expect(canUseOidc({ role: "member" })).toBe(false);
    expect(canUseOidc({ role: "treasurer" })).toBe(true);
    expect(canUseOidc({ role: "member", roles: [ROLE, "treasurer"] })).toBe(true);
  });
});
