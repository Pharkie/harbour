import { describe, expect, it } from "vitest";

import { NEWSLETTER } from "../../src/lib/modules.js";
import { landingItem, NAV, NAV_SECTION, navItems, navShows, peopleHome, recordHome, type NavItem } from "../../src/admin/data.js";
import { adminHome, CAPABILITIES, can, conferencesOnly, grantOf, isStaffRole, landingPath, landingSection, opensRecord, OVERVIEW_PATH, reaches, readsPersonEvent, resolveRoles, ROLE_LABELS, roleCan, roleCanEvent, roleReaches, rolesLabel, SECTIONS, STAFF_ROLES, type Who } from "../../src/lib/capabilities.js";
import { allReports, canSeeAnyReport, REPORT_DOWNLOADS } from "../../src/lib/reports.js";
import { CONFERENCE_CATEGORY } from "../../src/lib/event-comp.js";

/** The sections a role reaches at all (`roleReaches`), in the matrix's order. */
const reached = (who: Who) => SECTIONS.filter((s) => roleReaches(who, s));

describe("capabilities matrix", () => {
  it("superadmin can write every section", () => {
    for (const s of ["people", "journal", "events", "emails", "donations", "settings"] as const) {
      expect(roleCan("superadmin", s, "write")).toBe(true);
    }
  });

  it("scoped roles can write only their own section", () => {
    expect(roleCan("events_admin", "events", "write")).toBe(true);
    expect(roleCan("events_admin", "journal", "read")).toBe(false);
    expect(roleCan("journal_admin", "journal", "write")).toBe(true);
    expect(roleCan("journal_admin", "people", "read")).toBe(false);
    expect(roleCan("emails_admin", "emails", "write")).toBe(true);
    expect(roleCan("registration_admin", "people", "write")).toBe(true);
    expect(roleCan("registration_admin", "events", "read")).toBe(false);
  });

  // No People list for the Events admin (row 15, "—"); the Emails admin's list
  // is scoped to an audience's parts, so neither reaches a People section gate,
  // and only the Emails admin has the tab.
  it("Events/Emails admin reach no People gate; only the Emails admin has the list", () => {
    for (const r of ["events_admin", "emails_admin"] as const) {
      expect(roleCan(r, "people", "read")).toBe(false);
      expect(roleCan(r, "people", "write")).toBe(false);
    }
    expect(reaches("emails_admin", "people.list")).toBe(true);
    expect(can("emails_admin", "people.list", "read")).toBe(false);
    expect(reaches("events_admin", "people.list")).toBe(false);
    expect(peopleHome("events_admin")).toBeNull();
    expect(navShows("events_admin", "People")).toBe(false);
    expect(peopleHome("emails_admin")).toBe("/");
    expect(navShows("emails_admin", "People")).toBe(true);
    // Both keep the counting reports, which name their own capability.
    for (const r of ["events_admin", "emails_admin"] as const) expect(navShows(r, "Reports"), r).toBe(true);
  });

  it("only superadmin reaches Settings; Donations only superadmin", () => {
    for (const r of ["events_admin", "journal_admin", "emails_admin", "registration_admin"] as const) {
      expect(roleCan(r, "settings", "read")).toBe(false);
      expect(roleCan(r, "donations", "read")).toBe(false);
    }
  });

  it("member and retired/unknown roles have no access (fail closed)", () => {
    for (const r of ["member", "exco", "admin", "membership_secretary", "", null, undefined]) {
      expect(isStaffRole(r)).toBe(false);
      expect(roleCan({ role: r }, "people", "read")).toBe(false);
    }
  });

  it("the rail holds each role's items; landing is the role's home", () => {
    expect(navItems("events_admin")).toEqual(["Events", "Reports"]); // no People list
    expect(navItems("emails_admin")).toEqual(["People", "Emails", "Reports"]); // the list, scoped
    expect(navItems("journal_admin")).toEqual(["Journal"]);
    expect(navItems("registration_admin")).toEqual(["People", "Reports"]);
    expect(landingSection("events_admin")).toBe("events");
    expect(landingSection("journal_admin")).toBe("journal");
    expect(landingSection("emails_admin")).toBe("emails");
    expect(landingSection("registration_admin")).toBe("people");
    expect(landingSection("superadmin")).toBe("people");
  });

  // Sign-in lands each role where its work is. /admin, the People list, would
  // start the Emails admin (which reaches a scoped list) on the register rather
  // than its campaigns.
  it("sign-in lands each role on its own section", () => {
    const want = {
      superadmin: "/admin",
      registration_admin: "/admin",
      registration_officer: "/admin/renewals",
      treasurer: "/admin/reports",
      events_admin: "/admin/events",
      conference_organiser: "/admin/events",
      emails_admin: "/admin/emails",
      journal_admin: "/admin/journal",
      website_editor: "/admin/website",
      circular_editor: "/admin/reports",
      committee_overview: "/admin/reports/committee-overview",
    } as const satisfies Record<(typeof STAFF_ROLES)[number], string>;
    for (const role of STAFF_ROLES) expect(adminHome(role), role).toBe(want[role]);
    for (const r of ["member", "exco", "", null, undefined]) expect(adminHome({ role: r })).toBe("/admin");
  });

  it("every role can open the page it lands on, so a landing never redirects round again", () => {
    for (const role of STAFF_ROLES) {
      const s = landingSection(role);
      if (s === "people") expect(peopleHome(role), role).toBe(landingPath(role));
      else if (landingPath(role) === "/reports" || landingPath(role) === OVERVIEW_PATH) expect(canSeeAnyReport(role), role).toBe(true);
      else expect(roleReaches(role, s), role).toBe(true);
    }
  });

  // A role lands on a page its own nav holds: the Treasurer's money has no item
  // of its own and lives inside Reports, so it lands on Reports.
  it("every role lands on a page its own nav holds", () => {
    for (const role of STAFF_ROLES) {
      const item = landingItem(role);
      expect(item, role).not.toBeNull();
      expect(navShows(role, item!), role).toBe(true);
    }
  });

  // A record opened by a role without People leads back to its own home.
  it("a person's record leads back only to a section the role's nav holds", () => {
    for (const role of STAFF_ROLES.filter((r) => opensRecord(r))) {
      const home = recordHome(role);
      expect(navShows(role, home.label), role).toBe(true);
    }
    expect(recordHome("events_admin")).toEqual({ label: "Events", path: "/events" });
    expect(recordHome("treasurer")).toEqual({ label: "Reports", path: "/reports" });
    expect(recordHome("registration_officer")).toEqual({ label: "People", path: "/renewals" });
    expect(recordHome("emails_admin")).toEqual({ label: "People", path: "/" });
  });

  it("only superadmin reaches Settings or Donations, the Conference organiser included", () => {
    expect(roleCan("conference_organiser", "settings", "read")).toBe(false);
    expect(roleCan("conference_organiser", "donations", "read")).toBe(false);
  });
});

