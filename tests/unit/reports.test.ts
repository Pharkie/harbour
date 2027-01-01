import { describe, expect, it } from "vitest";

import { REPORTS, REPORT_DISPLAY_GROUPS, REPORT_GROUPS, REPORT_KEYS, allReports, defaultPeriod, inReportPeriod, isReportKey, monthLabel, reportToCsv, type ReportTable } from "../../src/lib/reports.js";
import { londonDayRange } from "../../src/lib/format.js";

describe("reports catalogue", () => {
  it("every declared key has a definition, and none is orphaned", () => {
    // The Record<ReportKey, …> makes this a compile error too; this catches the
    // runtime half (a key added to the union and the object but not exported).
    expect(allReports().map((r) => r.key).sort()).toEqual([...REPORT_KEYS].sort());
    for (const k of REPORT_KEYS) expect(REPORTS[k].key).toBe(k);
  });

  it("rejects unknown keys, so a bad URL is a 404 not a crash", () => {
    expect(isReportKey("sales")).toBe(true);
    expect(isReportKey("../../etc/passwd")).toBe(false);
    expect(isReportKey("")).toBe(false);
  });

  it("every report belongs to a group the index renders", async () => {
    // A group typo would silently drop the report off the index — it renders group
    // by group, so an unrecognised value simply never matches.
    const { REPORT_GROUPS, EXTERNAL_REPORTS, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    for (const r of allReports()) expect(REPORT_GROUPS).toContain(r.group);
    for (const r of EXTERNAL_REPORTS) expect(REPORT_GROUPS).toContain(r.group);
    for (const r of REPORT_DOWNLOADS) expect(REPORT_GROUPS).toContain(r.group);
  });

  it("bespoke-page reports declare what they show, so the same role check applies", async () => {
    // These bypass runReport (they render their own page), so their access control
    // depends entirely on this field being right.
    const { EXTERNAL_REPORTS } = await import("../../src/lib/reports.js");
    const byKey = Object.fromEntries(EXTERNAL_REPORTS.map((r) => [r.key, r]));
    expect(byKey["journal-readership"]!.needs).toEqual(["journal"]);
    expect(byKey["donations"]!.needs).toEqual(["money"]);
    expect(byKey["broken-links"]!.needs).toEqual(["website"]);
    expect(byKey["activity"]!.needs).toEqual(["settings"]);
    expect(byKey["staff-access"]!.needs).toEqual(["person.basic", "person.signin"]);
    for (const r of EXTERNAL_REPORTS) expect(r.path.startsWith("/")).toBe(true);
  });

  it("every report names at least one capability, and only real ones", async () => {
    // An empty list would open a report for everybody (`every` of nothing is
    // true); the type forbids it, and this is the runtime half.
    const { EXTERNAL_REPORTS, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    const { CAPABILITIES } = await import("../../src/lib/capabilities.js");
    for (const r of [...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS]) {
      expect(r.needs.length, r.key).toBeGreaterThan(0);
      for (const cap of r.needs) expect(CAPABILITIES, `${r.key}: ${cap}`).toContain(cap);
    }
  });

  it("Addresses that could not be placed is the membership secretary's, a snapshot, under Membership", () => {
    // Every row is a member and where their address failed to place, and the
    // fix is on their record; no period — each row carries the date it was last
    // tried.
    const def = REPORTS["unplaced-addresses"];
    expect(def.needs).toEqual(["people.list", "person.contact"]);
    expect(def.group).toBe("Membership");
    expect(def.period).toBe(false);
    expect(def.title).toBe("Addresses that could not be placed");
  });

  it("the Circular postal list opens on its own capability, under Membership", async () => {
    // Not the People rows it shows: the Circular editor downloads
    // it and reads nothing else about a person, so those rows would open the
    // list and every record to them.
    const { POSTAL_LIST, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    expect(REPORT_DOWNLOADS).toContain(POSTAL_LIST);
    expect(POSTAL_LIST.needs).toEqual(["reports.postal-list"]);
    expect(POSTAL_LIST.group).toBe("Membership");
    expect(POSTAL_LIST.href).toBe("/api/reports/postal-list");
  });

  it("Broken links on Find a therapist belongs to the membership secretary, not the website editor", () => {
    // The rows are members to write to and the drill is the
    // person record, which a `website_editor` may not reach at any level
    // (docs/roles.md) — that role sees the addresses without the people on the
    // Broken links report instead.
    const def = REPORTS["directory-broken-links"];
    expect(def.needs).toEqual(["people.list", "person.listing"]);
    expect(def.group).toBe("Directory");
    // A snapshot of the last monthly check, not a period the reader picks.
    expect(def.period).toBe(false);
    expect(def.title).toBe("Broken links on Find a therapist");
  });
});

describe("default period", () => {
  it("covers the last 12 months plus the current one, ending at month end", () => {
    const p = defaultPeriod(new Date("2026-07-26T12:00:00Z"));
    expect(p.from).toBe("2025-08-01");
    expect(p.to).toBe("2026-07-31");
  });

  it("handles a year boundary without going sideways", () => {
    const p = defaultPeriod(new Date("2026-01-15T00:00:00Z"));
    expect(p.from).toBe("2025-02-01");
    expect(p.to).toBe("2026-01-31");
  });

  it("gets February right in a leap year", () => {
    expect(defaultPeriod(new Date("2028-02-10T00:00:00Z")).to).toBe("2028-02-29");
  });
});

describe("month labels", () => {
  it("reads as a human date", () => {
    expect(monthLabel("2026-07")).toBe("July 2026");
    expect(monthLabel("2026-12")).toBe("December 2026");
  });
  it("falls back rather than throwing on something unexpected", () => {
    expect(monthLabel("nonsense")).toBe("nonsense");
  });
});

describe("CSV export", () => {
  const table: ReportTable = {
    key: "sales",
    title: "Sales",
    columns: [
      { key: "month", label: "Month", kind: "text" },
      { key: "type", label: "Type", kind: "text" },
      { key: "net", label: "Net", kind: "money" },
    ],
    rows: [
      { cells: ["July 2026", "Donations", 12550] },
      { cells: ["July 2026", 'Journal, "articles"', 300] },
    ],
    totals: ["Total", "", 12850],
  };

  it("renders money as pounds, not pennies", () => {
    // The screen formats pennies; a spreadsheet must not receive 12550 where the
    // reader expects 125.50, or every downstream sum is out by a factor of 100.
    const csv = reportToCsv(table);
    expect(csv).toContain("125.50");
    expect(csv).not.toContain("12550");
    expect(csv.trim().split("\n").at(-1)).toBe("Total,,128.50");
  });

  it("quotes commas and quotes so the columns don't shift", () => {
    expect(reportToCsv(table)).toContain('"Journal, ""articles"""');
  });

  it("includes the header row", () => {
    expect(reportToCsv(table).split("\n")[0]).toBe("Month,Type,Net");
  });
});

// The drill-through is the reason this section exists, so the vocabularies it
// bridges have to line up. A report emitting "lapsed" where the People list filters
// on "Former member" would land the user on an empty list that looks authoritative.
describe("drill-through vocabulary lines up with the People list", () => {
  it("membership status maps to the DISPLAY label the list filters on", async () => {
    const { deriveStatus, isMemberStatus } = await import("../../src/lib/member-status.js");
    for (const raw of ["active", "pending", "lapsed", "cancelled"]) {
      const label = deriveStatus(raw);
      expect(isMemberStatus(label)).toBe(true);
    }
    expect(deriveStatus("active")).toBe("Active");
    expect(deriveStatus("cancelled")).toBe("Former member");
  });

  // 🛑 THE TIER HALF OF THIS PAIR NEEDS NO MAPPING AT ALL. The report and the
  // People facet both use the tier's slug, so a tier of any name keeps its
  // drill-through. The only thing left to assert is that a stored view saved
  // under the legacy four-value vocabulary still finds its people (see
  // LEGACY_TIER_CODE_SLUG).
  it("a saved view holding a legacy tier code still resolves to the tier", async () => {
    const { normaliseStoredFilter } = await import("../../src/lib/people-filter.js");
    expect(normaliseStoredFilter({ tiers: ["UK"] }).tiers).toEqual(["uk-member"]);
    expect(normaliseStoredFilter({ tiers: ["INTL", "STU", "LIFE"] }).tiers).toEqual(["intl-member", "student", "life"]);
    // A slug stored by today's facet passes straight through, and so does a
    // value that is neither — which then matches nobody, as it should.
    expect(normaliseStoredFilter({ tiers: ["concession"] }).tiers).toEqual(["concession"]);
  });
});


// 🛑 A GROUP WITH NO HEADING IS AN UNREACHABLE REPORT.
//
// The index renders REPORT_DISPLAY_GROUPS, a hand-kept list, not REPORT_GROUPS.
// A group missing from it compiles cleanly, passes every other test, and leaves
// its reports with no way in from the Reports index — the catalogue's
// closed-union safety stops at the union and does not reach the layout.
describe("a shared heading names only the groups a reader has reports in", () => {
  it("drops the groups with nothing on the reader's index, and keeps the heading whole when all are there", async () => {
    const { displayGroupHeading } = await import("../../src/lib/reports.js");
    const shared = ["Events", "Journal", "Emails"] as const;
    // The Treasurer: the Events report only.
    expect(displayGroupHeading("Events · journal · emails", shared, new Set(["Events"]))).toBe("Events");
    // The Emails admin: the campaigns report only.
    expect(displayGroupHeading("Events · journal · emails", shared, new Set(["Emails"]))).toBe("Emails");
    expect(displayGroupHeading("Events · journal · emails", shared, new Set(["Events", "Emails"]))).toBe("Events · emails");
    expect(displayGroupHeading("Events · journal · emails", shared, new Set(shared))).toBe("Events · journal · emails");
    // A heading of one group is its own words.
    expect(displayGroupHeading("Find a therapist", ["Directory"], new Set(["Directory"]))).toBe("Find a therapist");
  });
});

describe("every group has somewhere to be shown", () => {
  const covered = new Set(REPORT_DISPLAY_GROUPS.flatMap(([, groups]) => groups));

  for (const group of REPORT_GROUPS) {
    it(`shows the ${group} group on the index`, () => {
      expect(covered.has(group), `add ${group} to REPORT_DISPLAY_GROUPS in src/lib/reports.ts`).toBe(true);
    });
  }

  it("has no heading for a group that does not exist", () => {
    for (const g of covered) expect(REPORT_GROUPS, `${g} is not a real group`).toContain(g);
  });

  it("gives every report a heading it can appear under", () => {
    for (const key of REPORT_KEYS) {
      expect(covered.has(REPORTS[key].group), `${key} sits in a group with no heading`).toBe(true);
    }
  });
});

// WHO MAY OPEN THE INDEX, which is a different question from who may open a
// report.
//
// 🛑 NOT `people`. A single report is guarded by what it shows (its `needs`).
// The INDEX is guarded by `canSeeAnyReport`, the union of what is on the page,
// rather than the admin router's `people` fallback: `journal_admin` has no
// People access at all and must still reach the page that lists Journal
// readership, the report the catalogue exists to serve them.
//
// These cases are the roles a `people` gate would shut out, plus the two that
// must stay out.
describe("the reports index opens for anyone with a report on it", () => {
  it("lets a role in on the strength of a report it owns, with no People access", async () => {
    const { canSeeAnyReport } = await import("../../src/lib/reports.js");
    // Journal readership is an EXTERNAL report — the half a check written only
    // against REPORTS would miss, and the only one this role has.
    expect(canSeeAnyReport("journal_admin"), "journal_admin owns Journal readership and reaches no People").toBe(true);
    expect(canSeeAnyReport("events_admin")).toBe(true);
    expect(canSeeAnyReport("emails_admin")).toBe(true);
    expect(canSeeAnyReport("registration_admin")).toBe(true);
    expect(canSeeAnyReport("superadmin")).toBe(true);
    // The Treasurer on the money, the Registration officer on the CPD report
    // (the UKCP file), and neither reaches People.
    expect(canSeeAnyReport("treasurer")).toBe(true);
    expect(canSeeAnyReport("registration_officer")).toBe(true);
  });

  it("opens the CPD report to the UKCP file's readers only", async () => {
    const { REPORTS, canOpenReport } = await import("../../src/lib/reports.js");
    const { STAFF_ROLES } = await import("../../src/lib/capabilities.js");
    const opens = STAFF_ROLES.filter((r) => canOpenReport(r, REPORTS.cpd));
    expect(opens.sort()).toEqual(["registration_officer", "superadmin"]);
    expect(canOpenReport({ role: "member" }, REPORTS.cpd)).toBe(false);
  });

  it("admits a role the moment one report is opened by what it holds, and still refuses one with nothing", async () => {
    const { canSeeAnyReport } = await import("../../src/lib/reports.js");
    // 🛑 THE GATE READS THE CATALOGUE, not a list of roles somebody has to
    // remember. The broken-link report needs `website`, so `website_editor` is let
    // in to the one report the person who can fix a link needs.
    expect(canSeeAnyReport("website_editor")).toBe(true);
    expect(canSeeAnyReport({ role: "member" })).toBe(false);
    expect(canSeeAnyReport(null)).toBe(false);
    expect(canSeeAnyReport(undefined)).toBe(false);
  });

  it("is derived from the catalogue rather than from a hand-kept list of roles", async () => {
    const { canSeeAnyReport, EXTERNAL_REPORTS, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    const { can, STAFF_ROLES } = await import("../../src/lib/capabilities.js");
    // Every role, checked against the capabilities the catalogue actually
    // declares, bespoke pages included. A report that names something else, or
    // a new one added, changes both sides of this at once — which is what stops
    // the gate drifting from the page.
    for (const role of STAFF_ROLES) {
      const expected = [...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS].some((r) => r.needs.every((c) => can(role, c, "read")));
      expect(canSeeAnyReport(role), `${role}: the index gate disagrees with the catalogue`).toBe(expected);
    }
  });
});

// The Conference organiser gets a Reports tab holding the conference counts,
// and the Events admin sees the same report. Opened by `reports.conferences`,
// not by a section: the organiser's Events is scoped, and the Events report
// counts every event.
describe("the conference counts", () => {
  it("are the Conference organiser's whole catalogue", async () => {
    const { canOpenReport, canSeeAnyReport, EXTERNAL_REPORTS } = await import("../../src/lib/reports.js");
    expect(allReports().filter((r) => canOpenReport("conference_organiser", r)).map((r) => r.key)).toEqual(["conference-tickets"]);
    expect(EXTERNAL_REPORTS.filter((r) => canOpenReport("conference_organiser", r))).toEqual([]);
    expect(canSeeAnyReport("conference_organiser")).toBe(true);
  });

  it("open for exactly the roles holding reports.conferences; a scoped section opens nothing", async () => {
    const { canOpenReport } = await import("../../src/lib/reports.js");
    const { can, STAFF_ROLES } = await import("../../src/lib/capabilities.js");
    const def = REPORTS["conference-tickets"];
    expect(def.needs).toEqual(["reports.conferences"]);
    expect(STAFF_ROLES.filter((role) => canOpenReport(role, def))).toEqual(["conference_organiser", "events_admin", "superadmin"]);
    for (const role of STAFF_ROLES) expect(canOpenReport(role, def), role).toBe(can(role, "reports.conferences", "read"));
    expect(canOpenReport({ role: "member" }, def)).toBe(false);
    expect(canOpenReport(null, def)).toBe(false);
    // The Events report counts every event and every event's income.
    expect(canOpenReport("conference_organiser", REPORTS.events)).toBe(false);
    expect(canOpenReport("events_admin", REPORTS.events)).toBe(true);
  });

  it("put Reports in the nav for the organiser, and leave it where it was for every other role", async () => {
    const { reportsInNav } = await import("../../src/lib/reports.js");
    const { STAFF_ROLES } = await import("../../src/lib/capabilities.js");
    // Journal admin and Website editor reach their one report each from their
    // own section, as before. PR H: the Treasurer by the money, the
    // Registration officer by the CPD report. The Circular editor
    // by its one download.
    expect(Object.fromEntries(STAFF_ROLES.map((r) => [r, reportsInNav(r)]))).toEqual({
      committee_overview: true,
      circular_editor: true,
      website_editor: false,
      journal_admin: false,
      conference_organiser: true,
      emails_admin: true,
      events_admin: true,
      treasurer: true,
      registration_officer: true,
      registration_admin: true,
      superadmin: true,
    });
    expect(reportsInNav({ role: "member" })).toBe(false);
    expect(reportsInNav(undefined)).toBe(false);
  });
});

// The Circular editor: one download, and no other report, page or
// count.
describe("the Circular editor", () => {
  it("opens the postal list and nothing else in the catalogue", async () => {
    const { canOpenReport, canSeeAnyReport, EXTERNAL_REPORTS, POSTAL_LIST, REPORT_DOWNLOADS, reportsInNav } = await import("../../src/lib/reports.js");
    expect(allReports().filter((r) => canOpenReport("circular_editor", r))).toEqual([]);
    expect(EXTERNAL_REPORTS.filter((r) => canOpenReport("circular_editor", r))).toEqual([]);
    expect(REPORT_DOWNLOADS.filter((r) => canOpenReport("circular_editor", r))).toEqual([POSTAL_LIST]);
    expect(canSeeAnyReport("circular_editor")).toBe(true);
    expect(reportsInNav("circular_editor")).toBe(true);
  });
});

// STAFF PERMISSIONS PR E: WHO OPENS EACH REPORT IS THE AGREED MATRIX.
//
// Written out from docs/staff-permissions.md, "The agreed matrix: sections and
// reports", NOT derived from the catalogue, so a report naming the wrong
// capability, or a cell of ACCESS changing, fails here with the report's name.
// The rule it encodes: a report that names people follows the rows it shows
// (and the whole list, where it lists the membership); a report that counts
// opens wider (decision 8), except equality monitoring, which stays with the
// people who report on it.
describe("who opens each report: the matrix", () => {
  const COUNTS = ["emails_admin", "events_admin", "registration_admin", "superadmin", "treasurer"];
  const MEMBERSHIP_SECRETARY = ["registration_admin", "superadmin"];
  const AGREED: Record<string, string[]> = {
    // Money: payments list, donations, sales, Gift Aid.
    sales: ["superadmin", "treasurer"],
    "gift-aid": ["superadmin", "treasurer"],
    donations: ["superadmin", "treasurer"],
    "donations-by-place": ["superadmin", "treasurer"],
    // Counting reports (decision 8).
    "membership-breakdown": COUNTS,
    "membership-over-time": COUNTS,
    "members-by-country": COUNTS,
    // Equality monitoring (totals and typed answers, no names).
    "equality-monitoring": MEMBERSHIP_SECRETARY,
    // Reports that name members: renewals due, unplaced addresses, Find a therapist reports.
    "renewals-due": MEMBERSHIP_SECRETARY,
    "unplaced-addresses": MEMBERSHIP_SECRETARY,
    "directory-listings": MEMBERSHIP_SECRETARY,
    "directory-broken-links": MEMBERSHIP_SECRETARY,
    // The Circular postal list: every active member's home
    // address, and the one thing the Circular editor opens.
    "postal-list": ["circular_editor", ...MEMBERSHIP_SECRETARY],
    // CPD report (hours per member): the UKCP file (PR H).
    cpd: ["registration_officer", "superadmin"],
    // The UKCP register, beside it: the UKCP file.
    "ukcp-register": ["registration_officer", "superadmin"],
    // Events report.
    events: ["events_admin", "superadmin", "treasurer"],
    // Conference reports (counts only), PR B2.
    "conference-tickets": ["conference_organiser", "events_admin", "superadmin"],
    // Email campaigns report.
    "email-campaigns": ["emails_admin", "superadmin"],
    // Journal readership.
    "journal-readership": ["journal_admin", "superadmin"],
    // Broken links.
    "broken-links": ["superadmin", "website_editor"],
    // System: the trail and the access table, the superadmin's as their
    // services are (`auditPage`, `staffHolders`).
    activity: ["superadmin"],
    "staff-access": ["superadmin"],
    // Figures and no person: its own role and the superadmin.
    "committee-overview": ["committee_overview", "superadmin"],
  };

  it("covers every report in the catalogue, bespoke pages and downloads included", async () => {
    const { EXTERNAL_REPORTS, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    expect(Object.keys(AGREED).sort()).toEqual([...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS].map((r) => r.key).sort());
  });

  it("opens each report for exactly its column of the matrix", async () => {
    const { canOpenReport, EXTERNAL_REPORTS, REPORT_DOWNLOADS } = await import("../../src/lib/reports.js");
    const { STAFF_ROLES } = await import("../../src/lib/capabilities.js");
    for (const r of [...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS]) {
      expect(STAFF_ROLES.filter((role) => canOpenReport(role, r)).sort(), r.key).toEqual(AGREED[r.key]);
      for (const nobody of ["member", "exco", null, undefined]) expect(canOpenReport({ role: nobody }, r), `${String(nobody)} ${r.key}`).toBe(false);
    }
  });

  it("a scoped grant opens no report: the Emails admin's list reaches none that lists the membership", async () => {
    const { canOpenReport } = await import("../../src/lib/reports.js");
    for (const key of ["renewals-due", "unplaced-addresses", "directory-listings", "directory-broken-links"] as const) {
      expect(canOpenReport("emails_admin", REPORTS[key]), key).toBe(false);
    }
  });
});

// 🛑 THE PERIOD IS DECIDED TWICE — once in SQL for the report, once in the browser
// for the list a Sales month row drills into — so these pin the two halves to the
// same answer. A period defined twice is a number that disagrees with itself, one
// click apart.
describe("a report period, on both sides of the wire", () => {
  const july = { from: "2026-07-01", to: "2026-07-31" }; // BST
  const jan = { from: "2026-01-01", to: "2026-01-31" }; // GMT

  it("agrees with the query's bounds at every edge, BST and GMT alike", () => {
    const cases: [string, { from: string; to: string }][] = [
      ["2026-06-30T22:59:59Z", july], // 23:59:59 BST, 30 June — out
      ["2026-06-30T23:00:00Z", july], // 00:00 BST, 1 July — in, and the hour a UTC slice loses
      ["2026-06-30T23:30:00Z", july], // 00:30 BST, 1 July — in
      ["2026-07-31T22:59:59Z", july], // 23:59:59 BST, 31 July — in
      ["2026-07-31T23:00:00Z", july], // 00:00 BST, 1 August — out
      ["2025-12-31T23:59:59Z", jan], // GMT, no offset: out
      ["2026-01-01T00:00:00Z", jan], // in
      ["2026-01-31T23:59:59Z", jan], // in
      ["2026-02-01T00:00:00Z", jan], // out
    ];
    for (const [iso, period] of cases) {
      const ts = new Date(iso);
      const { start, endExclusive } = londonDayRange(period.from, period.to);
      const inQuery = ts >= start && ts < endExclusive;
      expect(inReportPeriod(ts, period), `${iso} in ${period.from}..${period.to}`).toBe(inQuery);
    }
  });

  it("puts the first hour of a BST month in that month, not the one before", () => {
    // Slicing the UTC day off the ISO string would leave a payment the July row
    // counts out of the July list.
    expect(inReportPeriod(new Date("2026-06-30T23:30:00Z"), july)).toBe(true);
    expect(new Date("2026-06-30T23:30:00Z").toISOString().slice(0, 10)).toBe("2026-06-30"); // what a UTC slice compares
  });
});
