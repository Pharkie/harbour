import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { BarList, ColumnChart, LineChart, Meter, Sparkline } from "../components/charts";
import { HarbourTabs, useTabKeys } from "./HarbourTabs";
import { defaultPeriod, displayGroupHeading, inMembershipReport, MEMBERSHIP_REPORT, REPORT_DISPLAY_GROUPS, type ExternalReport, type ReportAction, type ReportDef, type ReportDownload, type ReportKey, type ReportSpark, type ReportStat, type ReportTable } from "../lib/reports";
import { shortDayKey } from "../lib/format";
import { HISTORY_RANGES, isHistoryRange, type HistoryRangeKey } from "../lib/membership-history";
import { api } from "./apiFetch";
import { downloadCsv } from "./download";
import { GiftAidClaims } from "./GiftAidClaims";
import { MeContext } from "./me-context";
import { peopleHomeFor } from "./data";
import { filterReadableBy } from "../lib/people-list";
import { roleReaches } from "../lib/capabilities";
import { FacetGroup, FacetHeader, ListLayout } from "./ListLayout";
import { SettingsSubPage } from "./SectionNav";
import { inputCls, lbl } from "./field-styles";

// How often, and for how long, the view asks after a background action ("Retry
// all" queues a job — one address a second, so minutes for a register). The
// deadline stops a poll outliving a job pg-boss has lost; the rows carry their
// own "last tried" date, so a reload after the deadline still reads right.
const ACTION_POLL_MS = 2000;
const ACTION_POLL_DEADLINE_MS = 5 * 60 * 1000;

// The trailing action column, pinned to the right edge below `lg` — see the
// header cell for why. `max-lg:` only, so nothing about the desktop table
// changes; `print:static` because a printed page has no scroll to pin against
// and a pinned column would land on top of the one beside it. Its fill covers
// what scrolls under it, and it casts no shadow: nothing in the page is
// elevated (ds/space.html, e0).
const STICKY_ACTION_BASE = "max-lg:sticky max-lg:right-0 print:static";
/** On a body row and the header, which sit on the shell's own ground. */
const STICKY_ACTION = `${STICKY_ACTION_BASE} max-lg:bg-surface`;
/** On the totals row, which is recessed — a pinned cell has to carry the
 *  background of the row it is pinned in, or the column reads as a hole. */
const STICKY_ACTION_TOTALS = `${STICKY_ACTION_BASE} max-lg:bg-recessed`;

/** A `stackOnPhone` row below `sm`: a grid of one column per figure. */
const STACK_ROW = "max-sm:grid max-sm:grid-cols-[repeat(var(--figures),minmax(0,1fr))] max-sm:px-3";
/** A `stackOnPhone` cell below `sm`: a label closes up to the figures under
 *  it, and a repeated group label is dropped rather than left as a gap. */
const stackCell = (kind: "text" | "number" | "money", repeated: boolean, stepped: boolean) =>
  repeated ? "max-sm:hidden" : kind === "text" ? `max-sm:px-1 max-sm:pb-0 ${stepped ? "max-sm:pl-4" : ""}` : "max-sm:px-1 max-sm:pt-0.5";

// A report's map (Members by country, Donations by place) draws the report's
// own rows, one figure per country, never /api/members/map: that plots every
// placed member, ignores the report's scope, and is People's to show.

// A report's map, drawn by MapLibre: lazy, so the renderer is only fetched
// when a report with a map opens (see record/MapTile.tsx).
const CountryMap = lazy(() => import("../components/charts/CountryMap"));

/** The Map / Table switch, drawn as People's List / Map switch is. */
function ViewSwitch({ view, onChange }: { view: "map" | "table"; onChange: (v: "map" | "table") => void }) {
  const viewTab = useTabKeys(["map", "table"] as const, view, onChange);
  return (
    <div className="inline-flex shrink-0 rounded border border-border p-0.5" role="tablist" aria-label="View">
      {(["map", "table"] as const).map((v) => (
        <button
          key={v}
          type="button"
          role="tab"
          {...viewTab(v)}
          className={`inline-flex min-h-11 items-center gap-1.5 rounded px-3 py-1 text-[14px] pointer-fine:min-h-8 ${view === v ? "bg-recessed font-semibold text-foreground" : "text-foreground-subtle hover:text-foreground"}`}
        >
          <span aria-hidden="true">{v === "table" ? "☰" : "⌖"}</span>
          {v === "table" ? "Table" : "Map"}
        </button>
      ))}
    </div>
  );
}

// The headings moved to lib/reports.ts, beside REPORT_GROUPS — a hand-kept list
// that has to match a closed union belongs next to the union, and a test can
// only reach it there. Adding "Directory" here would have been invisible.
const DISPLAY_GROUPS = REPORT_DISPLAY_GROUPS;

// Reports — one generic view over the catalogue in lib/reports.ts. Every report
// returns the same {stats, trend, columns, rows, totals, notes} shape, so the period
// picker, CSV, chart and drill-through are written once.
//
// Rendered as a real <table>, deliberately: a grid with an interpolated column
// class emits nothing, because Tailwind scans for LITERAL strings at build time,
// so every cell stacks into its own row. A table needs no computed widths and
// prints correctly. Any grid here must use a literal class constant, as
// DonationsList does.