describe("the Conference organiser (Events admin, conferences only)", () => {
  it("holds no WHOLE-section Events capability, so every section gate refuses it", () => {
    expect(roleCan("conference_organiser", "events", "read")).toBe(false);
    expect(roleCan("conference_organiser", "events", "write")).toBe(false);
  });

  it("acts on a conference and on nothing else", () => {
    expect(roleCanEvent("conference_organiser", CONFERENCE_CATEGORY, "write")).toBe(true);
    expect(roleCanEvent("conference_organiser", CONFERENCE_CATEGORY, "read")).toBe(true);
    for (const category of ["workshop", "webinar", "", null, undefined, "Conference", "annual_conference"]) {
      expect(roleCanEvent("conference_organiser", category, "read"), String(category)).toBe(false);
    }
  });

  it("leaves every other role's answer exactly as roleCan gives it", () => {
    for (const role of STAFF_ROLES.filter((r) => r !== "conference_organiser")) {
      for (const category of [CONFERENCE_CATEGORY, "workshop", null]) {
        expect(roleCanEvent(role, category, "write"), `${role} ${String(category)}`).toBe(roleCan(role, "events", "write"));
      }
      expect(conferencesOnly(role)).toBe(false);
    }
  });

  it("reaches Events alone for the nav and lands there: no People tab", () => {
    expect(conferencesOnly("conference_organiser")).toBe(true);
    expect(roleReaches("conference_organiser", "events")).toBe(true);
    expect(reached("conference_organiser")).toEqual(["events"]);
    expect(landingSection("conference_organiser")).toBe("events");
    expect(roleReaches("conference_organiser", "people")).toBe(false);
    for (const s of ["journal", "emails", "donations", "settings", "website"] as const) expect(roleReaches("conference_organiser", s)).toBe(false);
  });

  it("reads the conference counts, and no other report (the catalogue's side is tests/unit/reports.test.ts)", () => {
    expect(can("conference_organiser", "reports.conferences", "read")).toBe(true);
    expect(can("conference_organiser", "reports.membership-figures", "read")).toBe(false);
    expect(can("conference_organiser", "reports.equality", "read")).toBe(false);
  });

  it("sits below both peers in the role menu", () => {
    expect(STAFF_ROLES.indexOf("conference_organiser")).toBeLessThan(STAFF_ROLES.indexOf("emails_admin"));
    expect(STAFF_ROLES.indexOf("conference_organiser")).toBeLessThan(STAFF_ROLES.indexOf("events_admin"));
    expect(STAFF_ROLES.indexOf("conference_organiser")).toBeGreaterThan(STAFF_ROLES.indexOf("journal_admin"));
  });
});

