import { toCsv } from "../lib/csv.js";
import { recordAudit } from "./audit.js";
import { assertSection, type Actor } from "./authz.js";
import { listMembers, type PeopleRow } from "./members.js";
import { nameOf } from "../lib/member-name.js";

// Member-data exports, server-side.
//
// The CSV is built HERE, not in the browser from data the list fetch already
// holds, so "who exported the membership" is a question with a firm answer:
// the export and its audit entry are the same operation. A browser-built
// export could carry only a best-effort audit beacon, which anyone could avoid.

// Every CSV download (the attendee list, the journal export, payments,
// campaign recipients) writes through the one writer in lib/csv.ts, so formula
// neutralisation is never something a caller has to remember.
export { toCsv };

export type ExportResult = { filename: string; csv: string; count: number };

/**
 * The people currently selected in the admin list.
 *
 * Takes ids rather than a filter so the file matches exactly what the person ticked
 * — re-deriving the set from filters here could hand them a different list than the
 * one they were looking at.
 */
export async function exportPeople(actor: Actor, ids: string[]): Promise<ExportResult> {
  // Exporting the register is a bigger act than reading it, so it takes write.
  assertSection(actor, "people", "write");
  const wanted = new Set(ids);
  // People-write reads every field of a row (lib/people-list.ts), so every
  // column below arrives; the `??` only satisfies the row's type.
  const all: PeopleRow[] = await listMembers(actor);
  const rows = all.filter((m) => wanted.has(m.id));

  // Tier as the human LABEL, not the code: this file is opened in Excel by a
  // person, and "INTL" was the code leaking into a human artefact. The label is
  // now the tier's OWN name, carried on the row from `membership_tiers`, so the
  // screen and its own export agree for every tier — including one added after
  // this line was written.
  const csv = toCsv(
    ["Name", "Email", "Tier", "Status", "Renews", "Country"],
    rows.map((m: PeopleRow) => [nameOf({ fullName: m.name, firstName: m.first, lastName: m.last }), m.email, m.tierName ?? "", m.status ?? "", m.renews ?? "", m.country ?? null]),
  );

  await recordAudit({ actor, action: "export.people", detail: { count: rows.length, requested: ids.length } });
  return { filename: `harbour-people-${new Date().toISOString().slice(0, 10)}.csv`, csv, count: rows.length };
}
