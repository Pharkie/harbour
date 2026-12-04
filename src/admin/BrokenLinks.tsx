import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "./apiFetch";
import { LINK_MARKS, LINK_SOURCE_LABELS, linkBlockLabel, linkMarkLabel, linkOutcomeLabel, type LinkBlockReason, type LinkMark, type LinkOutcome, type LinkSource } from "../lib/link-check";
import type { Me } from "./data";
import { roleCan } from "../lib/capabilities";
import { shortDate } from "../lib/format";
import { inputRowCls } from "./field-styles";

// Reports → Broken links (docs/reports.md). Every link in the organisation's editable
// content, what it does when you follow it, and what the office concluded.
//
// A bespoke page rather than a `runReport` definition, for the reason
// EXTERNAL_REPORTS exists: the uniform renderer draws a table you READ, and
// every row here carries an action. See lib/reports.ts.
//
// NO HELPER TEXT ANYWHERE ON THIS SCREEN (docs/copy-style.md). The outcomes are
// facts — "Not found", "Bot-protected" — and a sentence under each one
// explaining what a 404 is would be explaining the reader's own job to them.

type Place = { source: LinkSource; sourceId: string; label: string; path: string | null; context: string; excerpt: string };

type Row = {
  id: string;
  kind: string;
  url: string;
  outcome: LinkOutcome;
  statusCode: number | null;
  redirectTarget: string | null;
  blockReason: LinkBlockReason | null;
  lastCheckedAt: string | null;
  brokenSince: string | null;
  mark: LinkMark | null;
  markOutcome: LinkOutcome | null;
  markedAt: string | null;
  markedByName: string | null;
  silenced: boolean;
  places: Place[];
};

type Report = {
  rows: Row[];
  counts: { attention: number; broken: number; redirected: number; silenced: number; ok: number; total: number };
  lastRunAt: string | null;
};

const fmtDate = (iso: string | null): string => (iso ? shortDate(new Date(iso)) : "—");

/** A `page:<uuid>` key is machinery. The reader wants the words that were
 *  linked and the page they are on, both of which are on the occurrence. */
const displayTarget = (row: Row): string => (row.kind === "page" ? (row.places[0]?.excerpt || "Internal page link") : row.url);

/** The outcome, coloured by whether anyone has to do anything. `bot_protected`
 *  and `redirected` are deliberately not red: the first is a working site and
 *  the second is a working link, and colouring them as failures is how the
 *  office learns to distrust the whole column. */
function Outcome({ row }: { row: Row }) {
  const broken = row.outcome === "not_found" || row.outcome === "server_error" || row.outcome === "timeout" || row.outcome === "unreachable";
  const tone = broken ? "text-danger" : row.outcome === "ok" ? "text-foreground-subtle" : "text-foreground-muted";
  return (
    <span className={`whitespace-nowrap ${tone}`}>
      {linkOutcomeLabel(row.outcome)}
      {row.statusCode != null && <span className="ml-1 tabular-nums text-foreground-subtle">{row.statusCode}</span>}
      {/* "Unreachable" on its own is the unexplained verdict that makes an
          office stop trusting a checker. When we refused to send the request
          at all — a private address, a container name, an odd port — the row
          says which, because that changes what the reader does about it. */}
      {row.blockReason && <span className="ml-1 text-foreground-subtle">· {linkBlockLabel(row.blockReason)}</span>}
    </span>
  );
}

/**
 * The three cells that read the same on a card as they do in a row. Shared
 * rather than written twice: a second copy is where the card and the table
 * start disagreeing about what a link's mark says.
 *
 * `break-words`, not `break-all`: an address only breaks where it has to, so a
 * card gets a full line of it rather than six characters.
 */
function LinkTarget({ row }: { row: Row }) {
  return (
    <>
      <span className="break-words text-foreground">{displayTarget(row)}</span>
      {row.redirectTarget && <div className="mt-0.5 break-words text-ui-xs text-foreground-subtle">→ {row.redirectTarget}</div>}
      {row.mark && (
        <div className="mt-0.5 text-ui-xs text-foreground-subtle">
          {linkMarkLabel(row.mark)}
          {row.markedByName ? ` · ${row.markedByName}` : ""}
          {row.markedAt ? ` · ${fmtDate(row.markedAt)}` : ""}
        </div>
      )}
    </>
  );
}