// The added roles and the relabel (docs/staff-permissions.md decisions 3, 4 and 5).
describe("the Treasurer, the Registration officer and the Membership secretary", () => {
  it("relabels Registration admin, keeping its key, and names the two new roles", () => {
    expect(ROLE_LABELS.registration_admin).toBe("Membership secretary");
    expect(ROLE_LABELS.registration_officer).toBe("Registration officer");
    expect(ROLE_LABELS.treasurer).toBe("Treasurer");
    expect(isStaffRole("registration_officer")).toBe(true);
    expect(isStaffRole("treasurer")).toBe(true);
  });

  it("moves the UKCP file to the Registration officer; the Membership secretary keeps the rest, donations included", () => {
    expect(can("registration_officer", "person.ukcp-file", "edit")).toBe(true);
    expect(can("registration_admin", "person.ukcp-file", "read")).toBe(false);
    expect(roleCan("registration_admin", "people", "write")).toBe(true);
    expect(can("registration_admin", "person.donations", "read")).toBe(true);
    expect(can("registration_admin", "person.ukcp-status", "edit")).toBe(true);
    for (const r of STAFF_ROLES) expect(can(r, "person.ukcp-file", "read"), r).toBe(r === "superadmin" || r === "registration_officer");
  });

  it("gives the Registration officer no section; its People is the renewals queue", () => {
    expect(reached("registration_officer")).toEqual([]);
    expect(landingSection("registration_officer")).toBe("people");
    expect(peopleHome("registration_officer")).toBe("/renewals");
    expect(navShows("registration_officer", "People")).toBe(true);
    expect(navShows("registration_officer", "Reports")).toBe(true);
  });

  // The account page's "Harbour staff access" line names the rail's own items.
  // A list of its own would say "Events, Donations" for an Events admin who is
  // also Treasurer, whose rail reads Events and Reports.
  it("names the rail's items on every staff member's account page", () => {
    expect(navItems(["events_admin", "treasurer"])).toEqual(["Events", "Reports"]);
    for (const r of STAFF_ROLES) expect(navItems(r).length, r).toBeGreaterThan(0);
    expect(navItems({ role: "member" })).toEqual([]);
  });

  // Both open a person's record, drawn with their groups only, though neither
  // has the People list.
  it("opens a record for both, with the Registration officer setting UKCP registered on it", () => {
    for (const r of ["treasurer", "registration_officer"] as const) {
      expect(opensRecord(r), r).toBe(true);
      expect(roleCan(r, "people", "read"), r).toBe(false);
    }
    expect(can("registration_officer", "person.ukcp-status", "edit")).toBe(true);
    expect(can("registration_officer", "person.membership", "read")).toBe(true);
    expect(can("registration_officer", "person.membership", "edit")).toBe(false);
    expect(can("registration_officer", "person.payments", "read")).toBe(false);
    expect(can("treasurer", "person.membership", "read")).toBe(false);
    expect(can("treasurer", "person.contact", "read")).toBe(false);
  });

  it("gives the Treasurer the money, landing there, and no People list", () => {
    expect(reached("treasurer")).toEqual(["donations"]);
    expect(landingSection("treasurer")).toBe("donations");
    expect(roleCan("treasurer", "donations", "read")).toBe(true);
    // Money at edit is the Gift Aid claims it records as filed (decision 3).
    expect(can("treasurer", "money", "edit")).toBe(true);
    expect(roleCan("treasurer", "people", "read")).toBe(false);
    expect(can("treasurer", "person.ukcp-file", "read")).toBe(false);
    expect(peopleHome("treasurer")).toBeNull();
    expect(navShows("treasurer", "People")).toBe(false);
    expect(navShows("treasurer", "Reports")).toBe(true);
  });

  it("sit between the peers and the Membership secretary in the role menu", () => {
    for (const r of ["treasurer", "registration_officer"] as const) {
      expect(STAFF_ROLES.indexOf(r)).toBeGreaterThan(STAFF_ROLES.indexOf("events_admin"));
      expect(STAFF_ROLES.indexOf(r)).toBeLessThan(STAFF_ROLES.indexOf("registration_admin"));
    }
  });

  it("gives every other role the rail its section reach implies", () => {
    // The rail for every role but these two: Reports for whoever reads People or
    // opens a report, otherwise the section's reach. The Emails admin keeps its
    // People tab through the list's own capability, which is scoped and so
    // reaches no People-read gate.
    const before = (r: string, i: NavItem) =>
      i === "Reports"
        ? r === "committee_overview" || roleCan({ role: r }, "people", "read") || [...allReports(), ...REPORT_DOWNLOADS].some((rep) => rep.needs.every((c) => can({ role: r }, c, "read")))
        : i === "People" && r === "emails_admin"
          ? true
          : roleReaches({ role: r }, NAV_SECTION[i]);
    for (const r of STAFF_ROLES.filter((x) => x !== "treasurer" && x !== "registration_officer")) {
      for (const i of NAV) expect(navShows(r, i), `${r} ${i}`).toBe(before(r, i));
    }
  });
});

