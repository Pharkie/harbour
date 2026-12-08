import type { ReportTable } from "../lib/reports.js";
import type { Actor } from "./authz.js";
import { recordAudit } from "./audit.js";

/** How many rows of a report open one member's record. Event and campaign rows
 *  name no person, so they are not counted. */
export const peopleNamedBy = (table: ReportTable): number => table.rows.filter((r) => r.drill?.to === "member").length;

/**
 * The audit entry for a report that left Harbour (a CSV download, or an agent's
 * run), written the same way on both paths. `people` is what decides whether the
 * superadmins are emailed (services/staff-change-notice.ts).
 */
export async function recordReportExport(by: Actor, table: ReportTable): Promise<void> {
  await recordAudit({
    actor: by,
    action: "export.report",
    detail: { report: table.key, rows: table.rows.length, people: peopleNamedBy(table), from: table.period?.from ?? null, to: table.period?.to ?? null },
  });
}