const fmtNumber = (n: number) => n.toLocaleString("en-GB");
const fmtMoney = (pennies: number) =>
  (pennies / 100).toLocaleString("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: pennies % 100 === 0 ? 0 : 2 });

function cell(value: string | number | null, kind: "text" | "number" | "money"): string {
  if (value == null || value === "") return kind === "text" ? "" : "—";
  if (typeof value !== "number") return String(value);
  return kind === "money" ? fmtMoney(value) : fmtNumber(value);
}

const statValue = (s: ReportStat): string => cell(s.value, s.kind);
/** A stat label read mid-sentence beside its figure ("12 members logging CPD"):
 *  its first word in lower case, unless it is an acronym. Labels are in
 *  sentence case, so a later capital is a name ("change since November
 *  2025") and stays. */
const statLabelInline = (label: string): string => label.replace(/^\S+/, (w) => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase()));

/**
 * Headline figures: the answer before the table.
 *
 * 🛑 A FIGURE WITH A DENOMINATOR IS ONE TILE, NOT THREE. "473 responses", "89"
 * and "532 asked" as three cards would leave the first meaningless without the
 * second, the second without a unit, and the third a denominator standing on
 * its own. A stat with `of` draws them as one — the count, what it is of, a
 * meter, and the rate — which is the `references/choosing-a-form.md` answer
 * for "a single ratio against a limit".
 */