function Places({ row }: { row: Row }) {
  return (
    <>
      {row.places.map((p) => (
        <div key={`${p.source}-${p.sourceId}-${p.context}`} className="leading-snug">
          {p.path ? (
            <Link to={p.path} className="text-primary no-underline hover:underline">
              {p.label}
            </Link>
          ) : (
            <span>{p.label}</span>
          )}
          <span className="text-ui-xs text-foreground-subtle"> · {LINK_SOURCE_LABELS[p.source]} · {p.context}</span>
        </div>
      ))}
    </>
  );
}

function MarkSelect({ row, onMark, id }: { row: Row; onMark: (row: Row, mark: LinkMark | null) => void | Promise<void>; id?: string }) {
  return (
    <select
      id={id}
      // A field in a link's row: 32px from `lg`, 44px and the row's width
      // below it, where it is the row's only control.
      className={`${inputRowCls} w-auto text-ui-xs max-lg:w-full`}
      value={row.mark ?? ""}
      onChange={(e) => void onMark(row, e.target.value === "" ? null : (e.target.value as LinkMark))}
      aria-label={`Mark ${displayTarget(row)}`}
    >
      <option value="">Not marked</option>
      {LINK_MARKS.map((m) => (
        <option key={m} value={m}>
          {linkMarkLabel(m)}
        </option>
      ))}
    </select>
  );
}

/** How often the screen looks again while a check is running. The run is
 *  minutes — one request per host per second — so this is a heartbeat, not a
 *  progress bar. */
const POLL_MS = 4_000;

/** A worker that never picks the job up must not leave the control spinning for
 *  ever. Generous, because a real run over a few hundred addresses at one a
 *  second genuinely takes several minutes. */
const POLL_DEADLINE_MS = 15 * 60 * 1000;

