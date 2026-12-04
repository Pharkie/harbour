#!/usr/bin/env bun
/**
 * Writes docs/access-matrix.md from `accessMatrix()` (src/lib/access-matrix.ts),
 * the tables the superadmin's Staff access page draws, built from `ACCESS` in
 * src/lib/capabilities.ts and the report catalogue in src/lib/reports.ts.
 *
 *   bun scripts/dev/access-matrix.ts
 *
 * The doc is the table the code enforces, in the committee's words: what a
 * reviewer or auditor reads. tests/unit/access-table.test.ts fails when
 * the file on disk is not what this renders, so it cannot drift from the code.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { NEWSLETTER } from "../../src/lib/modules.js";
import { accessMatrix, MATRIX_ROLES, type MatrixTable } from "../../src/lib/access-matrix.js";
import { adminHome, ROLE_LABELS } from "../../src/lib/capabilities.js";

export const ACCESS_MATRIX_PATH = fileURLToPath(new URL("../../docs/access-matrix.md", import.meta.url));

function table({ rowHeading, rows }: MatrixTable): string[] {
  return [
    `| ${rowHeading} | ${MATRIX_ROLES.map((r) => ROLE_LABELS[r]).join(" | ")} |`,
    `|---|${MATRIX_ROLES.map(() => ":-:").join("|")}|`,
    ...rows.map((row) => `| ${row.label} | ${row.cells.map((c) => c.text).join(" | ")} |`),
  ];
}

/** Each landing, in the words of the screen it opens (staff permissions D2). */
const LANDING_WORDS: Record<string, string> = {
  "/admin": "People",
  "/admin/renewals": "UKCP renewals",
  "/admin/reports": "Reports",
  "/admin/reports/committee-overview": "Committee overview",
  "/admin/events": "Events",
  "/admin/emails": "Emails",
  "/admin/journal": "Journal",
  "/admin/website": "Website",
  "/admin/settings": "Settings",
};

function landings(): string[] {
  return [
    "| Role | Opens Harbour on |",
    "|---|---|",
    ...MATRIX_ROLES.map((r) => {
      const words = LANDING_WORDS[adminHome(r)];
      if (!words) throw new Error(`${r} lands on ${adminHome(r)}, which LANDING_WORDS does not name`);
      return `| ${ROLE_LABELS[r]} | ${words} |`;
    }),
  ];
}

export function renderAccessMatrix(): string {
  const { people, sections, reports } = accessMatrix();
  return [
    "# Staff access, as the code enforces it",
    "",
    "<!-- Generated from ACCESS in src/lib/capabilities.ts and the report catalogue in src/lib/reports.ts by `bun scripts/dev/access-matrix.ts`. Do not edit by hand: tests/unit/access-table.test.ts fails when this file is stale. -->",
    "",
    "**Edit** means view and change. **View** means read only. **—** means not at all.",
    "",
    "This is what each staff role reaches **today**. A person's record, its History and the whole-list tools follow this table: the People list carries only the rows a role reads, the map needs Home address and phone as well as the whole list (a pin is where the address placed somebody), and duplicates and the erasure list need Record history and data requests. Every report names the capabilities it shows and opens for a role holding all of them; the last table, generated from the report catalogue, says who that is, report by report. The " + NEWSLETTER.name + " postal list is the one report that names people on a capability of its own: the " + NEWSLETTER.name + " editor, who reads nothing else about a person, downloads the names and postal addresses in it.",
    "",
    "## People",
    "",
    ...table(people),
    "",
    "## Sections",
    "",
    ...table(sections),
    "",
    "## Where each role opens Harbour",
    "",
    ...landings(),
    "",
    "## Each report",
    "",
    ...table(reports),
    "",
  ].join("\n");
}

if (import.meta.main) {
  writeFileSync(ACCESS_MATRIX_PATH, renderAccessMatrix());
  console.log(`Wrote ${ACCESS_MATRIX_PATH}`);
}
