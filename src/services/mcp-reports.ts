import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { AUDIT_KINDS } from "../lib/audit-actions.js";
import { baseUrl } from "../lib/env.js";
import { EQUALITY_FACET_KEYS } from "../lib/equality-monitoring.js";
import { LINK_MARKS, type LinkMark } from "../lib/link-check.js";
import { HISTORY_RANGES } from "../lib/membership-history.js";
import { isReportKey, REPORT_KEYS, REPORTS } from "../lib/reports.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { countPeople, day, READ_ONLY, screened, uuid, UNTRUSTED, untrusted, UNTRUSTED_NOTE, WRITE_ARGS, type McpCaller } from "./mcp-shared.js";

// THE MCP ENDPOINT'S REPORT TOOLS (services/mcp.ts): the reports a role may
// run, and running one; the broken links; and
// the Activity log.

/** The report columns that carry text someone typed (services/reports.ts): an
 *  event's title, a member's own country where it could not be placed, and an
 *  email's subject, all of which an agent may have written. */
const TYPED_COLUMNS: ReadonlySet<string> = new Set(["event", "conference", "country", "subject"]);
/** A tile whose hint names one of those: a conference's, and the largest country. */
const typedHint = (report: string, label: string): boolean => report === "conference-tickets" || (report === "members-by-country" && label === "Largest country");

/**
 * Throws unless this actor may run this report with these arguments: its own
 * permissions, and a period only where the report takes one. Asked before the
 * call runs (services/api-key-guard.ts `PRE_CHECKS`) and by the tool.
 */
export function assertReportCall(actor: Actor, args: Record<string, unknown>): void {
  const key = args.report;
  if (typeof key !== "string" || !isReportKey(key)) throw new ServiceError("not_found", "No such report.");
  const def = REPORTS[key];
  for (const cap of def.needs) assertCan(actor, cap, "read");
  if (!def.period && (args.from != null || args.to != null)) {
    throw new ServiceError("invalid", `The ${def.title} report has no period: it covers everything to date. Send it without from and to.`);
  }
  // Each report's own control, and on no other.
  for (const [arg, only] of [["range", "membership-over-time"], ["filter", "equality-monitoring"], ["approved_in", "ukcp-register"]] as const) {
    if (args[arg] != null && key !== only) throw new ServiceError("invalid", `Only the ${REPORTS[only].title} report takes ${arg}. Send ${def.title} without it.`);
  }
}

const HISTORY_RANGE_KEYS = HISTORY_RANGES.map((r) => r.key) as [(typeof HISTORY_RANGES)[number]["key"], ...(typeof HISTORY_RANGES)[number]["key"][]];

