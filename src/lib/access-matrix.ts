// The staff access matrix in the committee's words, built from `ACCESS`
// (capabilities.ts) and the report catalogue (reports.ts). Client-safe: the
// superadmin's Staff access page draws it, and scripts/dev/access-matrix.ts
// writes it to docs/access-matrix.md, so the page, the doc and the gates all
// read one table.

import { ACCESS, AUDIENCE_PARTS, CAPABILITIES, CAPABILITY_LABELS, capabilityOn, deriveSectionAccess, OFFERED_STAFF_ROLES, ROLE_LABELS, type Access, type Capability, type Grant, type StaffRole } from "./capabilities.js";
import { moduleOn, NEWSLETTER } from "./modules.js";
import { allReports, canOpenReport, displayGroupHeading, EXTERNAL_REPORTS, REPORT_DISPLAY_GROUPS, REPORT_DOWNLOADS, REPORT_GROUPS, type ReportGroup } from "./reports.js";

/** A person who holds a staff role, as the Staff access page lists them
 *  (`staffHolders`, services/staff-roles.ts). */
export type StaffHolder = { id: string; name: string; roles: StaffRole[] };

/** The mark for a role that does not reach a row at all. */
export const NO_ACCESS = "—";

/** Each level's word: what a cell says and what its pill reads. */
export const ACCESS_WORD = { none: NO_ACCESS, read: "View", edit: "Edit" } as const satisfies Record<Access, string>;

/** One cell: `text` is its words, one form throughout ("Edit", "View", "—",
 *  "View (conferences only)", "View (tier, status, country)"); `word` and
 *  `part` are the same split, for a screen that draws them apart, and `level`
 *  is what the screen colours it by. */
export type MatrixCell = { text: string; word: string; level: Access; part?: string };

const whole = (level: Access): MatrixCell => ({ text: ACCESS_WORD[level], word: ACCESS_WORD[level], level });
const scoped = (level: Access, part: string): MatrixCell => ({ text: `${ACCESS_WORD[level]} (${part})`, word: ACCESS_WORD[level], level, part });

export function accessCell(g: Grant, cap: Capability): MatrixCell {
  if (typeof g === "string") return whole(g);
  if (g.scope === "conferences") return scoped(g.level, "conferences only");
  if (g.scope === "circular") return scoped(g.level, `${NEWSLETTER.name}'s pages and folders only`);
  const part: string | undefined = (AUDIENCE_PARTS as Partial<Record<Capability, string>>)[cap];
  if (!part) throw new Error(`${cap} is scoped to audience but AUDIENCE_PARTS does not say which part`);
  return scoped(g.level, part);
}

/** The columns: most access first, as the matrix in staff-permissions.md reads. */
export const MATRIX_ROLES: readonly StaffRole[] = [...OFFERED_STAFF_ROLES].reverse();

/** One table of the matrix: a row per kind of information, section or report,
 *  and a cell per role in `MATRIX_ROLES` order. A row's `group` heads the rows
 *  from it to the next change of group (the Reports index's own headings). */
export type MatrixTable = {
  /** What the first column names: "Kind of information". */
  rowHeading: string;
  rows: { key: string; label: string; group?: string; cells: MatrixCell[] }[];
};

const aboutPeople = (c: Capability) => c.startsWith("person.") || c.startsWith("people.");
/** A report's capability is a row of the Reports table, report by report
 *  (`canOpenReport`), not of Sections. */
const opensReports = (c: Capability) => c.startsWith("reports.");

/** A capability of a module that is off here has no row (lib/modules.ts). */
function capabilityTable(rowHeading: string, caps: readonly Capability[]): MatrixTable {
  return { rowHeading, rows: caps.filter(capabilityOn).map((c) => ({ key: c, label: CAPABILITY_LABELS[c], cells: MATRIX_ROLES.map((r) => accessCell(ACCESS[r][c], c)) })) };
}

/** The key of the one row that is no capability of its own. */
export const ORGANISATION_ROW_KEY = "people.committee-and-institutions";

/**
 * People → Committee and People → Institutions: People at Edit
 * (`assertSection(actor, "people", "write")`, services/committee.ts and
 * services/affiliations.ts), the committee's list People at View. A row of its
 * own, derived from each role's People access, so the screen says who manages
 * them without a capability that would only repeat People's.
 */
const ORGANISATION_ROW: MatrixTable["rows"][number] = {
  key: ORGANISATION_ROW_KEY,
  label: "People: committee and institutions",
  cells: MATRIX_ROLES.map((r) => {
    const access = deriveSectionAccess(ACCESS[r], "people");
    return whole(access === "write" ? "edit" : access === "read" ? "read" : "none");
  }),
};

/**
 * The three tables: People, Sections, and each report with who opens it
 * (`canOpenReport`, so what the index, the route guard and `runReport`
 * answer), grouped as the Reports index groups them.
 */
export function accessMatrix(): { people: MatrixTable; sections: MatrixTable; reports: MatrixTable } {
  const sectionsTable = capabilityTable("Section", CAPABILITIES.filter((c) => !aboutPeople(c) && !opensReports(c)));
  const reports = REPORT_GROUPS.flatMap((g) => [...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS].filter((r) => r.group === g && moduleOn(r.module)));
  // A shared heading names only the groups with a report here, as the index's
  // does (`displayGroupHeading`): no "journal" where the journal is off.
  const present = new Set(reports.map((r) => r.group));
  const heading = (g: ReportGroup) => {
    const shelf = REPORT_DISPLAY_GROUPS.find(([, groups]) => groups.includes(g));
    return shelf ? displayGroupHeading(shelf[0], shelf[1], present) : g;
  };
  return {
    people: capabilityTable("Kind of information", CAPABILITIES.filter(aboutPeople)),
    sections: { ...sectionsTable, rows: [ORGANISATION_ROW, ...sectionsTable.rows] },
    reports: {
      rowHeading: "Report",
      rows: reports.map((rep) => ({ key: rep.key, label: rep.title, group: heading(rep.group), cells: MATRIX_ROLES.map((r) => whole(canOpenReport(r, rep) ? "read" : "none")) })),
    },
  };
}

/** One line of a row drawn by access: a level, whole or in part, and the
 *  roles that hold it so, each with its part when it holds one. */
export type AccessLine = { word: string; level: Exclude<Access, "none">; partial: boolean; roles: { role: string; part?: string }[] };

/**
 * One row as the roles that reach it, one line a level, most first, and the
 * roles that reach only part of it on a line of their own below their level's:
 * `[{ word: "Edit", partial: false, roles: [{ role: "Superadmin" }, …] }, {
 * word: "View", partial: false, roles: [{ role: "Registration officer" }] }, {
 * word: "View", partial: true, roles: [{ role: "Emails admin", part: "tier,
 * status, country" }] }]`. Roles in column order. Empty when no role reaches
 * it. The phone draws a row this way, where ten columns do not fit.
 */
export function rowByAccess(cells: readonly MatrixCell[]): AccessLine[] {
  const lines: AccessLine[] = [];
  for (const level of ["edit", "read"] as const) {
    for (const partial of [false, true]) {
      const roles = cells.flatMap((cell, i) => {
        const role = MATRIX_ROLES[i];
        if (!role || cell.level !== level || Boolean(cell.part) !== partial) return [];
        return [{ role: ROLE_LABELS[role], ...(cell.part ? { part: cell.part } : {}) }];
      });
      if (roles.length > 0) lines.push({ word: ACCESS_WORD[level], level, partial, roles });
    }
  }
  return lines;
}