function Stats({ stats }: { stats: ReportStat[] }) {
  return (
    // One tile fills the width rather than sitting in a quarter of it, and
    // five sit in one row rather than leaving one alone on a second. The
    // classes are literal on every branch, which is what Tailwind can see.
    <div className={stats.length === 1 ? "grid gap-3" : stats.length === 5 ? "grid gap-3 sm:grid-cols-2 lg:grid-cols-5" : "grid gap-3 sm:grid-cols-2 lg:grid-cols-4"}>
      {stats.map((s) => {
        const share = s.of && s.of > 0 ? Math.round((s.value / s.of) * 100) : null;
        return (
          <div key={s.label} className="rounded border border-border bg-recessed px-4 py-3">
            <div className="flex items-baseline justify-between gap-4">
              <div className="font-mono text-ui-page leading-tight tabular-nums">
                {cell(s.value, s.kind)}
                {s.of != null && <span className="text-foreground-muted"> of {fmtNumber(s.of)}{s.ofLabel ? ` ${s.ofLabel}` : ""}</span>}
              </div>
              {share != null && <div className="font-mono text-ui-page leading-tight tabular-nums">{share}%</div>}
            </div>
            <div className="kicker mt-1">{s.label}</div>
            {share != null && (
              <div className="mt-2">
                <Meter value={s.value} of={s.of!} label={s.label} />
              </div>
            )}
            {s.hint && <div className="mt-0.5 text-ui-xs text-foreground-subtle">{s.hint}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** Month names shortened for an axis: "January 2026" reads "Jan 2026". */
const axisLabel = (label: string) => label.replace(/^([A-Z][a-z]{2})[a-z]+(?= \d{4}$)/, "$1");

/** A compact figure for an axis tick: "£1.2k", "1,200". */
const axisFigure = (kind: "text" | "number" | "money") => (n: number) =>
  kind === "money" ? (Math.abs(n) >= 100000 ? `£${(n / 100000).toLocaleString("en-GB", { maximumFractionDigits: 1 })}k` : fmtMoney(n)) : fmtNumber(n);

/**
 * The report's series over time, drawn by the shared chart module: a line for
 * a level that moves (the headcount), columns for amounts per month (income).
 * The table under it holds every figure the chart draws.
 */
function Trend({ trend, form, title }: { trend: NonNullable<ReportTable["trend"]>; form?: "line"; title: string }) {
  const kind = trend[0]?.kind ?? "number";
  const props = {
    labels: trend.map((t) => axisLabel(t.label)),
    series: [{ key: "value", label: title, values: trend.map((t) => t.value) }],
    label: `${title}, month by month`,
    format: (n: number) => cell(n, kind),
    axisFormat: axisFigure(kind),
  };
  return (
    <section>
      <div className="kicker mb-2">Over the period</div>
      <div className="rounded border border-border bg-surface px-4 pb-2 pt-3">
      {form === "line" ? <LineChart {...props} /> : <ColumnChart {...props} />}
      </div>
    </section>
  );
}

/** A report's own columns (events, renewals ahead, conferences by year),
 *  with the table under it holding every figure. */
function ChartBlock({ chart }: { chart: NonNullable<ReportTable["chart"]> }) {
  return (
    <section>
      <div className="kicker mb-2">{chart.title}</div>
      <div className="rounded border border-border bg-surface px-4 pb-2 pt-3">
        <ColumnChart
          labels={chart.labels}
          titles={chart.titles}
          series={chart.series}
          stacked={chart.stacked}
          label={chart.title}
          format={(n) => cell(n, chart.kind)}
          axisFormat={axisFigure(chart.kind)}
        />
      </div>
    </section>
  );
}

/**
 * One question as a labelled horizontal bar chart: a row per answer, sorted,
 * with the figure and its share.
 *
 * 🛑 NOT A STACKED BAR. Unlabelled segments over three shades name one answer
 * and leave the reader to guess at the others. Comparing magnitude across
 * categories is a bar chart, one hue, direct labels, and past about seven
 * classes a table beside it — which is the table this band sits over.
 *
 * ONE HUE, BECAUSE IDENTITY IS TEXT. Every row says its own answer, so nothing
 * is carried by colour: no legend, no categorical palette, and no question about
 * how it reads under colour blindness or in either theme. `--primary` flips with
 * the theme and the track is `--border`.
 *
 * 🛑 BARS SCALED TO THE QUESTION'S LARGEST PUBLISHED ANSWER, figures given as a
 * share of the RESPONSES IN VIEW. A suppressed answer is not a row, so there is
 * no gap to measure it out of, and the rows deliberately do not sum to a
 * hundred: people skip questions, and some groups are too small to print.
 */
function Instrument({ instrument }: { instrument: NonNullable<ReportTable["instruments"]>[number] }) {
  return (
    <section className="rounded border border-border bg-recessed px-4 py-3" aria-labelledby={`chart-${instrument.key}`}>
      {/* The heading is the link to the figures, so the link's own text is two
          words rather than the whole chart read aloud. */}
      <a id={`chart-${instrument.key}`} href={`#${instrument.anchor}`} className="kicker no-underline hover:underline">
        {instrument.label}
      </a>
      <div className="mt-2">
        <BarList items={instrument.segments.map((seg) => ({ label: seg.label, value: seg.value, note: `${seg.percent}%` }))} />
      </div>
      {instrument.withheldGroups > 0 && <p className="mt-2 text-ui-xs text-foreground-subtle">{instrument.withheldGroups} too small to show</p>}
    </section>
  );
}

/** One card per report: its name, its own headline figures, one destination.
 *  Takes a `to` because a bespoke-page report ("Broken links") has a path of its
 *  own rather than `/reports/<key>` — the card is the same card either way, and
 *  a second copy of it drifted the moment one of them got counts. */
function ReportCard({ title, summary, to, stats, spark }: { title: string; summary: string; to: string; stats: ReportStat[]; spark?: ReportSpark }) {
  const [lead, ...rest] = stats;
  // The line's text equivalent: where it starts and ends, in the card's own units.
  const sparkLabel = spark ? `${spark.label}: ${cell(spark.values[0] ?? 0, spark.kind)} to ${cell(spark.values.at(-1) ?? 0, spark.kind)}` : undefined;
  return (
    <Link to={to} className="flex flex-col rounded border border-border bg-recessed px-4 py-3 no-underline transition-colors hover:border-foreground-subtle">
      <div className="kicker">{title}</div>
      {lead ? (
        <>
          <div className="mt-1.5 flex items-end justify-between gap-3">
            <div className="font-mono text-ui-page leading-none tabular-nums text-foreground">{statValue(lead)}</div>
            {/* Quiet: the figure is the answer, the line only its direction. */}
            {spark && <Sparkline values={spark.values} label={sparkLabel} width={88} height={22} />}
          </div>
          <div className="mt-1 text-ui-xs text-foreground-muted">{statLabelInline(lead.label)}</div>
          {rest.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 border-t border-border pt-2 text-ui-xs text-foreground-subtle">
              {rest.map((st) => (
                <span key={st.label}>
                  <span className="tabular-nums text-foreground-muted">{statValue(st)}</span> {statLabelInline(st.label)}
                </span>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="mt-1 text-ui-xs leading-snug text-foreground-subtle">{summary}</div>
      )}
    </Link>
  );
}

/**
 * A straight download (the newsletter's postal list): the same card,
 * with the button in place of a destination. POSTed through `downloadCsv`, so
 * the file and its Activity line are one server operation.
 */
function DownloadCard({ download }: { download: ReportDownload }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setBusy(true);
    setError(null);
    downloadCsv(download.href, {})
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Download failed"))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col rounded border border-border bg-recessed px-4 py-3">
      <div className="kicker">{download.title}</div>
      <div className="mt-1 text-ui-xs leading-snug text-foreground-subtle">{download.summary}</div>
      <div className="mt-auto pt-3">
        <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={busy} onClick={run}>
          {busy ? "Downloading…" : "Download CSV"}
        </button>
      </div>
      {error && <p className="mt-2 text-ui-xs text-danger">{error}</p>}
    </div>
  );
}

export function ReportsList() {
  const [reports, setReports] = useState<ReportDef[] | null>(null);
  const [overview, setOverview] = useState<Partial<Record<ReportKey, ReportStat[]>>>({});
  const [sparks, setSparks] = useState<Partial<Record<ReportKey, ReportSpark>>>({});
  const [external, setExternal] = useState<ExternalReport[]>([]);
  const [externalOverview, setExternalOverview] = useState<Record<string, ReportStat[]>>({});
  const [downloads, setDownloads] = useState<ReportDownload[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/reports")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { reports: ReportDef[]; overview: Partial<Record<ReportKey, ReportStat[]>>; sparks?: Partial<Record<ReportKey, ReportSpark>>; external: ExternalReport[]; externalOverview?: Record<string, ReportStat[]>; downloads?: ReportDownload[] }) => {
        if (!live) return;
        setReports(d.reports);
        setOverview(d.overview ?? {});
        setSparks(d.sparks ?? {});
        setExternal(d.external ?? []);
        setExternalOverview(d.externalOverview ?? {});
        setDownloads(d.downloads ?? []);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load reports"));
    return () => {
      live = false;
    };
  }, []);


  return (
    <div className="p-6">
      {/* No standfirst — see docs/copy-style.md. */}
      <h1 className="font-serif text-ui-page leading-tight">Reports</h1>

      {error && <p className="mt-4 text-ui-sm text-danger">Couldn’t load reports: {error}</p>}
      {!error && reports === null && <p className="mt-4 text-ui-sm text-foreground-subtle">Loading…</p>}

      {/* Full width, four across, as the artboard draws it: a narrower column
          leaves most of a desktop screen empty and pushes the events/journal/
          email group below the fold. */}
      {reports && (
        <div className="mt-6 flex flex-col gap-6">
          {DISPLAY_GROUPS.map(([heading, groups]) => {
            // The Membership report's three tabs are one card, led by the first
            // tab this reader may open (all three share one capability).
            const membershipLead = reports.find((r) => inMembershipReport(r.key));
            const inGroup = reports.filter((r) => groups.includes(r.group) && (!inMembershipReport(r.key) || r === membershipLead));
            const externalHere = external.filter((r) => groups.includes(r.group));
            const downloadsHere = downloads.filter((r) => groups.includes(r.group));
            if (inGroup.length === 0 && externalHere.length === 0 && downloadsHere.length === 0) return null;
            const present = new Set([...inGroup, ...externalHere, ...downloadsHere].map((r) => r.group));
            return (
              <section key={heading}>
                <div className="kicker mb-2">{displayGroupHeading(heading, groups, present)}</div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {inGroup.map((def) => (
                    <ReportCard key={def.key} title={inMembershipReport(def.key) ? MEMBERSHIP_REPORT.title : def.title} summary={def.summary} to={`/reports/${def.key}`} stats={overview[def.key] ?? []} spark={sparks[def.key]} />
                  ))}
                  {/* Bespoke-page reports (journal readership, the payments
                      ledger, broken links) sit in the same grid and use the
                      same card — from here they're just reports. One that has a
                      cheap headline count carries it; the two that would need a
                      period to mean anything fall back to their summary. */}
                  {externalHere.map((r) => (
                    <ReportCard key={r.key} title={r.title} summary={r.summary} to={r.path} stats={externalOverview[r.key] ?? []} />
                  ))}
                  {downloadsHere.map((d) => (
                    <DownloadCard key={d.key} download={d} />
                  ))}
                </div>
              </section>
            );
          })}

          {/* 🛑 EVERY LIST, NOT THE UNIFORM ONE. The index draws `external` in
              the same grids as `reports`, so keyed on `reports` alone a journal
              admin, whose only report is the bespoke Journal readership page,
              would see their card AND "No reports are available for your role."
              underneath it, and the same for a website editor with Broken
              links. The index's own gate is the union of all three, the
              downloads included (`canSeeAnyReport` in lib/reports.ts); its
              empty state has to be the same union or the two disagree. */}
          {reports.length === 0 && external.length === 0 && downloads.length === 0 && (
            <p className="rounded border border-border bg-recessed px-4 py-6 text-ui-sm text-foreground-subtle">
              No reports are available for your role.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** One report. Renders whatever the catalogue returns — it knows no report by name. */
export function ReportView() {
  const { key = "" } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [table, setTable] = useState<ReportTable | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped to re-fetch the table after an action — the effect below keys on it.
  const [version, setVersion] = useState(0);
  const loadedFor = useRef<string | null>(null);
  // Which action is running: a row's index, or "table" for the whole-table one.
  // One at a time — a second Retry while one is in flight is a second request
  // to the same provider for no better answer.
  const [busy, setBusy] = useState<number | "table" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Only send dates the user actually chose. The server picks each report's own
  // default (renewals looks FORWARD, sales back); always sending a client-computed
  // backward window here silently overrode that and made the renewals default wrong.
  const chosenFrom = params.get("from");
  const chosenTo = params.get("to");
  // A history report asks "how far back", not "between these two dates" — see
  // lib/membership-history.ts. It rides the URL like the period does, so a range
  // is shareable and survives a refresh.
  const rangeParam = params.get("range");
  const range: HistoryRangeKey = rangeParam && isHistoryRange(rangeParam) ? rangeParam : "12m";
  const usesRange = key === "membership-over-time";
  // Filters ride the URL exactly as the period does — `f.<dimension>=<value>`,
  // repeated for a multiple selection — so a narrowed view is shareable, is
  // bookmarkable, and survives a refresh. The API parses the same prefix.
  const filterQuery = useMemo(() => {
    const out = new URLSearchParams();
    for (const [name, value] of params) if (name.startsWith("f.") && value) out.append(name, value);
    return out.toString();
  }, [params]);
  const query = [usesRange ? `range=${range}` : chosenFrom && chosenTo ? `from=${chosenFrom}&to=${chosenTo}` : "", filterQuery].filter(Boolean).join("&");
  /** The report and the period — everything about the query EXCEPT the filters.
   *  What a change of it means is "a different question", which starts blank. */
  const structural = `${key}|${usesRange ? range : `${chosenFrom ?? ""}|${chosenTo ?? ""}`}`;
  const fallback = useMemo(() => defaultPeriod(new Date()), []);
  // The inputs show what actually ran: the user's choice, else the period the
  // server reports back, else the generic fallback while loading.
  const from = chosenFrom ?? table?.period?.from ?? fallback.from;
  const to = chosenTo ?? table?.period?.to ?? fallback.to;

  useEffect(() => {
    let live = true;
    // A reload after an action keeps the table on screen (the rows are what
    // changed, and a flash of "Loading…" under a button just pressed reads as
    // the page going away); a new report or period starts blank.
    //
    // 🛑 AND A FILTER TICK COUNTS AS A RELOAD, NOT A NEW PAGE. The filters are
    // rendered FROM the table, so blanking it on every tick would unmount the
    // panel the reader is using: the box they had just ticked would vanish under
    // the pointer and come back a moment later, checked. The period and the report
    // still start blank — those are a different question, and stale figures
    // under new dates would be a wrong answer rather than a slow one.
    if (loadedFor.current !== structural) setTable(null);
    loadedFor.current = structural;
    setError(null);
    fetch(`/api/reports/${key}${query ? `?${query}` : ""}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status === 403 ? "You don’t have access to this report" : `HTTP ${r.status}`))))
      .then((d: { table: ReportTable }) => live && setTable(d.table))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load this report"));
    return () => {
      live = false;
    };
  }, [key, query, structural, version]);

  /**
   * Run a row's or the table's action. The POST answers in one of two shapes:
   * a result (the row was retried; reload now), or a `jobId` (the work went to
   * the queue; poll it until it is done, then reload). Errors show beside the
   * controls rather than replacing the table, which is still right.
   */
  const runAction = async (action: ReportAction, who: number | "table") => {
    setBusy(who);
    setActionError(null);
    try {
      const r = await api<{ jobId?: string | null }>("POST", action.endpoint, action.body ?? {});
      if (typeof r.jobId === "string") {
        const until = Date.now() + ACTION_POLL_DEADLINE_MS;
        while (Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, ACTION_POLL_MS));
          const s = await api<{ state: string | null }>("GET", `${action.endpoint}?job=${encodeURIComponent(r.jobId)}`);
          if (s.state === "done" || s.state === null) break;
        }
      }
      setVersion((v) => v + 1);
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : "That didn’t work");
    } finally {
      setBusy(null);
    }
  };

  const setPeriod = (next: { from?: string; to?: string }) => {
    const merged = new URLSearchParams(params);
    merged.set("from", next.from ?? from);
    merged.set("to", next.to ?? to);
    setParams(merged, { replace: true });
  };

  /** Tick or untick one value of one dimension, in the URL. */
  const toggleFacet = (dimension: string, value: string) => {
    const merged = new URLSearchParams(params);
    const name = `f.${dimension}`;
    const current = merged.getAll(name);
    merged.delete(name);
    for (const v of current) if (v !== value) merged.append(name, v);
    if (!current.includes(value)) merged.append(name, value);
    setParams(merged, { replace: true });
  };

  // 🛑 THE WAY OUT, AND IT HAS TO WORK FROM A VIEW SHOWING NOTHING. A report
  // that has been narrowed past its floor draws no figures, so Clear is the one
  // control on the screen that is guaranteed to change what it shows.
  const facetFilterNames = [...new Set([...params.keys()].filter((n) => n.startsWith("f.")))];
  const clearFacets = () => {
    const merged = new URLSearchParams(params);
    for (const name of facetFilterNames) merged.delete(name);
    setParams(merged, { replace: true });
  };

  // Row click → the people behind the number. The point of the section: the count
  // and the people stop living in different places.
  //
  // 🛑 ONLY A DRILL THE READER'S PEOPLE LIST CAN SHOW. The counting reports open
  // to roles without the list (the Events admin) or with part of it (the Emails
  // admin: tier, status and country, not the UK nation), and a drill into a
  // list the role cannot see would bounce it to its own section, or show
  // nobody behind a count of 40. Such a row is a figure, not a link. The same
  // for an event: the Treasurer reads the Events report and reaches no Events.
  const me = useContext(MeContext);
  // The Registration officer's People while UKCP renewals are hidden from her
  // (`peopleHomeFor`): the crumb names People, as the top bar does.
  const isPeopleHome = me !== null && peopleHomeFor(me) === `/reports/${key}`;
  const drillOpens = (drill: NonNullable<ReportTable["rows"][number]["drill"]>): boolean => {
    if (me === null) return true;
    if (drill.to === "event") return roleReaches(me.roles, "events");
    if (drill.to !== "people") return true;
    const { status, tier, country, nation } = drill.params;
    return filterReadableBy(me.roles, { statuses: status ? [status] : [], tiers: tier ? [tier] : [], countries: country ? [country] : [], nations: nation ? [nation] : [] });
  };
  const openDrill = (drill: NonNullable<ReportTable["rows"][number]["drill"]>) => {
    if (drill.to === "member") return navigate(`/people/${drill.params.id}`);
    if (drill.to === "event") return navigate(`/events/${drill.params.id}`);
    if (drill.to === "campaign") return navigate(`/emails/${drill.params.id}`);
    const q = new URLSearchParams(drill.params).toString();
    navigate(drill.to === "people" ? `/?${q}` : `/donations?${q}`);
  };

  const align = (kind: "text" | "number" | "money") => (kind === "text" ? "text-left" : "text-right tabular-nums");
  const hasRowActions = table?.rows.some((r) => r.action != null) ?? false;

  // Map or table, for a report that has a map. The map first: it is the
  // reason to open a report of places. Rides the URL like the period.
  const view: "map" | "table" = table?.map && params.get("view") !== "table" ? "map" : "table";
  const setView = (v: "map" | "table") => {
    const merged = new URLSearchParams(params);
    if (v === "table") merged.set("view", "table");
    else merged.delete("view");
    setParams(merged, { replace: true });
  };
  /** One place per top-level row: the country, the mapped column's figure,
   *  and the row's breakdown (the UK's nations) for the tooltip. */
  const places = useMemo(() => {
    if (!table?.map) return [];
    const at = table.columns.findIndex((c) => c.key === table.map!.value);
    const kind = table.columns[at]?.kind ?? "number";
    return table.rows.flatMap((r, i) => {
      if (r.subrow) return [];
      const subs: string[] = [];
      for (let j = i + 1; j < table.rows.length && table.rows[j]!.subrow; j++) {
        const sub = table.rows[j]!;
        // The nations only: a region row ("England · London") is a level below.
        if (String(sub.cells[1]).includes(" · ")) continue;
        subs.push(`${sub.cells[1]} ${cell(sub.cells[at] ?? null, kind)}`);
      }
      return [{ name: String(r.cells[0]), value: Number(r.cells[at] ?? 0), detail: subs.length ? subs.join(" · ") : undefined }];
    });
  }, [table]);
  const mapKind = table?.map ? (table.columns.find((c) => c.key === table.map!.value)?.kind ?? "number") : "number";
  const family = inMembershipReport(key);

  // `stackOnPhone`: below `sm` the table is a grid, one column per figure. A
  // row's labels share its first line, its figures take the second, and the
  // header keeps the figure labels alone. The grid placement is inline and
  // inert while the table is a table, so the desktop layout and the printout
  // are untouched.
  const stack = table?.stackOnPhone === true && !hasRowActions;
  const figureCount = table ? table.columns.filter((c) => c.kind !== "text").length : 0;
  const firstFigure = table ? table.columns.findIndex((c) => c.kind !== "text") : -1;
  const stacked = (cls: string) => (stack ? cls : "");
  /** Where a cell sits on a stacked row: labels split the first line between
   *  them, and the first figure starts the second. */
  const place = (j: number, shownLabels: number[]): CSSProperties | undefined => {
    if (!stack || !table) return undefined;
    if (j === firstFigure) return { gridColumnStart: 1 };
    const k = shownLabels.indexOf(j);
    if (k < 0) return undefined;
    const each = Math.max(1, Math.floor(figureCount / shownLabels.length));
    const span = k === shownLabels.length - 1 ? Math.max(1, figureCount - each * k) : each;
    return { gridColumn: `span ${span} / span ${span}` };
  };
  const labelsOf = (grouped: boolean) =>
    table ? table.columns.flatMap((c, j) => (c.kind === "text" && !(grouped && j === 0) ? [j] : [])) : [];

  /**
   * The filters, as the LEFT RAIL every admin list has — `ListLayout`'s own
   * sidebar, not a panel of this page's making.
   *
   * 🛑 THE SAME COMPONENT, SO THE SAME BEHAVIOUR. A bar of the page's own would
   * be a second kind of filter control in the admin: a different place to look,
   * a different keyboard order, and its own answer to what a phone does with it.
   * `ListLayout` already has the answer — a column at
   * `lg`, a "Filters ▾" disclosure below it, `print:hidden` — and every list
   * screen already teaches it.
   *
   * Null when the report has no filters, which is thirteen of the fifteen:
   * `ListLayout` then renders the content alone, with no rail and no empty band.
   */
  const facetSidebar =
    table?.facets && table.facets.length > 0 ? (
      <>
        <FacetHeader hasFilters={facetFilterNames.length > 0} onClear={clearFacets} />
        {table.facets.map((g) => (
          <FacetGroup
            key={g.key}
            title={g.label}
            items={g.options.map((o) => ({
              id: `${g.key}:${o.value}`,
              label: o.label,
              checked: o.selected,
              // A withheld count is at least one — the server only returns
              // options something matches — so `1` keeps the option live,
              // tickable and untickable, and `countLabel` is what the reader
              // actually sees. The number itself never reaches the browser.
              count: o.count ?? 1,
              countLabel: o.count == null ? "—" : undefined,
              onToggle: () => toggleFacet(g.key, o.value),
            }))}
          />
        ))}
      </>
    ) : null;

  return (
    <SettingsSubPage backTo={isPeopleHome ? null : "/reports"} backLabel={isPeopleHome ? "People" : "Reports"} title={family ? MEMBERSHIP_REPORT.title : (table?.title ?? "Report")} flush>
      {/* The Membership report's sub-reports: each its own URL, so a tab is
          shareable and Back returns to the one before. */}
      {family && (
        <div className="print:hidden">
          <HarbourTabs label="Membership" items={MEMBERSHIP_REPORT.tabs.map((t) => ({ key: t.key, label: t.label }))} value={key} onChange={(k) => navigate(`/reports/${k}`)} />
        </div>
      )}
      {error && <p className="px-7 py-6 text-ui-sm text-danger">{error}</p>}
      {!error && table === null && <p className="px-7 py-6 text-ui-sm text-foreground-subtle">Loading…</p>}

      {/* A table of figures gets the width too: capped at 900px its columns
          crowded and it scrolled sideways on a screen with room to spare. */}
      {table && (
        <ListLayout sidebar={facetSidebar} sheet={{ active: facetFilterNames.length, ...table.matching, onClear: clearFacets }}>
        <div className="flex flex-col gap-6 px-7 py-6">
          {/* Print-only date range: the title prints from the page heading, but the
              range lives in hidden controls — and a table of figures with no date
              range can't be trusted six months later. */}
          {table.period && (
            <p className="hidden text-ui-xs print:block">
              {table.period.from} to {table.period.to}
            </p>
          )}
          {table.asAt && <p className="hidden text-ui-xs print:block">As at {shortDayKey(table.asAt)}</p>}

          {/* Controls */}
          <div className="flex flex-wrap items-end justify-between gap-3 print:hidden">
            {usesRange ? (
              /* How far back, as a segmented set rather than two date inputs: a
                 start date that landed mid-month would make the first bar a
                 partial month pretending to be a whole one. A range with no data
                 yet is still offered — it fills in as history accumulates, and
                 the report says which months it cannot answer for rather than
                 drawing them as zero. */
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="kicker mr-1">Back</span>
                {HISTORY_RANGES.map((r) => (
                  <button
                    key={r.key}
                    type="button"
                    aria-pressed={r.key === range}
                    onClick={() => {
                      const merged = new URLSearchParams(params);
                      merged.set("range", r.key);
                      setParams(merged, { replace: true });
                    }}
                    className={`rounded border px-2.5 py-1 text-ui-xs ${
                      r.key === range ? "border-primary bg-accent text-foreground" : "border-border text-foreground-muted hover:border-foreground-subtle"
                    }`}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            ) : table.period ? (
              <div className="flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1">
                  <span className={lbl}>From</span>
                  <input type="date" value={from} onChange={(e) => setPeriod({ from: e.target.value })} className={`${inputCls} w-auto`} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={lbl}>To</span>
                  <input type="date" value={to} onChange={(e) => setPeriod({ to: e.target.value })} className={`${inputCls} w-auto`} />
                </label>
              </div>
            ) : (
              // 🛑 NOTHING. A report with no period picker says nothing here: "A
              // snapshot of right now." would tell the reader what a report they are
              // already looking at is.
              <span />
            )}

            <div className="flex items-center gap-2">
              {/* The whole-table action, when the report has one ("Retry all").
                  Primary: it is the thing this report exists to let the office
                  do, and the two beside it are furniture every report has. */}
              {table.action && (
                <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy !== null} onClick={() => void runAction(table.action!, "table")}>
                  {busy === "table" ? (table.action.busyLabel ?? table.action.label) : table.action.label}
                </button>
              )}
              {/* 🛑 NEITHER CONTROL WHILE THE REPORT IS WITHHOLDING. Print would
                  put the refusal on paper, and the CSV would be the one route
                  round a screen that has decided it may not show these figures
                  — a download of the numbers behind a blank page. */}
              {table.map && !table.withheld && table.rows.length > 0 && <ViewSwitch view={view} onChange={setView} />}
              {(!table.withheld || table.rows.length > 0) && (
                <>
                  <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => window.print()}>
                    Print / PDF
                  </button>
                  <a className="btn btn-ghost px-3 py-1.5 text-ui-xs" href={`/api/reports/${key}?${query ? `${query}&` : ""}format=csv`}>
                    Download CSV
                  </a>
                </>
              )}
            </div>
          </div>

          {actionError && <p className="text-ui-sm text-danger">{actionError}</p>}

          {/* No line above the figures. `lead` is gone — see lib/reports.ts. */}
          {table.stats && table.stats.length > 0 && <Stats stats={table.stats} />}
          {table.trend && table.trend.length > 1 && <Trend trend={table.trend} form={table.trendForm} title={table.title} />}
          {table.chart && <ChartBlock chart={table.chart} />}

          {/* The instruments: the shape of every dimension at a glance, above
              the figures that make them up. Each one links to its own rows.

              🛑 `print:hidden`, and it is not an oversight. A printed report is
              the figures and their caveats, as it has always been; these are
              background colours, which a printer drops, and a stack of empty
              outlines is worse than no chart. Nothing about the printout
              changes. */}
          {table.instruments && table.instruments.length > 0 && (
            // Two across, never three: a row carries its answer in full, and
            // the longest of them ("Black, African, Caribbean or Black British")
            // needs the width. See the label in `Instrument`.
            <div className={table.instruments.length === 1 ? "grid gap-3 print:hidden" : "grid gap-3 sm:grid-cols-2 print:hidden"}>
              {table.instruments.map((ins) => (
                <Instrument key={ins.key} instrument={ins} />
              ))}
            </div>
          )}

          {table.withheld && (
            <div className="rounded border border-border bg-recessed px-4 py-6">
              <p className="text-ui-sm text-foreground">{table.withheld}</p>
            </div>
          )}

          {table.rows.length === 0 ? (
            !table.withheld && <p className="rounded border border-border bg-recessed px-4 py-6 text-ui-sm text-foreground-subtle">Nothing in this period.</p>
          ) : (
            <>
            {/* The map is the screen's; a printout carries the table. */}
            {view === "map" && (
              <div className="print:hidden">
                <Suspense fallback={<div className="h-[420px] rounded border border-border bg-recessed" />}>
                  <CountryMap places={places} label={`${table.title}, on a map`} format={(n) => cell(n, mapKind)} />
                </Suspense>
              </div>
            )}
            <div className={`overflow-x-auto rounded border border-border ${view === "map" ? "hidden print:block" : ""}`}>
              <table
                className={`w-full border-collapse text-ui-sm ${stacked("max-sm:block")}`}
                style={stack ? ({ "--figures": figureCount } as CSSProperties) : undefined}
              >
                {/* The table's own caption: read with the table by a screen
                    reader, carried onto a printout, and at the top of the thing
                    it qualifies rather than under a heading somewhere. */}
                {table.caption && <caption className={`px-4 pb-2 pt-3 text-left text-ui-xs text-foreground-subtle ${stacked("max-sm:block")}`}>{table.caption}</caption>}
                <thead className={stacked("max-sm:block")}>
                  <tr className={`border-b border-border ${stacked(STACK_ROW)}`}>
                    {table.columns.map((c) => (
                      <th
                        key={c.key}
                        scope="col"
                        className={`col-head px-4 py-2 ${align(c.kind)} ${stacked(c.kind === "text" ? "max-sm:hidden" : "max-sm:px-1")}`}
                      >
                        {c.label}
                      </th>
                    ))}
                    {/* A trailing column for row actions, headed by nothing:
                        the button says what it does. Not a table column — the
                        CSV does not carry it, and totals never reach it.

                        🛑 PINNED TO THE RIGHT EDGE BELOW `lg`. A five-column
                        report at 390 overflows, and the action is the LAST
                        column — so on "Addresses that could not be placed"
                        Retry would sit off-screen with nothing saying it was
                        there. The reader still
                        scrolls to read the middle columns; what they must not
                        have to scroll for is the one thing on the row they can
                        do. Only reports with row actions have this column at
                        all, and `max-lg:` leaves the desktop table untouched —
                        including its row hover, which a sticky cell could not
                        follow. */}
                    {hasRowActions && (
                      <th scope="col" className={`px-4 py-2 ${STICKY_ACTION}`}>
                        <span className="sr-only">Action</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className={stacked("max-sm:block")}>
                  {table.rows.map((row, i) => {
                    const drill = row.drill && drillOpens(row.drill) ? row.drill : undefined;
                    // Show a repeated first column once per group, so a month reads as
                    // a heading rather than being restated on every line.
                    const grouped = table.groupFirstColumn === true && i > 0 && table.rows[i - 1]?.cells[0] === row.cells[0];
                    const shownLabels = labelsOf(grouped);
                    // A row with its own action (Retry) cannot also BE a button:
                    // one control inside another is announced as neither. Its
                    // drill moves to a button on the first cell; the click on the
                    // rest of the row still opens it.
                    const rowIsButton = drill !== undefined && !row.action;
                    return (
                      <tr
                        key={i}
                        // The instrument above the table links here. `scroll-mt`
                        // so the row lands below the sticky admin header rather
                        // than under it.
                        id={row.anchor}
                        onClick={drill ? () => openDrill(drill) : undefined}
                        // Keyboard-first is a house rule (docs/keyboard.md): a
                        // mouse-only drill means a keyboard user can't use the
                        // feature this section exists for.
                        onKeyDown={rowIsButton ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDrill(drill); } } : undefined}
                        tabIndex={rowIsButton ? 0 : undefined}
                        role={rowIsButton ? "button" : undefined}
                        className={`border-b border-border last:border-b-0 ${row.anchor ? "scroll-mt-24" : ""} ${drill ? "cursor-pointer hover:bg-hover focus-visible:bg-recessed focus-visible:outline-none" : ""} ${stacked(STACK_ROW)}`}
                        title={drill ? (drill.to === "people" || drill.to === "donations" ? "Open the people behind this number" : "Open this record" ) : undefined}
                      >
                        {table.columns.map((c, j) => (
                          // A subrow is a breakdown of the row above: its label
                          // steps in and reads quieter, so the four nations
                          // under the United Kingdom read as its parts and not
                          // as four more countries.
                          <td
                            key={c.key}
                            style={place(j, shownLabels)}
                            className={`px-4 ${grouped && j === 0 ? "pb-2" : row.subrow ? "py-1" : "py-2"} ${align(c.kind)} ${row.subrow ? "text-foreground-muted" : ""} ${row.subrow && j === 1 ? "pl-8" : ""} ${stacked(stackCell(c.kind, grouped && j === 0, row.subrow === true && j === 1))}`}
                          >
                            {grouped && j === 0 ? (
                              <span aria-hidden="true" className="select-none text-transparent">·</span>
                            ) : drill && !rowIsButton && j === 0 ? (
                              <button
                                type="button"
                                className="text-left underline-offset-2 hover:underline"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDrill(drill);
                                }}
                              >
                                {cell(row.cells[j] ?? null, c.kind)}
                              </button>
                            ) : (
                              cell(row.cells[j] ?? null, c.kind)
                            )}
                          </td>
                        ))}
                        {hasRowActions && (
                          <td className={`px-4 py-1 text-right ${STICKY_ACTION}`}>
                            {row.action && (
                              // The click stops here: a click on the row opens
                              // the record, and Retry must not also open it.
                              <button
                                type="button"
                                className="btn btn-ghost px-2.5 py-1 text-ui-xs"
                                disabled={busy !== null}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void runAction(row.action!, i);
                                }}
                              >
                                {busy === i ? (row.action.busyLabel ?? row.action.label) : row.action.label}
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                {table.totals && (
                  <tfoot className={stacked("max-sm:block")}>
                    <tr className={`border-t border-border bg-recessed font-medium ${stacked(STACK_ROW)}`}>
                      {table.columns.map((c, j) => (
                        <td key={c.key} style={place(j, labelsOf(false))} className={`px-4 py-2 ${align(c.kind)} ${stacked(stackCell(c.kind, false, false))}`}>
                          {cell(table.totals?.[j] ?? null, c.kind)}
                        </td>
                      ))}
                      {/* The totals row has no action, but its cell still has to
                          be pinned or the column would slide out from under the
                          rows above it. */}
                      {hasRowActions && <td className={STICKY_ACTION_TOTALS} />}
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            </>
          )}

          {/* The claims: HMRC's schedule for the next one, and those filed. */}
          {key === "gift-aid" && !table.withheld && <GiftAidClaims onChange={() => setVersion((v) => v + 1)} />}

          {/* Caveats travel WITH the numbers, including onto a printout — a figure
              read six months later needs to carry its own definition. */}
          {table.notes && table.notes.length > 0 && (
            <div className="flex flex-col gap-1 border-t border-border pt-3 text-ui-xs text-foreground-subtle">
              {table.notes.map((n) => (
                <p key={n}>{n}</p>
              ))}
            </div>
          )}
        </div>
        </ListLayout>
      )}
    </SettingsSubPage>
  );
}