export function BrokenLinks({ me }: { me: Me }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSilenced, setShowSilenced] = useState(false);
  const [showOk, setShowOk] = useState(false);
  // 🛑 REDIRECTED IS A FILTER, NOT PART OF THE DEFAULT VIEW: a redirected 200
  // is not broken. A link that redirects and lands is a working link with a
  // stale address; it has its own tile and its own tick-box, and the row shows
  // where it landed so the office can update the link if it wants to.
  const [showRedirected, setShowRedirected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);

  const canMark = roleCan(me.roles, "website", "write");

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (showSilenced) params.set("silenced", "1");
    if (showOk) params.set("ok", "1");
    if (showRedirected) params.set("redirected", "1");
    try {
      setReport(await api<Report>("GET", `/api/reports/broken-links?${params.toString()}`));
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn’t load the report");
    }
  }, [showSilenced, showOk, showRedirected]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Links found by the scan that have no answer yet — the run's own progress,
   *  read off the figures. `summarise` files every link as silenced, needing
   *  attention, redirected, or ok; what is left over is `unchecked`. */
  const outstanding = report ? Math.max(0, report.counts.total - report.counts.attention - report.counts.redirected - report.counts.silenced - report.counts.ok) : 0;

  // 🛑 THE SCREEN WAITS; IT DOES NOT ASK THE READER TO. "Reload to see the
  // results" would be an instruction to do something the page can do itself
  // (docs/copy-style.md, "don't make me read"), so the button becomes the state
  // and the results arrive on their own.
  useEffect(() => {
    if (!checking) return undefined;
    const until = Date.now() + POLL_DEADLINE_MS;
    const timer = setInterval(() => {
      if (Date.now() > until) {
        setChecking(false);
        return;
      }
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [checking, load]);

  useEffect(() => {
    if (checking && report && outstanding === 0) setChecking(false);
  }, [checking, report, outstanding]);

  // "Check now" runs the database passes in the request and queues only the
  // fetching — minutes of other people's servers, asked one a second. So the
  // reload straight after the POST already has the right "where it appears",
  // and the polling is only waiting on the outcomes.
  const checkNow = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/api/reports/broken-links", { action: "check" });
      await load();
      setChecking(true);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn’t start a check");
    } finally {
      setBusy(false);
    }
  };

  const setMark = async (row: Row, mark: LinkMark | null) => {
    try {
      await api("POST", "/api/reports/broken-links", { action: "mark", linkId: row.id, mark });
      await load();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn’t save that");
    }
  };

  const counts = report?.counts;

  return (
    <div className="p-6">
      {/* No standfirst — see docs/copy-style.md. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h1 className="font-serif text-ui-page leading-tight">Broken links</h1>
        {canMark && (
          <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || checking} onClick={() => void checkNow()}>
            {checking ? "Checking…" : "Check now"}
          </button>
        )}
      </div>

      {error && <p className="mt-3 text-ui-sm text-danger">{error}</p>}

      {counts && (
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Stat label="Need attention" value={counts.attention} />
          <Stat label="Broken" value={counts.broken} />
          {/* Its own figure, never inside Broken. The tile and the tick-box
              below are the same set, so they are the same word. */}
          <Stat label="Redirected" value={counts.redirected} />
          <Stat label="Marked" value={counts.silenced} />
          <Stat label="Links checked" value={counts.total} hint={report?.lastRunAt ? `last checked ${fmtDate(report.lastRunAt)}` : undefined} />
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-4 text-ui-xs text-foreground-muted">
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={showSilenced} onChange={(e) => setShowSilenced(e.target.checked)} />
          Marked
        </label>
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={showRedirected} onChange={(e) => setShowRedirected(e.target.checked)} />
          Redirected
        </label>
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={showOk} onChange={(e) => setShowOk(e.target.checked)} />
          Working
        </label>
      </div>

      {!report && !error && <p className="mt-4 text-ui-sm text-foreground-subtle">Loading…</p>}

      {report && report.rows.length === 0 && (
        <p className="mt-5 rounded border border-border bg-recessed px-4 py-6 text-ui-sm text-foreground-subtle">
          {counts && counts.total === 0 ? "Nothing has been checked yet." : "Every link is working."}
        </p>
      )}

      {/* 🛑 FIVE COLUMNS DO NOT FIT A PHONE, AND THE TABLE WOULD NOT SAY SO.
          `w-full` lets the Link column squeeze to nothing rather than overflow,
          so at 390 an address draws one syllable per line, ten lines nobody
          could read. Below `lg` the row is a card instead: same five facts,
          stacked, nothing off-screen and nothing to scroll sideways. Above it,
          the table. */}
      {report && report.rows.length > 0 && (
        <>
          <ul className="mt-5 list-none p-0 lg:hidden">
            {report.rows.map((row) => (
              <li key={row.id} className={`border-b border-border py-3 last:border-b-0 ${row.silenced ? "opacity-60" : ""}`}>
                <LinkTarget row={row} />
                <div className="mt-1">
                  <Outcome row={row} />
                </div>
                <div className="mt-1">
                  <Places row={row} />
                </div>
                <div className="mt-1 text-ui-xs text-foreground-subtle">Checked {fmtDate(row.lastCheckedAt)}</div>
                {canMark && (
                  // The column heading is the label on a table and there are no
                  // headings on a card, so the card shows the label the table
                  // carries only in its `aria-label`, as the Pages tree does.
                  <div className="mt-2">
                    <label htmlFor={`mark-${row.id}`} className="kicker mb-1 block">
                      Mark
                    </label>
                    <MarkSelect row={row} onMark={setMark} id={`mark-${row.id}`} />
                  </div>
                )}
              </li>
            ))}
          </ul>

          <div className="mt-5 hidden overflow-x-auto lg:block">
            <table className="w-full border-collapse text-ui-sm">
              <thead>
                <tr className="border-b border-border text-left">
                  <th className="col-head py-2 pr-4">Link</th>
                  <th className="col-head py-2 pr-4">Where</th>
                  <th className="col-head py-2 pr-4">Outcome</th>
                  <th className="col-head py-2 pr-4">Checked</th>
                  {canMark && <th className="col-head py-2">Mark</th>}
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.id} className={`border-b border-border align-top ${row.silenced ? "opacity-60" : ""}`}>
                    <td className="max-w-[26rem] py-2.5 pr-4">
                      <LinkTarget row={row} />
                    </td>
                    <td className="py-2.5 pr-4">
                      <Places row={row} />
                    </td>
                    <td className="py-2.5 pr-4">
                      <Outcome row={row} />
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-ui-xs text-foreground-subtle">{fmtDate(row.lastCheckedAt)}</td>
                    {canMark && (
                      <td className="py-2.5">
                        <MarkSelect row={row} onMark={setMark} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded border border-border bg-recessed px-4 py-3">
      <div className="font-mono text-ui-page leading-tight tabular-nums">{value.toLocaleString("en-GB")}</div>
      <div className="kicker mt-1">{label}</div>
      {hint && <div className="mt-0.5 text-ui-xs text-foreground-subtle">{hint}</div>}
    </div>
  );
}
