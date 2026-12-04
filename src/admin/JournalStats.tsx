import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ColumnChart, Donut } from "../components/charts";
import { monthLabel } from "../lib/reports";

import { ACCESS_LABEL_ADMIN } from "../lib/journal-access";
import { importedNote, lastMonths, STATS_RANGES, type JournalStats as Stats, type StatsRange } from "../lib/journal-stats";
import { issueName } from "../lib/issue-name";
import { SettingsSubPage } from "./SectionNav";
import { SortHeader as SortHead } from "./SortHeader";

// Journal → Statistics: how the content is performing (docs/journal-stats.md).
// Two tiers of engagement: page views (opened the article page) → full-text
// views (the whole article was served, inline or downloaded). Counted only when
// the reader's browser confirms them; bots + staff excluded. Days before cut-over
// are imported from Umami.

type SortKey = "pageViews" | "fulltextViews";

const fmt = (n: number) => n.toLocaleString("en-GB");

export function JournalStats() {
  const [range, setRange] = useState<StatsRange>("30d");
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("fulltextViews");

  useEffect(() => {
    let live = true;
    setStats(null);
    setError(null);
    fetch(`/api/journal/stats?range=${range}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { stats: Stats }) => live && setStats(d.stats))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load statistics"));
    return () => {
      live = false;
    };
  }, [range]);

  const topArticles = useMemo(() => (stats ? [...stats.topArticles].sort((a, b) => b[sort] - a[sort]) : []), [stats, sort]);

  // Trend: fill the trailing 12 months so quiet months show as gaps, not absences.
  const trend = useMemo(() => {
    if (!stats) return [];
    const byMonth = new Map(stats.monthly.map((m) => [m.month, m]));
    return lastMonths(12).map((month) => ({ month, fulltextViews: byMonth.get(month)?.fulltextViews ?? 0 }));
  }, [stats]);

  const fullTextReads = stats ? stats.access.open + stats.access.paywall : 0;
  const openPct = fullTextReads > 0 && stats ? Math.round((stats.access.open / fullTextReads) * 100) : 0;

  // Both columns sort one way, most read first.
  const sortHeader = (key: SortKey, label: string) => (
    <SortHead label={label} dir={sort === key ? "desc" : null} onSort={() => setSort(key)} align="right" />
  );

  return (
    <SettingsSubPage backTo="/reports" backLabel="Reports" title="Journal readership">
      {error && <p className="text-ui-sm text-danger">Couldn’t load statistics: {error}</p>}
      {!error && stats === null && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
      {stats && (
        <div className="flex max-w-[880px] flex-col gap-6">
          {/* Range control + export */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex overflow-hidden rounded border border-border" role="group" aria-label="Date range">
              {STATS_RANGES.map((r) => (
                <button
                  key={r.key}
                  type="button"
                  onClick={() => setRange(r.key)}
                  aria-pressed={range === r.key}
                  className={`px-3 py-1.5 text-ui-xs ${range === r.key ? "bg-foreground text-background" : "text-foreground-muted hover:bg-hover"}`}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <a className="btn btn-ghost px-3 py-1.5 text-ui-xs" href={`/api/journal/stats/export?range=${range}`}>
              Download CSV
            </a>
          </div>

          {/* Headline totals — the two-tier engagement funnel */}
          <div className="grid grid-cols-2 gap-3">
            {[
              { label: "Page views", value: stats.totals.pageViews },
              { label: "Full-text views", value: stats.totals.fulltextViews },
            ].map((m) => (
              <div key={m.label} className="rounded border border-border bg-recessed px-4 py-3">
                <div className="font-mono text-ui-page leading-tight tabular-nums">{fmt(m.value)}</div>
                <div className="kicker mt-0.5">{m.label}</div>
              </div>
            ))}
          </div>
          {stats.importedBefore && <p className="-mt-3 text-ui-xs text-foreground-subtle">{importedNote(stats.importedBefore)}</p>}

          {/* Top articles */}
          <section>
            <div className="kicker mb-2">Top articles</div>
            {topArticles.length === 0 ? (
              <p className="rounded border border-border bg-recessed px-4 py-6 text-ui-sm text-foreground-subtle">
                No reads recorded in this period yet.
              </p>
            ) : (
              <div className="rounded border border-border">
                {/* On a phone the issue moves under the byline and the title
                    and byline wrap: four columns would squeeze the title to a
                    letter, and a truncated title cannot be told from its
                    neighbours. */}
                <div className="col-head grid grid-cols-[1fr_56px_64px] items-center gap-3 border-b border-border px-4 py-0 sm:grid-cols-[1fr_180px_70px_70px] pointer-fine:py-2">
                  <span>Article</span>
                  <span className="hidden sm:block">Issue</span>
                  {sortHeader("pageViews", "Views")}
                  {sortHeader("fulltextViews", "Full text")}
                </div>
                {topArticles.map((a) => (
                  <div key={a.id} className="grid grid-cols-[1fr_56px_64px] items-baseline gap-3 sm:grid-cols-[1fr_180px_70px_70px] border-b border-border px-4 py-2 text-ui-sm last:border-b-0">
                    <span className="min-w-0">
                      <Link to={`/journal/${a.id}`} className="block text-foreground no-underline hover:text-primary sm:truncate">
                        {a.title}
                      </Link>
                      <span className="mono block text-ui-xs text-foreground-subtle sm:truncate">
                        {a.byline || "—"}
                        {a.access === "open" ? ` · ${ACCESS_LABEL_ADMIN.open}` : ""}
                      </span>
                      <span className="mono block text-ui-xs text-foreground-muted sm:hidden">{a.issueRef}</span>
                    </span>
                    <span className="mono hidden text-ui-xs text-foreground-muted sm:block">{a.issueRef}</span>
                    <span className="mono text-right text-ui-xs">{fmt(a.pageViews)}</span>
                    <span className="mono text-right text-ui-xs font-medium">{fmt(a.fulltextViews)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Top issues + top authors */}
          <div className="grid gap-6 sm:grid-cols-2">
            <section>
              <div className="kicker mb-2">Top issues</div>
              <div className="rounded border border-border">
                {stats.topIssues.length === 0 ? (
                  <p className="px-4 py-4 text-ui-sm text-foreground-subtle">Nothing yet.</p>
                ) : (
                  stats.topIssues.map((i) => (
                    <div key={i.id} className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-2 text-ui-sm last:border-b-0">
                      <Link to={`/journal/issues/${i.id}`} className="min-w-0 truncate text-foreground no-underline hover:text-primary">
                        {issueName(i)}
                      </Link>
                      <span className="mono shrink-0 text-ui-xs text-foreground-muted">
                        {fmt(i.fulltextViews)}{i.issuePdfViews > 0 ? ` · ${fmt(i.issuePdfViews)} PDF` : ""}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>
            <section>
              <div className="kicker mb-2">Top authors</div>
              <div className="rounded border border-border">
                {stats.topAuthors.length === 0 ? (
                  <p className="px-4 py-4 text-ui-sm text-foreground-subtle">Nothing yet.</p>
                ) : (
                  stats.topAuthors.map((a) => (
                    <div key={a.id} className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-2 text-ui-sm last:border-b-0">
                      <span className="min-w-0 truncate">{a.name}</span>
                      <span className="mono shrink-0 text-ui-xs text-foreground-muted">{fmt(a.fulltextViews)}</span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>

          {/* Open access vs paywall (full-text views) */}
          <section>
            <div className="kicker mb-2">Open access vs paywall · full-text views</div>
            {fullTextReads === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">Nothing yet.</p>
            ) : (
              <div className="rounded border border-border bg-recessed px-4 py-3">
                <Donut
                  label="Full-text views by access"
                  size={96}
                  centre={`${openPct}%`}
                  format={fmt}
                  parts={[
                    { label: "Open access", value: stats.access.open },
                    { label: "Paywall", value: stats.access.paywall, neutral: true },
                  ]}
                />
              </div>
            )}
          </section>

          {/* Monthly trend (always trailing 12 months) */}
          <section>
            <div className="kicker mb-2">Monthly full-text views · last 12 months</div>
            <div className="rounded border border-border bg-surface px-4 pb-2 pt-3">
              <ColumnChart
                label="Monthly full-text views"
                height={140}
                labels={trend.map((t) => monthLabel(t.month).replace(/^([A-Z][a-z]{2})[a-z]+/, "$1"))}
                series={[{ key: "fulltext", label: "Full-text views", values: trend.map((t) => t.fulltextViews) }]}
                format={fmt}
              />
            </div>
          </section>
        </div>
      )}
    </SettingsSubPage>
  );
}
