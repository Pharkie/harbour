import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { isReportKey, reportToCsv } from "../../../lib/reports.js";
import { isHistoryRange } from "../../../lib/membership-history.js";
import { isEqualityFacetKey } from "../../../lib/equality-monitoring.js";
import type { EqualityFilter } from "../../../services/equality-monitoring.js";
import { runReport } from "../../../services/reports.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// Run one report. `?format=csv` returns the same numbers as a download — generated
// from the SAME table the screen renders, so the file can't drift from the view.
export const prerender = false;

/**
 * Equality monitoring's filters, off the query string: `?f.ukNation=Scotland`,
 * repeated for a multiple selection.
 *
 * Prefixed `f.` so a dimension can never collide with the controls every report
 * shares — `from`, `to`, `range`, `format` — and REPEATED rather than
 * comma-joined, because a country name may carry a comma ("Congo, Democratic
 * Republic of the") and splitting on one would file that member under two
 * countries neither of which exists.
 *
 * Unknown keys are dropped rather than rejected: a stale bookmark is a filter
 * that no longer exists, and a 400 there would be worse than the widest view.
 * The VALUES are not validated at all — they are matched against a text column
 * and a value nothing holds simply matches nothing, which is the honest answer
 * to a stale bookmark and, in any case, lands under the denominator floor.
 */
function equalityFilterFrom(params: URLSearchParams): EqualityFilter {
  const filter: EqualityFilter = {};
  for (const [name, value] of params) {
    if (!name.startsWith("f.") || !value) continue;
    const key = name.slice(2);
    if (!isEqualityFacetKey(key)) continue;
    (filter[key] ??= []).push(value);
  }
  return filter;
}

export const GET: APIRoute = jsonRoute(async ({ locals, params, url }) => {
  const key = params.key ?? "";
  if (!isReportKey(key)) throw new ServiceError("not_found", "Unknown report");

  // `?range=` is the membership-history control (12m / 2y / 5y / 10y). Separate
  // from the from–to picker because it asks "how far back" rather than naming
  // two dates, and a start that lands mid-month would make the first bar a
  // partial month pretending to be a whole one. Validated in the service, so a
  // junk value falls back rather than 500s.
  const rangeParam = url.searchParams.get("range") ?? undefined;
  const table = await runReport(locals.actor, key, {
    period: { from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined },
    range: rangeParam && isHistoryRange(rangeParam) ? rangeParam : undefined,
    filter: equalityFilterFrom(url.searchParams),
    // The UKCP register's: the rounds whose approved five-year re-accreditations it lists.
    approvedIn: url.searchParams.getAll("f.approved"),
  });

  if (url.searchParams.get("format") === "csv") {
    // Server-side, so this record is authoritative — the bytes genuinely left here.
    const { recordAudit } = await import("../../../services/audit.js");
    await recordAudit({
      actor: locals.actor,
      action: "export.report",
      detail: { report: key, rows: table.rows.length, from: table.period?.from ?? null, to: table.period?.to ?? null },
    });

    return new Response(reportToCsv(table), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": contentDisposition("attachment", `${key}-${table.period?.from ?? table.asAt ?? "current"}.csv`),
      },
    });
  }
  return Response.json({ table });
});
