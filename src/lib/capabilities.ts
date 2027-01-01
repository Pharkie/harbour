// Who can see and do what in the admin: the single source of truth. Pure (no
// db/env), so the service layer (assertSection, assertCan) and the admin SPA
// (nav, landing, panel-hiding) import the same table.
//
// Ten staff roles and non-staff `member`. `exco`, a retired enum value, and
// any unknown role are non-staff (no access): fail closed.
//
// THE TABLE IS `ACCESS`: role × CAPABILITY, where a capability names a kind of
// information about a person (a row of docs/staff-permissions.md's matrix) or a
// section's own work. Section access is DERIVED from it (`sectionAccess`).
// docs/access-matrix.md is generated from ACCESS, and
// tests/unit/access-table.test.ts pins it.
//
// A person's record is built by capability, not by section: each field of it
// belongs to one row of the matrix (MEMBER_FIELD_ACCESS in lib/member-admin.ts),
// and the record carries only the rows the role may read. So do the list
// tools: the People list's rows and facets (LIST_FIELD_ACCESS in
// lib/people-list.ts), the map, duplicates and the erasure list each ask their
// own capabilities. So does every report: each names the capabilities it shows
// (`needs` in lib/reports.ts), the postal list one of its own, and no report
// asks a section.

import { CONFERENCE_CATEGORY } from "./event-comp.js";
import { moduleOffPath, moduleOn, NEWSLETTER, type ModuleName } from "./modules.js";

export const SECTIONS = ["people", "journal", "events", "emails", "donations", "settings", "website"] as const;
export type Section = (typeof SECTIONS)[number];

export type Level = "read" | "write";
/**
 * A role's access to a whole section, derived from ACCESS by `sectionAccess`.
 *
 * `conferences` is the one SCOPED answer: write, but only on the events whose
 * category is Conference (the Conference organiser role, #730).
 * 🛑 IT IS NOT A LEVEL, AND `roleCan` ANSWERS NO FOR IT. Every
 * `assertSection(actor, "events", …)` therefore refuses a Conference organiser,
 * so an Events action nobody taught about conferences fails CLOSED. The actions
 * that are taught ask `roleCanEvent` with the event's category, through
 * `services/event-access.ts`.
 */
export type SectionAccess = "none" | "read" | "write" | "conferences" | "circular";

export type StaffRole =
  | "superadmin"
  | "events_admin"
  | "conference_organiser"
  | "journal_admin"
  | "emails_admin"
  | "registration_admin"
  | "registration_officer"
  | "treasurer"
  | "website_editor"
  | "circular_editor"
  | "committee_overview";
/**
 * ASCENDING access, and the order every role menu renders in: with "member"
 * prepended it runs least powerful to most, so the menu reads as a scale.
 *
 * committee_overview leads: the Society's figures as totals and trends, and
 * no row of a person (`reports.committee-overview`), for an officer who leads
 * rather than administers. circular_editor follows: one file and nothing else, the newsletter's
 * postal list (`reports.postal-list`), so whoever posts the Circular needs no
 * login that opens a record or a list. website_editor follows, the other role
 * that sees no person record at all: it reaches the public site's words,
 * documents and images and nothing else (docs/website-editing.md), so fixing a
 * typo needs no login that can read member records.
 *
 * journal_admin and conference_organiser have no People tab, only the name
 * search a picker uses (#741). conference_organiser, an Events admin with every
 * event but the conferences taken away, sits below the two peers, emails_admin
 * and events_admin (alphabetical), which each own one section and read part of
 * every person. treasurer and registration_officer (#750) each
 * read a narrow part of every person (the money; the UKCP file) and cannot
 * write a person record. registration_admin, the Membership secretary, is the
 * first role that can; superadmin can do everything.
 */
export const STAFF_ROLES: StaffRole[] = ["committee_overview", "circular_editor", "website_editor", "journal_admin", "conference_organiser", "emails_admin", "events_admin", "treasurer", "registration_officer", "registration_admin", "superadmin"];

/** A role whose whole work is one optional module's (lib/modules.ts). */
const ROLE_MODULE: Partial<Record<StaffRole, ModuleName>> = { registration_officer: "ukcp", journal_admin: "journal", circular_editor: "circular" };

/** The roles offered here, in STAFF_ROLES order: none whose module is off.
 *  One a person already holds stays theirs (and on their ticks). */
export const OFFERED_STAFF_ROLES: readonly StaffRole[] = STAFF_ROLES.filter((r) => moduleOn(ROLE_MODULE[r]));