// One download and nothing else: no section, no People, no record.
describe("the newsletter editor", () => {
  it("reaches Website as its own slice only, and holds no row of a person", () => {
    // A scoped grant: `roleCan` answers no, so every Website gate nobody taught about the Circular refuses it.
    expect(reached("circular_editor")).toEqual(["website"]);
    for (const level of ["read", "write"] as const) expect(roleCan("circular_editor", "website", level)).toBe(false);
    for (const cap of CAPABILITIES) expect(can("circular_editor", cap, "read"), cap).toBe(cap === "reports.postal-list");
    expect(opensRecord("circular_editor")).toBe(false);
    expect(peopleHome("circular_editor")).toBeNull();
  });

  it("lands on Reports, the one item in its rail", () => {
    expect(adminHome("circular_editor")).toBe("/admin/reports");
    expect(canSeeAnyReport("circular_editor")).toBe(true);
    expect(navItems("circular_editor")).toEqual(["Website", "Reports"]);
  });

  it("follows the Committee overview in the role menu, and any other role held decides the landing", () => {
    expect(STAFF_ROLES[0]).toBe("committee_overview");
    expect(STAFF_ROLES[1]).toBe("circular_editor");
    expect(adminHome(["circular_editor", "website_editor"])).toBe("/admin/website");
    expect(rolesLabel(["website_editor", "circular_editor"])).toBe(`${NEWSLETTER.name} editor, Website editor`);
  });
});

describe("several roles: a person's access is the sum of their roles", () => {
  it("answers from every role held, and lands on the top role's section", () => {
    const both = ["events_admin", "treasurer"] as const;
    expect(roleCan(both, "events", "write")).toBe(true);
    expect(can(both, "person.payments", "read")).toBe(true);
    expect(can("events_admin", "person.payments", "read")).toBe(false);
    expect(reached(both)).toEqual(["events", "donations"]);
    expect(landingSection(both)).toBe("donations");
    expect(rolesLabel(both)).toBe("Events admin, Treasurer");
    // The one pair of scopes neither covers: the attendance an audience is built from is kept.
    expect(grantOf(["conference_organiser", "emails_admin"], "person.events")).toEqual({ level: "read", scope: "audience" });
  });

  it("reads a person's events role by role, so two scopes of them show what either shows", () => {
    const row = (conference: boolean, attendance: boolean) => ({ conference, attendance });
    const both = ["conference_organiser", "emails_admin"] as const;
    expect(readsPersonEvent(both, row(true, false)), "a talk at a conference").toBe(true);
    expect(readsPersonEvent(both, row(false, true)), "a place at a workshop").toBe(true);
    expect(readsPersonEvent(both, row(false, false)), "a talk at a workshop").toBe(false);
    // Each role alone reads its own part and no more.
    expect(readsPersonEvent("conference_organiser", row(false, true))).toBe(false);
    expect(readsPersonEvent("emails_admin", row(true, false))).toBe(false);
    // A whole grant reads every row; no grant, none.
    expect(readsPersonEvent(["conference_organiser", "registration_admin"], row(false, false))).toBe(true);
    expect(readsPersonEvent("treasurer", row(true, true))).toBe(false);
    expect(readsPersonEvent(null, row(true, true))).toBe(false);
  });

  it("reads a person's roles from their rows alone, in order, staff roles only", () => {
    expect(resolveRoles(["treasurer", "events_admin", "treasurer"])).toEqual(["events_admin", "treasurer"]);
    expect(resolveRoles([])).toEqual([]);
    expect(resolveRoles(["exco", "member"])).toEqual([]);
  });
});
