import { describe, expect, it } from "vitest";

import { accessMatrix, MATRIX_ROLES, NO_ACCESS, ORGANISATION_ROW_KEY, rowByAccess } from "../../src/lib/access-matrix.js";
import { ACCESS, CAPABILITIES, roleCan, STAFF_ROLES } from "../../src/lib/capabilities.js";
import { allReports, EXTERNAL_REPORTS, REPORT_DOWNLOADS } from "../../src/lib/reports.js";

// The tables Reports → Staff access draws, and docs/access-matrix.md prints
// (tests/unit/access-table.test.ts holds the doc to them).

describe("accessMatrix", () => {
  const { people, sections, reports } = accessMatrix();

  it("has a column for every role, most access first", () => {
    expect(MATRIX_ROLES).toHaveLength(STAFF_ROLES.length);
    expect(MATRIX_ROLES[0]).toBe("superadmin");
    for (const t of [people, sections, reports]) for (const row of t.rows) expect(row.cells).toHaveLength(STAFF_ROLES.length);
  });

  it("has a row for every capability but a report's, and a row for every report", () => {
    const keys = [...people.rows, ...sections.rows].map((r) => r.key).filter((k) => k !== ORGANISATION_ROW_KEY);
    expect(keys.sort()).toEqual(CAPABILITIES.filter((c) => !c.startsWith("reports.")).sort());
    expect(reports.rows).toHaveLength(allReports().length + EXTERNAL_REPORTS.length + REPORT_DOWNLOADS.length);
  });

  it("drops no access with a report's capability: each opens a report in the Reports table", () => {
    const needed = new Set([...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS].flatMap((r) => r.needs));
    for (const cap of CAPABILITIES.filter((c) => c.startsWith("reports."))) expect(needed.has(cap), cap).toBe(true);
  });

  it("says what ACCESS says, cell by cell", () => {
    const row = (key: string) => [...people.rows, ...sections.rows].find((r) => r.key === key)!;
    const col = (role: (typeof MATRIX_ROLES)[number]) => MATRIX_ROLES.indexOf(role);
    expect(ACCESS.registration_admin["person.contact"]).toBe("edit");
    expect(row("person.contact").cells[col("registration_admin")]).toEqual({ text: "Edit", word: "Edit", level: "edit" });
    expect(row("person.contact").cells[col("conference_organiser")]).toEqual({ text: NO_ACCESS, word: NO_ACCESS, level: "none" });
    expect(row("events").cells[col("conference_organiser")]).toEqual({ text: "Edit (conferences only)", word: "Edit", level: "edit", part: "conferences only" });
    expect(row("person.membership").cells[col("emails_admin")]).toEqual({ text: "View (tier, status, country)", word: "View", level: "read", part: "tier, status, country" });
  });

  it("shows Committee and Institutions under People at Edit: the roles that write People, and no other", () => {
    const row = sections.rows.find((r) => r.key === ORGANISATION_ROW_KEY)!;
    const editors = MATRIX_ROLES.filter((_, i) => row.cells[i]?.level === "edit");
    expect(editors).toEqual(MATRIX_ROLES.filter((r) => roleCan(r, "people", "write")));
    expect(editors).toEqual(["superadmin", "registration_admin"]);
  });

  it("heads each report with the Reports index's heading for its group, in the index's order", () => {
    const groups = [...new Set(reports.rows.map((r) => r.group))];
    expect(groups).toEqual(["Membership", "Find a therapist", "Website", "Money", "Events · journal · emails", "Committee", "System"]);
    expect(reports.rows.filter((r) => r.group === "System").map((r) => r.label)).toEqual(["Activity", "Staff access"]);
    for (const t of [people, sections]) for (const row of t.rows) expect(row.group).toBeUndefined();
  });
});

describe("rowByAccess", () => {
  it("names the roles that reach a row, one line a verb, in column order", () => {
    const { people, sections } = accessMatrix();
    const membership = people.rows.find((r) => r.key === "person.membership")!;
    expect(rowByAccess(membership.cells)).toEqual([
      { word: "Edit", level: "edit", partial: false, roles: [{ role: "Superadmin" }, { role: "Membership secretary" }] },
      { word: "View", level: "read", partial: false, roles: [{ role: "Registration officer" }] },
      { word: "View", level: "read", partial: true, roles: [{ role: "Emails admin", part: "tier, status, country" }] },
    ]);
    const events = sections.rows.find((r) => r.key === "events")!;
    expect(rowByAccess(events.cells)).toEqual([
      { word: "Edit", level: "edit", partial: false, roles: [{ role: "Superadmin" }, { role: "Events admin" }] },
      { word: "Edit", level: "edit", partial: true, roles: [{ role: "Conference organiser", part: "conferences only" }] },
    ]);
  });

  it("puts Edit before View whichever column holds it first", () => {
    const view = { text: "View", word: "View", level: "read" as const };
    const edit = { text: "Edit", word: "Edit", level: "edit" as const };
    const none = { text: NO_ACCESS, word: NO_ACCESS, level: "none" as const };
    const cells = MATRIX_ROLES.map((_, i) => (i === 0 ? view : i === 1 ? edit : none));
    expect(rowByAccess(cells).map((l) => l.word)).toEqual(["Edit", "View"]);
  });

  it("is empty when no role reaches the row", () => {
    expect(rowByAccess(MATRIX_ROLES.map(() => ({ text: NO_ACCESS, word: NO_ACCESS, level: "none" as const })))).toEqual([]);
  });
});
