import type { ReactNode } from "react";

import { INCOME_KINDS, SMALL_COUNT_LABEL, type Figure, type OverviewData, type Total } from "../lib/committee-overview";
import { pounds } from "../lib/format";
import { SettingsSubPage } from "./SectionNav";
import { LoadError, useLoad } from "./useLoad";

// Reports → Committee overview: the Society's figures as totals and trends,
// for an officer who leads rather than administers. No name, email, address or
// per-person row is ever sent to this screen, and a count of 1 to 4 arrives
// already withheld (services/committee-overview.ts); it only draws what it is
// given.

const fmt = (n: number) => n.toLocaleString("en-GB");

/** A figure, or the withheld words in the quieter ink. */
function Cell({ value, money = false }: { value: Figure; money?: boolean }) {
  if (value === null) return <span className="text-foreground-subtle">{SMALL_COUNT_LABEL}</span>;
  return <>{money ? pounds(value) : fmt(value)}</>;
}

/** A group total: exact, or rounded where a cell beside it is withheld. */
function TotalCell({ value }: { value: Total }) {
  if (typeof value === "number") return <>{fmt(value)}</>;
  return <>{"about" in value ? `about ${fmt(value.about)}` : `fewer than ${value.fewerThan}`}</>;
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="kicker mb-2">{title}</h2>
      {children}
    </section>
  );
}

/** One table: a first column of words, then figure columns, right-aligned. */
function Grid({ head, rows, label }: { head: string[]; rows: { key: string; cells: ReactNode[] }[]; label: string }) {
  return (
    <div className="rounded border border-border">
      <table className="w-full table-fixed text-ui-sm" aria-label={label}>
        <thead>
          <tr className="col-head border-b border-border text-left">
            {head.map((h, i) => (
              <th key={h} scope="col" className={`px-3 py-2 font-normal ${i === 0 ? "w-[38%]" : "text-right"}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-b border-border last:border-b-0">
              {r.cells.map((c, i) => (
                <td key={i} className={`px-3 py-2 ${i === 0 ? "" : "mono text-right text-ui-xs"}`}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CommitteeOverview() {
  const { data, error, loading } = useLoad<OverviewData>("the committee overview", "/api/reports/committee-overview");

  return (
    <SettingsSubPage backTo={null} backLabel="Reports" title="Committee overview">
      <LoadError message={error} />
      {loading && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
      {data && <Body d={data} />}
    </SettingsSubPage>
  );
}

function Body({ d }: { d: OverviewData }) {
  // Newest month first, as the Sales report lists them.
  const movement = [...d.movement].reverse();
  const income = [...d.income].reverse();
  const journal = d.journal;
  return (
    <div className="flex max-w-[880px] flex-col gap-8">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="rounded border border-border bg-recessed px-4 py-3">
          <div className="font-mono text-ui-page leading-tight tabular-nums">
            {d.members.all[0] === undefined ? <Cell value={null} /> : <TotalCell value={d.members.all[0]} />}
          </div>
          <div className="kicker mt-0.5">{d.members.statuses[0] ?? "Active"} members</div>
        </div>
        <div className="rounded border border-border bg-recessed px-4 py-3">
          <div className="font-mono text-ui-page leading-tight tabular-nums">
            <Cell value={d.renewalsDue} />
          </div>
          <div className="kicker mt-0.5">Renewals due in 60 days</div>
        </div>
        {journal && (
          <div className="col-span-2 rounded border border-border bg-recessed px-4 py-3 sm:col-span-1">
            <div className="font-mono text-ui-page leading-tight tabular-nums">{fmt(journal.last12.fulltextViews)}</div>
            <div className="kicker mt-0.5">Journal full-text views, 12 months</div>
          </div>
        )}
      </div>

      <Block title="Members by tier">
        <Grid
          label="Members by tier and status"
          head={["Tier", ...d.members.statuses]}
          rows={[
            ...d.members.rows.map((r) => ({ key: r.tier, cells: [r.tier, ...r.counts.map((c, i) => <Cell key={i} value={c} />)] })),
            { key: "all", cells: [<span key="t" className="font-medium">All tiers</span>, ...d.members.all.map((c, i) => <TotalCell key={i} value={c} />)] },
          ]}
        />
      </Block>

      <Block title="Joins, renewals and lapses by month">
        <Grid
          label="Joins, renewals and lapses by month"
          head={["Month", "Joined", "Renewed", "Lapsed"]}
          rows={movement.map((m) => ({
            key: m.month,
            cells: [m.label, <Cell key="j" value={m.joined} />, <Cell key="r" value={m.renewed} />, <Cell key="l" value={m.lapsed} />],
          }))}
        />
      </Block>

      <Block title="Income by month">
        <Grid
          label="Income by month and kind"
          head={["Month", ...INCOME_KINDS.map((k) => k.label)]}
          rows={income.map((m) => ({ key: m.month, cells: [m.label, ...INCOME_KINDS.map((k) => <Cell key={k.key} value={m[k.key]} money />)] }))}
        />
      </Block>

      <Block title="Events">
        {d.events.length === 0 ? (
          <p className="rounded border border-border bg-recessed px-4 py-4 text-ui-sm text-foreground-subtle">No events in this window.</p>
        ) : (
          <Grid
            label="Places and ticket income by event"
            head={["Event", "Places", "Ticket income"]}
            rows={d.events.map((e, i) => ({
              key: `${i}`,
              cells: [
                <span key="e">
                  {e.title}
                  <span className="mono block text-ui-xs text-foreground-subtle">{e.date}</span>
                </span>,
                <Cell key="p" value={e.places} />,
                <Cell key="i" value={e.income} money />,
              ],
            }))}
          />
        )}
      </Block>

      {journal && (
        <Block title="Journal readership">
          <Grid
            label="Journal readership"
            head={["", "Page views", "Full-text views"]}
            rows={[
              { key: "12", cells: ["Last 12 months", fmt(journal.last12.pageViews), fmt(journal.last12.fulltextViews)] },
              { key: "all", cells: ["All time", fmt(journal.pageViews), fmt(journal.fulltextViews)] },
            ]}
          />
        </Block>
      )}
    </div>
  );
}