// Human label for a role (UI: account menu, role-edit, member detail).
//
// `registration_admin` is LABELLED Membership secretary (decision 4): the key
// stays, because it is stored on every staff member's row and named in the
// audit log, and a rename would be a destructive migration for a word.
export const ROLE_LABELS: Record<StaffRole | "member", string> = {
  superadmin: "Superadmin",
  events_admin: "Events admin",
  conference_organiser: "Conference organiser",
  journal_admin: "Journal admin",
  emails_admin: "Emails admin",
  registration_admin: "Membership secretary",
  registration_officer: "Registration officer",
  treasurer: "Treasurer",
  website_editor: "Website editor",
  circular_editor: `${NEWSLETTER.name} editor`,
  committee_overview: "Committee overview",
  member: "Member",
};

// Human label for a section. Here rather than in the admin bundle because the
// member's own account page names the sections a staff member can reach, and a
// second copy in src/admin is exactly how two screens start disagreeing.
export const SECTION_LABELS: Record<Section, string> = {
  people: "People",
  journal: "Journal",
  events: "Events",
  emails: "Emails",
  donations: "Donations",
  settings: "Settings",
  website: "Website",
};

/**
 * THE CAPABILITIES (docs/staff-permissions.md §2.5). First one per kind of
 * information about a person, in the order of the rows of that doc's Part 1
 * matrix; then the whole-list tools; then each section's own work; then the
 * reports that count rather than name; then the newsletter's postal
 * list, the one file that names people and has a capability of its own.
 */