export function registerReportTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;

  server.registerTool(
    "list_reports",
    {
      description:
        "The reports your role may run, with each one's key, title, the question it answers, and whether it takes a period (from and to). Also the downloads and reports you can open only in Harbour, each with its address there: pass that on to the person.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "list_reports", args, async () => {
        const { visibleDownloads, visibleExternalReports, visibleReports } = await import("./reports.js");
        const harbour = `${baseUrl()}/admin`;
        return {
          reports: (await visibleReports(actor)).map((r) => ({ key: r.key, title: r.title, group: r.group, summary: r.summary, period: r.period })),
          open_in_harbour: [
            ...visibleDownloads(actor).map((d) => ({ title: d.title, summary: d.summary, address: `${harbour}/reports` })),
            ...visibleExternalReports(actor).map((r) => ({ title: r.title, summary: r.summary, address: `${harbour}${r.path}` })),
          ],
        };
      }),
  );

  server.registerTool(
    "run_report",
    {
      description:
        `Run one report by key (see list_reports), for a period from and to (YYYY-MM-DD) only where list_reports says it takes one. The run is recorded in Harbour's activity log. Sales' Donations row is every fund together: one fund's gifts are on Payments in Harbour, filtered by fund. Text someone typed (an event's title, a country, an email's subject) comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: {
        report: z.enum(REPORT_KEYS),
        from: day.optional(),
        to: day.optional(),
        range: z.enum(HISTORY_RANGE_KEYS).optional().describe("Membership over time only: how far back. 12m when left out."),
        filter: z
          .partialRecord(z.enum(EQUALITY_FACET_KEYS), z.array(z.string().max(200)).max(50))
          .optional()
          .describe("Equality monitoring only: the facets to filter by, each a list of the values its facets answer gives. A group under ten is withheld."),
        approved_in: z.array(z.string().max(40)).max(20).optional().describe("UKCP register only: the rounds (values from its facets) whose approved five-year re-accreditations to list."),
        dry_run: WRITE_ARGS.dry_run,
      },
    },
    (args) =>
      screened(caller, "run_report", args, async () => {
        assertReportCall(actor, args);
        const { runReport } = await import("./reports.js");
        const table = await runReport(actor, args.report, { period: { from: args.from, to: args.to }, range: args.range, filter: args.filter, approvedIn: args.approved_in });
        // The people a report names, by the record each row opens.
        await countPeople(actor, table.rows.flatMap((r) => (r.drill && "id" in r.drill.params ? [String(r.drill.params.id)] : [])));
        const { recordAudit } = await import("./audit.js");
        await recordAudit({ actor, action: "export.report", detail: { report: args.report, rows: table.rows.length, people: table.rows.filter((r) => r.drill && "id" in r.drill.params).length, from: table.period?.from ?? null, to: table.period?.to ?? null } });
        // 🛑 TYPED TEXT IS MARKED UNTRUSTED, in its column and in a tile's
        // hint: a member or an agent may have written it.
        const titled = new Set(table.columns.flatMap((c, i) => (TYPED_COLUMNS.has(c.key) ? [i] : [])));
        // A drill to a list carries its filter's free text (a typed country):
        // only a drill to one record by id goes back.
        const rows = table.rows.map(({ drill, ...r }) => ({
          ...r,
          ...(drill && "id" in drill.params ? { drill } : {}),
          cells: r.cells.map((c, i) => (titled.has(i) && typeof c === "string" ? untrusted(c) : c)),
        }));
        const stats = (table.stats ?? []).map((st) => (st.hint && typedHint(table.key, st.label) ? { ...st, hint: untrusted(st.hint) } : st));
        return {
          title: table.title,
          period: table.period ?? null,
          as_at: table.asAt ?? null,
          stats,
          columns: table.columns,
          rows,
          totals: table.totals ?? null,
          trend: table.trend ?? null,
          facets: table.facets ?? null,
          withheld: table.withheld ?? null,
        };
      }),
  );

  server.registerTool(
    "broken_links",
    {
      description: `The site's broken links, as Reports → Broken links shows them: the counts over every link, when they were last checked, and the links needing attention, each with where it appears. include adds the silenced, redirected or working ones. count_only true gives the counts and when they were checked alone. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: {
        include: z.array(z.enum(["silenced", "redirected", "working"])).max(3).optional().describe("Links beyond those needing attention."),
        count_only: z.boolean().optional(),
      },
    },
    (args) =>
      screened(caller, "broken_links", args, async () => {
        const { brokenLinkReport } = await import("./content-links.js");
        const include = new Set(args.include ?? []);
        const report = await brokenLinkReport(actor, { includeSilenced: include.has("silenced"), includeRedirected: include.has("redirected"), includeOk: include.has("working") });
        // A count names nobody: counted as none, as a list that names people must count them.
        if (args.count_only) return countPeople(actor, []).then(() => ({ counts: report.counts, last_checked_at: report.lastRunAt }));
        // A link on a listed member's profile names them, where the role reads People.
        await countPeople(actor, report.rows.flatMap((r) => r.places.filter((p) => p.source === "member" && !p.sourceId.startsWith("hidden-")).map((p) => p.sourceId)));
        return {
          counts: report.counts,
          last_checked_at: report.lastRunAt,
          links: report.rows.map((r) => ({
            id: r.id,
            url: r.url,
            outcome: r.outcome,
            status_code: r.statusCode,
            redirects_to: r.redirectTarget,
            blocked_because: r.blockReason,
            checked_at: r.lastCheckedAt,
            broken_since: r.brokenSince,
            mark: r.mark,
            marked_by: r.markedByName,
            silenced: r.silenced,
            places: r.places.map((p) => ({ source: p.source, label: p.label, harbour_link: p.path ? `${baseUrl()}/admin${p.path}` : null, context: p.context, excerpt: p.excerpt })),
          })),
        };
      }),
  );

  server.registerTool(
    "activity_log",
    {
      description: `Reports → Activity: what staff and keys did, newest first, a page of 25 at a time, filtered by kind and by who did it. Each entry's who, what, its subject and details. A superadmin's key only. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: {
        kinds: z.array(z.enum(AUDIT_KINDS)).max(AUDIT_KINDS.length).optional().describe("Only these kinds of action."),
        by: z.array(z.string().max(200)).max(20).optional().describe("Only these people, as the answer's actors list names them."),
        page: z.number().int().min(0).max(100_000).optional().describe("Zero-based."),
      },
    },
    (args) =>
      screened(caller, "activity_log", args, async () => {
        const { auditPage, auditPagePeople } = await import("./audit.js");
        const page = await auditPage(actor, { kinds: args.kinds, actors: args.by, page: args.page });
        await countPeople(actor, auditPagePeople(page.entries));
        return {
          total: page.total,
          page: page.page,
          page_size: page.pageSize,
          kinds: page.kinds.map((k) => ({ key: k.id, count: k.count })),
          actors: page.actors.map((a) => ({ name: a.label, count: a.count })),
          entries: page.entries.map((e) => ({
            id: e.id,
            when: e.createdAt,
            actor: e.actorLabel,
            action: e.action,
            what: e.actionLabel,
            subject_id: e.subjectId,
            subject: e.subjectLabel,
            // Whole, as one marked string: a detail's own keys may be any word.
            details: e.detail ? untrusted(JSON.stringify(e.detail)) : null,
            names: e.names,
          })),
        };
      }),
  );

  server.registerTool(
    "retry_unplaced_addresses",
    {
      description:
        "Retry placing the addresses that could not be placed on the map, as Reports → Addresses that could not be placed does: person_id retries one person's now and says whether it placed them; all true queues a retry of every one, which takes minutes (one address a second), and answers a job_id; job_id alone says where that run has got to (queued, running or done). Read the report again with run_report once it is done. Home address and phone at Edit.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: { person_id: uuid.optional(), all: z.literal(true).optional(), ...WRITE_ARGS, job_id: uuid.optional().describe("A retry of every one, by the job_id its call answered.") },
    },
    (args) =>
      screened(caller, "retry_unplaced_addresses", args, async () => {
        const asked = [args.person_id, args.all, args.job_id].filter((v) => v !== undefined).length;
        if (asked !== 1) throw new ServiceError("invalid", "Give one of person_id, all or job_id.");
        await countPeople(actor, [args.person_id]);
        const { recordAudit } = await import("./audit.js");
        if (args.job_id) {
          assertCan(actor, "person.contact", "read");
          const { placementRetryState } = await import("./jobs.js");
          return { job_id: args.job_id, status: (await placementRetryState(args.job_id)) ?? "done" };
        }
        assertCan(actor, "person.contact", "edit");
        if (args.person_id) {
          const { retryHomePlacement } = await import("./home-address.js");
          const placement = await retryHomePlacement(actor, args.person_id);
          await recordAudit({ actor, action: "member.placement_retried", subjectId: args.person_id, detail: { placed: placement.latitude != null } });
          return { person_id: args.person_id, placed: placement.latitude != null, kind: placement.placedFailure ?? null };
        }
        const { enqueuePlacementRetry } = await import("./jobs.js");
        const run = await enqueuePlacementRetry();
        await recordAudit({ actor, action: "member.placement_retry_queued", detail: { queued: run?.queued ?? false } });
        return { job_id: run?.jobId ?? null, queued: run?.queued ?? false, note: run ? "Retrying every unplaced address, one a second." : "The job runner is off, so nothing was queued." };
      }),
  );

  server.registerTool(
    "broken_link_check",
    {
      description:
        "Act on Reports → Broken links. action check: re-read every page and profile for links now, and queue a fresh check of each outside address (minutes, one request per site a second); read the results with broken_links. action mark: mark one link (link_id, from broken_links) unreachable, bot_protected or ignore, or clear its mark; a mark holds while the link answers as it did when marked. Website at Edit.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        action: z.enum(["check", "mark"]),
        link_id: uuid.optional(),
        mark: z.enum(["clear", ...LINK_MARKS] as [LinkMark | "clear", ...(LinkMark | "clear")[]]).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "broken_link_check", args, async () => {
        if (args.action === "check") {
          if (args.link_id || args.mark) throw new ServiceError("invalid", "A check takes no link_id or mark.");
          // `website:write`, as the screen's Check now: minutes of requests in the Society's name.
          assertSection(actor, "website", "write");
          const { rescanContent } = await import("./content-links.js");
          const { enqueueContentLinkScan } = await import("./jobs.js");
          const scanned = await rescanContent();
          const queued = await enqueueContentLinkScan();
          const { recordAudit } = await import("./audit.js");
          await recordAudit({ actor, action: "website.link_check_started", detail: { links: scanned.links, queued } });
          return { queued, links: scanned.links, places: scanned.occurrences };
        }
        if (!args.link_id || !args.mark) throw new ServiceError("invalid", "Give link_id and mark.");
        const { markLink } = await import("./content-links.js");
        const mark = await markLink(actor, args.link_id, args.mark === "clear" ? null : args.mark);
        // Who marked it: a key's mark silences a link as the owner's would.
        const { recordAudit } = await import("./audit.js");
        await recordAudit({ actor, action: "website.link_marked", detail: { linkId: args.link_id, mark: mark ?? "clear" } });
        return { id: args.link_id, status: mark ?? "clear" };
      }),
  );
}