export const CAPABILITIES = [
  "person.basic",
  "person.contact",
  "person.private",
  "person.listing",
  "person.membership",
  "person.payments",
  "person.donations",
  "person.ukcp-status",
  "person.ukcp-file",
  "person.comms",
  "person.notes",
  "person.events",
  "person.records",
  "person.signin",
  "people.list",
  "people.export",
  "events",
  "journal",
  "emails",
  "website",
  "money",
  "settings",
  "reports.membership-figures",
  "reports.equality",
  "reports.events",
  "reports.conferences",
  "reports.postal-list",
  "reports.committee-overview",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Each capability in the committee's words: what docs/access-matrix.md prints. */
export const CAPABILITY_LABELS: Record<Capability, string> = {
  "person.basic": "Name and email",
  "person.contact": "Home address and phone",
  "person.private": "Private details",
  "person.listing": "Find a therapist listing",
  "person.membership": "Membership",
  "person.payments": "Payments",
  "person.donations": "Donations and Gift Aid",
  "person.ukcp-status": "UKCP registration status",
  "person.ukcp-file": "The UKCP file",
  "person.comms": "Emails and preferences",
  "person.notes": "Staff notes",
  "person.events": "Their events",
  "person.records": "Record history and data requests",
  "person.signin": "Sign-in and staff access",
  // The whole list only. The map is row 2's ("their pin on the staff map"), so
  // it follows Home address and phone as well (listMembersForMap).
  "people.list": "The whole list",
  "people.export": "Downloading lists",
  events: "Events",
  journal: "Journal",
  emails: "Emails (campaigns)",
  website: "Website",
  money: "Money: payments, donations, sales, Gift Aid",
  settings: "Settings: tiers, system emails, audit log",
  "reports.membership-figures": "Counting reports: membership breakdown, over time, by country",
  "reports.equality": "Equality monitoring (totals and typed answers, no names)",
  "reports.events": "Events report: tickets, attendance and income per event",
  "reports.conferences": "Conference reports (counts only): tickets sold per conference, year on year",
  "reports.postal-list": `${NEWSLETTER.name} postal list: name and postal address of every active member`,
  "reports.committee-overview": "Committee overview: the Society's figures as totals, no names",
};

export type Access = "none" | "read" | "edit";
export type AccessLevel = Exclude<Access, "none">;
/**
 * The two ways a grant can reach PART of a capability:
 *   - `conferences`: only where the event is a conference (#730).
 *   - `audience`: only the facts an Emails admin builds an audience from
 *     (AUDIENCE_PARTS below): tier, status and country of the membership,
 *     registered with UKCP or not, and event attendance (decision 1, note 6).
 */
export type Scope = "conferences" | "audience" | "circular";
/**
 * One cell of ACCESS. A SCOPED grant reaches part of a capability only (#730's
 * conferences, generalised). `can` answers NO to it; only a gate that reads the
 * record, such as `assertEventAccess` or the person record's own builder, can
 * say yes.
 */
export type Grant = Access | { readonly level: AccessLevel; readonly scope: Scope };
/** One role's row of ACCESS. */
export type Grants = Readonly<Record<Capability, Grant>>;

const CONFERENCES_EDIT: Grant = { level: "edit", scope: "conferences" };
const CONFERENCES_READ: Grant = { level: "read", scope: "conferences" };
const AUDIENCE_READ: Grant = { level: "read", scope: "audience" };
/** The Circular editor's slice of Website: its own pages and its two folders (lib/role-homes.ts). */
const CIRCULAR_EDIT: Grant = { level: "edit", scope: "circular" };

/** What the `audience` scope reaches of each capability it is used on, in the
 *  committee's words (the Emails admin's cells of the agreed matrix). The list
 *  is scoped to the parts above and the first row: "Build audiences from rows
 *  1, 5, 8, 12" (note 6). */
export const AUDIENCE_PARTS = {
  "person.membership": "tier, status, country",
  "person.ukcp-status": "registered or not",
  "person.events": "attendance",
  // UKCP registered only where UKCP runs (lib/modules.ts).
  "people.list": `name and email, tier, status, country, ${moduleOn("ukcp") ? "UKCP registered, " : ""}attendance`,
} as const satisfies Partial<Record<Capability, string>>;

/**
 * THE TABLE: role × capability.
 *
 * 🛑 IT IS THE ACCESS HARBOUR ENFORCES, NOT QUITE THE AGREED MATRIX
 * (docs/staff-permissions.md Part 1). Where they differ:
 *   - a People-write role holds all of People, except that payments and
 *     donations are records it reads, and sign-in and staff access are the
 *     superadmin's alone;
 *   - the UKCP file is the superadmin's and the Registration officer's only
 *     (decision 4). The Membership secretary (`registration_admin`) keeps
 *     everything else, the registration status included.
 * tests/unit/access-table.test.ts pins every cell.
 *
 * Every cell is stated, so a new capability is a type error until each role
 * has been decided. Fail closed: `can` answers no to anything not here.
 */
export const ACCESS: Readonly<Record<StaffRole, Grants>> = {
  superadmin: {
    "person.basic": "edit",
    "person.contact": "edit",
    "person.private": "edit",
    "person.listing": "edit",
    "person.membership": "edit",
    "person.payments": "read",
    "person.donations": "read",
    "person.ukcp-status": "edit",
    "person.ukcp-file": "edit",
    "person.comms": "edit",
    "person.notes": "edit",
    "person.events": "read",
    "person.records": "edit",
    "person.signin": "edit",
    "people.list": "edit",
    "people.export": "read",
    events: "edit",
    journal: "edit",
    emails: "edit",
    website: "edit",
    money: "edit",
    settings: "edit",
    "reports.membership-figures": "read",
    "reports.equality": "read",
    "reports.events": "read",
    "reports.conferences": "read",
    "reports.postal-list": "read",
    "reports.committee-overview": "read",
  },
  // Labelled Membership secretary (ROLE_LABELS). Everything about a person but
  // the UKCP file (decision 4), donations included (decision 5).
  registration_admin: {
    "person.basic": "edit",
    "person.contact": "edit",
    "person.private": "edit",
    "person.listing": "edit",
    "person.membership": "edit",
    "person.payments": "read",
    "person.donations": "read",
    "person.ukcp-status": "edit",
    "person.ukcp-file": "none",
    "person.comms": "edit",
    "person.notes": "edit",
    "person.events": "read",
    "person.records": "edit",
    "person.signin": "none",
    "people.list": "edit",
    "people.export": "read",
    events: "none",
    journal: "none",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "read",
    "reports.equality": "read",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "read",
    "reports.committee-overview": "none",
  },
  // The UKCP file, the renewals queue and the CPD report (decision 4): the
  // declarations are criminal-offence and health data. Of the rest of a person,
  // the agreed matrix's name, email and membership to read, and the
  // registration status to set. It opens a person's record, drawn with those
  // groups only, and no People list: its People is the renewals queue.
  registration_officer: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "read",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "edit",
    "person.ukcp-file": "edit",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // All the money (decision 3): payments, donations, sales, Gift Aid, and a
  // payer's or donor's name and email on those lists. It opens a person's
  // record (the payer on a payment), drawn with those groups only, and no
  // People list. Money at edit is the Gift Aid claims it records as filed;
  // nothing else in the money is edited in Harbour.
  treasurer: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "read",
    "person.donations": "read",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "none",
    website: "none",
    money: "edit",
    settings: "none",
    "reports.membership-figures": "read",
    "reports.equality": "none",
    "reports.events": "read",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // Name, email, member or not, and what they have done with the Society's
  // events (decision 1). No People list or map (row 15, "—"): it
  // finds a person by name or email in the search, and opens their record.
  events_admin: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "read",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "edit",
    journal: "none",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "read",
    "reports.equality": "none",
    "reports.events": "read",
    "reports.conferences": "read",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // An Events admin for conferences only (see SectionAccess above). Of People,
  // only what picking a person needs: name, email and member or not, through
  // the narrow lookup (services/people-lookup.ts). No People tab, no record, no
  // History (#741). Its people are the conference's own: attendees, speakers,
  // proposers. Of the reports, only the conference counts
  // (`reports.conferences`, #760): no section it reaches opens any other,
  // because `roleCan` answers no to its scoped Events.
  conference_organiser: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": CONFERENCES_READ,
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: CONFERENCES_EDIT,
    journal: "none",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "read",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // Name, email and member or not; of the rest, what an audience is built
  // from; and a person's emails and preferences, to answer "did she get it?"
  // (decision 1). The People list carries the first row and the audience's
  // parts, and nothing else (note 6): no map, duplicates or erasure
  // list, and no filtering by payments, donations, the listing or the UKCP file.
  emails_admin: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": AUDIENCE_READ,
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": AUDIENCE_READ,
    "person.ukcp-file": "none",
    "person.comms": "read",
    "person.notes": "none",
    "person.events": AUDIENCE_READ,
    "person.records": "none",
    "person.signin": "none",
    "people.list": AUDIENCE_READ,
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "edit",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "read",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // The name search that links an issue's editors to people (#741). No member
  // record at any level.
  journal_admin: {
    "person.basic": "read",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "edit",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // Nothing about a person at ANY level. See STAFF_ROLES above.
  website_editor: {
    "person.basic": "none",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "none",
    website: "edit",
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "none",
  },
  // The postal list and nothing else. It holds no row of a person, so it opens
  // no record, list, search or picker; the names and postal addresses reach it
  // only inside the file, which records an Activity line each time.
  circular_editor: {
    "person.basic": "none",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "none",
    website: CIRCULAR_EDIT,
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "read",
    "reports.committee-overview": "none",
  },
  // Figures only, never a person: counts, totals and trends of the Society's
  // membership, income, events and journal readership, with any small count
  // withheld. It holds no row of a person, so it opens no record, list, search,
  // picker, payment, booking or download, and no API key or MCP tool can reach
  // one through it. For an officer who leads rather than administers (Chair).
  committee_overview: {
    "person.basic": "none",
    "person.contact": "none",
    "person.private": "none",
    "person.listing": "none",
    "person.membership": "none",
    "person.payments": "none",
    "person.donations": "none",
    "person.ukcp-status": "none",
    "person.ukcp-file": "none",
    "person.comms": "none",
    "person.notes": "none",
    "person.events": "none",
    "person.records": "none",
    "person.signin": "none",
    "people.list": "none",
    "people.export": "none",
    events: "none",
    journal: "none",
    emails: "none",
    website: "none",
    money: "none",
    settings: "none",
    "reports.membership-figures": "none",
    "reports.equality": "none",
    "reports.events": "none",
    "reports.conferences": "none",
    "reports.postal-list": "none",
    "reports.committee-overview": "read",
  },
};

type Cover = Partial<Record<Capability, AccessLevel>>;

/**
 * WHAT A SECTION GATE STANDS FOR: the capabilities `assertSection` and
 * `roleCan` ask for at each level of a section.
 *
 * 🛑 A SECTION'S LEVEL IS DERIVED FAIL CLOSED. A role reaches a section at a
 * level only if it holds EVERY capability in that level's cover, so narrowing
 * a column (a new role, a role losing a row) makes the section gates refuse
 * rather than leak. A change that narrows a column moves the gates concerned
 * to `assertCan` and takes their capability out of the cover here.
 *
 * People-READ STANDS FOR THE WHOLE LIST, and is asked only by the tiers
 * screen's read and the People nav. A person's record, History, email
 * preferences, work locations, erasure requests, free-year application, the
 * list tools (the list, the map, duplicates, the erasure list) and the reports
 * that name members ask their own capabilities, so a role holding only part of
 * the list (the Emails admin's audience scope) reaches the list and none of
 * these gates.
 *
 * The UKCP file is in NEITHER People cover, so People-write does not reach it:
 * its gates ask `assertCan(actor, "person.ukcp-file", …)`
 * (services/accreditation.ts, the CPD report).
 *
 * Sign-in and staff access (`person.signin`) is in neither People cover: it is
 * the superadmin's alone, and every sign-in ACTION is `assertSuperadmin`.
 *
 * `person.events` is covered at write only: getMemberHistory narrows the
 * events in its own query for the Conference organiser (#730), so its
 * People-read gate does not stand for them.
 */
export const SECTION_COVERS: Readonly<Record<Section, Readonly<Record<Level, Cover>>>> = {
  people: {
    read: {
      "person.basic": "read",
      "people.list": "read",
    },
    write: {
      "person.basic": "edit",
      "person.contact": "edit",
      "person.private": "edit",
      "person.listing": "edit",
      "person.membership": "edit",
      "person.payments": "read",
      "person.donations": "read",
      "person.ukcp-status": "edit",
      "person.comms": "edit",
      "person.notes": "edit",
      "person.events": "read",
      "person.records": "edit",
      "people.list": "edit",
      "people.export": "read",
    },
  },
  journal: { read: { journal: "read" }, write: { journal: "edit" } },
  events: { read: { events: "read" }, write: { events: "edit" } },
  emails: { read: { emails: "read" }, write: { emails: "edit" } },
  donations: { read: { money: "read" }, write: { money: "edit" } },
  settings: { read: { settings: "read" }, write: { settings: "edit" } },
  website: { read: { website: "read" }, write: { website: "edit" } },
};

const RANK: Record<Access, number> = { none: 0, read: 1, edit: 2 };

/**
 * THE CAPABILITIES AN OPTIONAL MODULE OWNS (lib/modules.ts). With the module
 * off, nobody holds them (`can`, `grantOf`): every gate that asks them refuses
 * and every field they cover is left out of a record, a list and an export.
 * A section's cover skips them, so People at Edit stays People at Edit.
 */
const CAPABILITY_MODULE: Partial<Record<Capability, ModuleName>> = {
  "person.ukcp-status": "ukcp",
  "person.ukcp-file": "ukcp",
  journal: "journal",
  "reports.postal-list": "circular",
};

/** Whether `cap` is held by anyone here: false when its module is off. */
export function capabilityOn(cap: Capability): boolean {
  return moduleOn(CAPABILITY_MODULE[cap]);
}

/** Every capability in `cover` held at its level; with `scope`, held scoped to
 *  it. An empty cover holds for nobody: fail closed. A capability whose module
 *  is off here is not asked (`capabilityOn`). */
function holds(grants: Grants, cover: Cover, scope?: Scope): boolean {
  const entries = (Object.entries(cover) as [Capability, AccessLevel][]).filter(([cap]) => capabilityOn(cap));
  return (
    entries.length > 0 &&
    entries.every(([cap, level]) => {
      const g: Grant | undefined = grants[cap];
      if (scope) return typeof g === "object" && g.scope === scope && RANK[g.level] >= RANK[level];
      return typeof g === "string" && RANK[g] >= RANK[level];
    })
  );
}

/**
 * A row of grants' access to `section` as a whole: write if it holds the
 * section's write cover, read if its read cover, `conferences` if it holds
 * the write cover scoped to conferences, otherwise none. Takes a row rather
 * than a role: a person holding several roles is answered from the sum of
 * their rows (`grantsOf`).
 */
export function deriveSectionAccess(grants: Grants, section: Section): SectionAccess {
  const cover = SECTION_COVERS[section];
  if (holds(grants, cover.write)) return "write";
  if (holds(grants, cover.read)) return "read";
  if (holds(grants, cover.write, "conferences")) return "conferences";
  if (section === "website" && holds(grants, cover.write, "circular")) return "circular";
  return "none";
}

// Where each role's work is: where opening Harbour lands it (`adminHome`), and where
// it is sent when it hits a section it can't reach.
const LANDING: Record<StaffRole, Section> = {
  superadmin: "people",
  events_admin: "events",
  conference_organiser: "events",
  journal_admin: "journal",
  emails_admin: "emails",
  registration_admin: "people",
  // Its People is the renewals queue, not the list: src/admin resolves the path.
  registration_officer: "people",
  treasurer: "donations",
  website_editor: "website",
  // Donations' path is the Reports index (SECTION_PATH), where the postal list
  // is; the role reaches no section, and the index opens on what is on it.
  circular_editor: "donations",
  // Its one page is under Reports (SECTION_PATH's donations path), which
  // `landingPath` goes straight past.
  committee_overview: "donations",
};

/** The Committee overview's page, inside the admin (basename /admin). */
export const OVERVIEW_PATH = "/reports/committee-overview";

const SECTION_RANK: Record<Exclude<SectionAccess, "conferences" | "circular">, number> = { none: 0, read: 1, write: 2 };

export function isStaffRole(role: string | null | undefined): role is StaffRole {
  // An own key, not `in`: `"constructor" in {}` is true. Not Object.hasOwn,
  // which this module's admin-bundle readers on an older Safari lack.
  return role != null && Object.prototype.hasOwnProperty.call(ACCESS, role);
}

/**
 * Whose access a question is about: one role, the roles a person holds, or
 * whatever carries them (an actor, the admin's signed-in staff member).
 *
 * 🛑 A PERSON'S ACCESS IS THE SUM OF THEIR ROLES (decision 6), so every helper
 * below takes this and not a role string. A bare string is a role only when it
 * is typed as one: a person's `role` field is their top role alone, and passing
 * it would answer for that role and not the others they hold. An object
 * without `roles` holds its one `role` (a test's stub actor).
 */
export type Who = StaffRole | readonly StaffRole[] | { readonly role?: string | null; readonly roles?: readonly StaffRole[]; readonly viaKey?: { readonly grants?: KeyGrants } } | null | undefined;

/** An API key's own grants (lib/api-key-grants.ts): each capability it names at
 *  read or edit; anything absent is no access. */
export type KeyGrants = Readonly<Partial<Record<Capability, AccessLevel>>>;

/** One capability's cell for a keyed request: the owner's cell lowered to the
 *  key's level. A scope stays a scope. */
function keyCell(owner: Grant, key: AccessLevel | undefined): Grant {
  if (!key) return "none";
  if (typeof owner === "string") return RANK[owner] <= RANK[key] ? owner : key;
  return RANK[owner.level] <= RANK[key] ? owner : { level: key, scope: owner.scope };
}

/** The key behind `who`, when the question is asked for a keyed request. */
function keyOf(who: Who): { readonly grants?: KeyGrants } | undefined {
  return who != null && typeof who === "object" && !Array.isArray(who) ? (who as { readonly viaKey?: { readonly grants?: KeyGrants } }).viaKey : undefined;
}

/** The staff roles `who` holds; none for a member or an unknown role. */
export function rolesOf(who: Who): StaffRole[] {
  if (who == null) return [];
  if (typeof who === "string") return isStaffRole(who) ? [who] : [];
  if (Array.isArray(who)) return (who as readonly string[]).filter(isStaffRole);
  const one = who as { readonly role?: string | null; readonly roles?: readonly StaffRole[] };
  if (one.roles) return one.roles.filter(isStaffRole);
  return isStaffRole(one.role) ? [one.role] : [];
}

/**
 * Whether `who` holds staff roles and every one of them is the Committee
 * overview: figures, and no person. The "any staff role" gates (`assertStaff`:
 * saved views, the institutions list) refuse it, so nothing a person's data
 * can ride on is open to it.
 */
export function figuresOnly(who: Who): boolean {
  const roles = rolesOf(who);
  return roles.length > 0 && roles.every((r) => r === "committee_overview");
}

/** True if `who` holds `role` among their roles. */
export const holdsRole = (who: Who, role: StaffRole): boolean => rolesOf(who).includes(role);

/** The most powerful of `roles` (last in STAFF_ROLES), or undefined for none. */
export function topRole(roles: readonly string[]): StaffRole | undefined {
  let top: StaffRole | undefined;
  for (const r of roles) if (isStaffRole(r) && (top === undefined || STAFF_ROLES.indexOf(r) > STAFF_ROLES.indexOf(top))) top = r;
  return top;
}

/**
 * A person's roles, from their `member_roles` rows (`held`), in STAFF_ROLES
 * order. Anything not a staff role is dropped, so a stray value can never
 * grant access.
 */
export function resolveRoles(held: readonly string[]): StaffRole[] {
  return [...new Set(held.filter(isStaffRole))].sort((a, b) => STAFF_ROLES.indexOf(a) - STAFF_ROLES.indexOf(b));
}

/** The roles' labels in STAFF_ROLES order, joined: "Events admin, Treasurer".
 *  "Member" for none. */
export function rolesLabel(who: Who): string {
  const roles = rolesOf(who);
  if (roles.length === 0) return ROLE_LABELS.member;
  return STAFF_ROLES.filter((r) => roles.includes(r))
    .map((r) => ROLE_LABELS[r])
    .join(", ");
}

const levelOf = (g: Grant): Access => (typeof g === "string" ? g : g.level);

/**
 * Two grants of one capability, summed: the one that covers the other. A
 * whole grant covers a scoped one at its level or below; two scopes of one
 * kind, the higher level.
 *
 * Where neither covers the other, a whole grant is kept over a scope above it
 * (no two roles meet that way today), since every gate but a record's own
 * builder asks `can`. Of two scopes, only `person.events` meets that way: the
 * Conference organiser's conferences and the Emails admin's attendance. The
 * sum keeps the attendance, which a People list and audiences are built from
 * (the Conference organiser has neither). A History, which shows both, asks
 * role by role (`readsPersonEvent`).
 */
function sumGrant(a: Grant, b: Grant): Grant {
  if (typeof a === "string" && RANK[a] >= RANK[levelOf(b)]) return a;
  if (typeof b === "string" && RANK[b] >= RANK[levelOf(a)]) return b;
  if (a === "none") return b;
  if (b === "none") return a;
  if (typeof a === "string") return a;
  if (typeof b === "string") return b;
  if (a.scope === b.scope) return RANK[a.level] >= RANK[b.level] ? a : b;
  return a.scope === "audience" ? a : b;
}

// A set of roles' summed row, computed once per set.
const SUMS = new Map<string, Grants>();

/** `who`'s row of grants: their one role's row of ACCESS, or the sum of their
 *  roles' rows. Null for no staff role. */
export function grantsOf(who: Who): Grants | null {
  const roles = rolesOf(who);
  if (roles.length === 0) return null;
  // 🛑 A KEYED REQUEST: the owner's row, each cell lowered to the key's grant.
  // A key without grants reaches nothing (fail closed).
  const viaKey = keyOf(who);
  if (viaKey) {
    const owner = grantsOf(roles)!;
    const grants = viaKey.grants ?? {};
    return Object.fromEntries(CAPABILITIES.map((cap) => [cap, keyCell(owner[cap], grants[cap])])) as unknown as Grants;
  }
  if (roles.length === 1) return ACCESS[roles[0]!];
  const key = [...new Set(roles)].sort().join(" ");
  let sum = SUMS.get(key);
  if (!sum) {
    sum = Object.fromEntries(CAPABILITIES.map((cap) => [cap, roles.map((r) => ACCESS[r][cap] ?? "none").reduce(sumGrant)])) as unknown as Grants;
    SUMS.set(key, sum);
  }
  return sum;
}

/** `who`'s access to `section` as a whole, derived from their row (see
 *  SECTION_COVERS). Non-staff and unknown roles: none. */
export function sectionAccess(who: Who, section: Section): SectionAccess {
  const grants = grantsOf(who);
  return grants ? deriveSectionAccess(grants, section) : "none";
}

/**
 * Whether `who` reads one row of what a person has done with the Society's
 * events: a place booked or attended is `attendance`; a talk, hosting,
 * organising and a proposal are not.
 *
 * 🛑 ASKED OF EACH ROLE'S OWN CELL, NOT THE SUM. The summed cell keeps one of
 * two scopes (`sumGrant`), so a person holding the Conference organiser and the
 * Emails admin would lose one role's part: here they read a conference's rows
 * in full AND attendance at every event, what each role reads on its own.
 */
export function readsPersonEvent(who: Who, row: { readonly conference: boolean; readonly attendance: boolean }): boolean {
  const key = keyOf(who);
  if (key && !key.grants?.["person.events"]) return false;
  return rolesOf(who).some((role) => {
    const g = ACCESS[role]["person.events"];
    if (typeof g === "string") return g !== "none";
    return (g.scope === "conferences" && row.conference) || (g.scope === "audience" && row.attendance);
  });
}

/**
 * True if `who` holds `cap` at `level` (edit implies read).
 *
 * 🛑 A SCOPED GRANT ANSWERS NO, like `roleCan` for `conferences`: part of a
 * capability is not the capability. Unknown roles and capabilities answer no.
 */
export function can(who: Who, cap: Capability, level: AccessLevel): boolean {
  const g: Grant | undefined = grantOf(who, cap);
  return typeof g === "string" && RANK[g] >= RANK[level];
}

/** `who`'s cell for `cap`, scoped or not; `none` for anything unknown. For
 *  a gate that reads the record and so can honour a scope (the person record's
 *  builder); every other gate asks `can`. */
export function grantOf(who: Who, cap: Capability): Grant {
  if (!capabilityOn(cap)) return "none";
  return grantsOf(who)?.[cap] ?? "none";
}

/**
 * The role holds at least PART of `cap`: the whole of it, or a scope of it.
 *
 * 🛑 ONLY FOR A GATE WHOSE BUILDER HONOURS THE SCOPE. The People list sends an
 * audience-scoped role the first row and the audience's parts (`rowFor`,
 * lib/people-list.ts). A gate that cannot cut asks `can`, which answers no to
 * a scope.
 */
export function reaches(who: Who, cap: Capability): boolean {
  return grantOf(who, cap) !== "none";
}

const PERSON_CAPS = CAPABILITIES.filter((c): c is Extract<Capability, `person.${string}`> => c.startsWith("person."));

/**
 * Whether a person's RECORD opens for this role at all: the record screen,
 * `/api/members/<id>` and its History.
 *
 * 🛑 THE PICKER'S FOUR FACTS ARE NOT A RECORD. A role holding only
 * `person.basic` (the Journal admin, the Conference organiser) picks a person
 * through the lookup and has no record to open (#741). A record opens for a
 * role that may read at least one more kind of information about a person,
 * WHOLE. A scoped grant does not count: the organiser's conferences are on the
 * conference's own screens.
 *
 * No exception for a role without the People list: the Registration officer
 * and the Treasurer open a record from their own queues, drawn with only the
 * groups they read (#750).
 */
export function opensRecord(who: Who): boolean {
  return can(who, "person.basic", "read") && PERSON_CAPS.some((c) => c !== "person.basic" && can(who, c, "read"));
}

/**
 * Whether one person's payments open from their record: the money list
 * filtered to them, and each of their payments. Asks what the record's own
 * ledger asks, Payments and Donations to read, so the Membership secretary
 * follows a record's totals there without the whole list, which stays the
 * `donations` section's (services/donations.ts).
 */
export function readsPersonMoney(who: Who): boolean {
  return can(who, "person.payments", "read") && can(who, "person.donations", "read");
}

/** True if `role` can act on the WHOLE of `section` at `level` (write implies
 *  read). A scoped capability is not the whole section: see `roleCanEvent`. */
export function roleCan(who: Who, section: Section, level: Level): boolean {
  const cap = sectionAccess(who, section);
  return cap !== "conferences" && cap !== "circular" && SECTION_RANK[cap] >= SECTION_RANK[level];
}

/** The role reaches at least PART of `section`: the nav item, the route and
 *  the section's shared lookups (venues, pictures). Never enough
 *  to act on a particular record; that is `roleCan` or `roleCanEvent`. */
export function roleReaches(who: Who, section: Section): boolean {
  return sectionAccess(who, section) !== "none";
}

/**
 * The Circular editor's slice of Website: its own pages and its two folders,
 * and nothing else of the section. `roleCan` answers no to it (every Website
 * gate nobody taught about the Circular refuses it); the gates that are taught
 * ask this, with the pages and folders from lib/role-homes.ts.
 */
export function circularScoped(who: Who, level: Level = "write"): boolean {
  const g = grantOf(who, "website");
  return typeof g === "object" && g.scope === "circular" && RANK[g.level] >= RANK[level === "write" ? "edit" : "read"];
}

/** Website is the Circular's slice and no more: the screens draw only what it may use. */
export const circularOnly = (who: Who): boolean => circularScoped(who, "write") && !roleCan(who, "website", "read");

/** Events reached only where the category is Conference. */
export function conferencesOnly(who: Who): boolean {
  return sectionAccess(who, "events") === "conferences";
}

/** True if `role` can act at `level` on an event in `category`. */
export function roleCanEvent(who: Who, category: string | null | undefined, level: Level): boolean {
  if (roleCan(who, "events", level)) return true;
  return conferencesOnly(who) && category === CONFERENCE_CATEGORY;
}

/** Where opening Harbour lands `who` and where a forbidden-section redirect goes:
 *  their top role's section. */
export function landingSection(who: Who): Section {
  // The most powerful role whose own landing is there: a role landing in a
  // module that is off here (lib/modules.ts) yields to the next, so the
  // Registration officer who is also the Treasurer lands on the money.
  const ranked = [...new Set(rolesOf(who))].sort((a, b) => STAFF_ROLES.indexOf(b) - STAFF_ROLES.indexOf(a));
  const top = ranked.find((r) => !roleLandsNowhere(r)) ?? ranked[0];
  return top ? LANDING[top] : "people";
}

/** One role on its own has no landing here: its section's page is in a module
 *  that is off, or its People is nothing (`peopleHome`). */
function roleLandsNowhere(role: StaffRole): boolean {
  const s = LANDING[role];
  if (s === "people") return peopleHome(role) === null;
  const path = SECTION_PATH[s];
  return moduleOffPath(path === "/" ? "/admin" : `/admin${path}`);
}

/** Where each section's nav item goes inside the admin (basename /admin): a
 *  role lands on a page its own nav holds. Donations has no item of its own;
 *  the money lives inside Reports (NAV_SECTION in admin/data.ts), so a role
 *  whose home is the money (the Treasurer) lands on the Reports index, one
 *  step from Payments, and not on a page no nav item names. */
const SECTION_PATH: Record<Section, string> = { people: "/", journal: "/journal", events: "/events", emails: "/emails", donations: "/reports", settings: "/settings", website: "/website" };

/**
 * Where the People item goes for this role: the list, whole or scoped to an
 * audience's parts; the renewals queue for a role whose People is that queue
 * (the Registration officer, which holds the UKCP file and no list); null for
 * a role with neither.
 */
export function peopleHome(who: Who): string | null {
  if (reaches(who, "people.list")) return "/";
  if (can(who, "person.ukcp-file", "read")) return "/renewals";
  return null;
}

/** The role's landing section as a path inside the admin (basename /admin).
 *  People resolves through `peopleHome`: the Registration officer lands on
 *  People and cannot open the list, so "/" would send it round again. */
export function landingPath(who: Who): string {
  // The overview's holder lands on its one page, not on an index of one report.
  if (topRole(rolesOf(who)) === "committee_overview") return OVERVIEW_PATH;
  const s = landingSection(who);
  return s === "people" ? (peopleHome(who) ?? "/") : SECTION_PATH[s];
}

/**
 * Where a member of staff goes on entering the admin: from the avatar menu and
 * "Open the admin". Each role lands where its work is (#816): the Emails admin
 * on its campaigns, the Treasurer on Reports (where the money is), the
 * newsletter editor on Reports (where the postal list is), the Events
 * admin on Events; superadmin and the Membership secretary on People.
 */
export function adminHome(who: Who): string {
  const path = landingPath(who);
  return landsNowhere(who) ? "/account" : path === "/" ? "/admin" : `/admin${path}`;
}

/**
 * Whether the role has no landing in the admin here, so it is sent to its
 * account page: its landing is in a module that is off (lib/modules.ts), or
 * it lands on People and has none (the Registration officer with UKCP off,
 * which then holds no UKCP file).
 */
export function landsNowhere(who: Who): boolean {
  if (rolesOf(who).length === 0) return false;
  if (landingSection(who) === "people" && peopleHome(who) === null) return true;
  const path = landingPath(who);
  return moduleOffPath(path === "/" ? "/admin" : `/admin${path}`);
}
