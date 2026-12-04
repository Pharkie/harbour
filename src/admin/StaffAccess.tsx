import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { accessMatrix, ACCESS_WORD, MATRIX_ROLES, NO_ACCESS, rowByAccess, type MatrixTable, type StaffHolder } from "../lib/access-matrix";
import { ROLE_LABELS, type AccessLevel } from "../lib/capabilities";
import { LoadError, useLoad } from "./useLoad";
import { useConfirm } from "./useConfirm";

// Reports → Staff access. Superadmin only, as its API is. What each staff role
// can see and change, drawn from `ACCESS` (the table every gate asks) by the
// same builder that writes docs/access-matrix.md, and who holds each role.
// Roles are ticked on a person's record, under Harbour access. The one control
// here is Pause all keys (API keys), which stops every staff API key at once.

const MATRIX = accessMatrix();

/**
 * A level as a tag, so a cell reads as a state and never as a control. A level
 * is a category, not a status, so it takes the teal or the neutral tag and
 * never sage, gold or coral (ds/components.html, "a tag's colour is its
 * state"): Edit teal, View neutral, both at the tag's 2px corners. A level held
 * in part is the same word in a dashed outline of its own colour, its part
 * named beside it. Whole tags carry a transparent border so every shape is one
 * size.
 */
const TAG: Record<AccessLevel, { whole: string; part: string }> = {
  edit: {
    whole: "tag tag-primary border border-transparent",
    part: "tag tag-primary border border-dashed border-current/60 bg-transparent",
  },
  read: {
    whole: "tag border border-transparent",
    part: "tag border border-dashed border-current/60 bg-transparent",
  },
};

/** The part of a row a role reaches, bracketed as `docs/access-matrix.md`
 *  writes it, the same under a tag as after a role's name. */
function Part({ part, className = "" }: { part: string; className?: string }) {
  return <span className={`text-foreground-subtle ${className}`.trim()}>({part})</span>;
}

function AccessTag({ level, partial = false }: { level: AccessLevel; partial?: boolean }) {
  return <span className={TAG[level][partial ? "part" : "whole"]}>{ACCESS_WORD[level]}</span>;
}

/** No access: the matrix's dash, quiet, and said in words to a screen reader. */
function NoAccess() {
  return (
    <>
      <span aria-hidden="true" className="text-foreground-subtle">
        {NO_ACCESS}
      </span>
      <span className="sr-only">No access</span>
    </>
  );
}

function Key() {
  const item = "flex items-center gap-2";
  return (
    <dl aria-label="Key" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-ui-sm text-foreground-muted">
      <div className={item}>
        <dt>
          <AccessTag level="edit" />
        </dt>
        <dd>View and change</dd>
      </div>
      <div className={item}>
        <dt>
          <AccessTag level="read" />
        </dt>
        <dd>Read only</dd>
      </div>
      <div className={item}>
        <dt className="flex gap-1.5">
          <AccessTag level="edit" partial />
          <AccessTag level="read" partial />
        </dt>
        <dd>Only the part named</dd>
      </div>
      <div className={item}>
        <dt>
          <span aria-hidden="true" className="inline-block w-4 text-center text-foreground-subtle">
            {NO_ACCESS}
          </span>
          <span className="sr-only">Dash</span>
        </dt>
        <dd>No access</dd>
      </div>
    </dl>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-border px-4 py-6 lg:px-7">
      <h2 className="mb-4 font-serif text-ui-section font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Holders() {
  const { data, error } = useLoad<{ staff: StaffHolder[] }>("who holds each role", "/api/staff-access");
  if (error) return <LoadError message={error} className="text-ui-sm text-danger" />;
  if (!data) return <p className="text-ui-sm text-foreground-subtle">Loading…</p>;
  return (
    <dl className="divide-y divide-border rounded border border-border text-ui-sm">
      {MATRIX_ROLES.map((role) => {
        const people = data.staff.filter((p) => p.roles.includes(role));
        return (
          <div key={role} className="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:gap-4">
            <dt className="font-medium sm:w-52 sm:shrink-0">{ROLE_LABELS[role]}</dt>
            <dd className="min-w-0">
              {people.length === 0 ? (
                <span className="text-foreground-subtle">Nobody</span>
              ) : (
                people.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && ", "}
                    <Link to={`/people/${p.id}`} className="text-primary underline underline-offset-2 hover:no-underline">
                      {p.name}
                    </Link>
                  </span>
                ))
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

type Row = MatrixTable["rows"][number];

/** A table's rows as runs of one group each: one run, headed by nothing, for
 *  a table whose rows carry none. */
function byGroup(rows: readonly Row[]): { group?: string; rows: Row[] }[] {
  const runs: { group?: string; rows: Row[] }[] = [];
  for (const row of rows) {
    const last = runs.at(-1);
    if (last && last.group === row.group) last.rows.push(row);
    else runs.push({ ...(row.group ? { group: row.group } : {}), rows: [row] });
  }
  return runs;
}

/**
 * From `lg` up, the matrix itself: a column a role, every table the same
 * widths, so a role's column runs straight down the page. The header row stays
 * at the top of the window while its table scrolls under it; its rule is a
 * shadow, because a collapsed border stays behind with the table.
 */
function MatrixGrid({ table, caption }: { table: MatrixTable; caption: string }) {
  return (
    <table className="hidden w-full table-fixed border-collapse text-ui-sm xl:table">
      <caption className="sr-only">{caption}</caption>
      <colgroup>
        <col className="w-[18%]" />
      </colgroup>
      <thead>
        <tr>
          <th scope="col" className="col-head sticky top-0 z-10 bg-surface px-2 py-2 text-left align-bottom shadow-[inset_0_-1px_0_var(--border-default)]">
            {table.rowHeading}
          </th>
          {MATRIX_ROLES.map((r) => (
            <th key={r} scope="col" className="col-head sticky top-0 z-10 bg-surface px-1 py-2 text-center align-bottom shadow-[inset_0_-1px_0_var(--border-default)]">
              {ROLE_LABELS[r]}
            </th>
          ))}
        </tr>
      </thead>
      {byGroup(table.rows).map((run) => (
        <tbody key={run.group ?? "all"}>
          {run.group && (
            <tr>
              <th scope="rowgroup" colSpan={MATRIX_ROLES.length + 1} className="kicker px-2 pb-1.5 pt-5 text-left text-foreground-subtle">
                {run.group}
              </th>
            </tr>
          )}
          {run.rows.map((row) => (
            <tr key={row.key} className="border-b border-border last:border-0 hover:bg-hover">
              <th scope="row" className="px-2 py-2 text-left align-middle font-normal">
                {row.label}
              </th>
              {row.cells.map((cell, i) => (
                <td key={MATRIX_ROLES[i]} className="px-1.5 py-2 text-center align-middle">
                  {cell.level === "none" ? (
                    <NoAccess />
                  ) : (
                    <>
                      <AccessTag level={cell.level} partial={Boolean(cell.part)} />
                      {cell.part && <Part part={cell.part} className="mt-1 block text-ui-xs" />}
                    </>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  );
}

/** Below `xl`, ten columns do not fit: each row names the roles that reach
 *  it, a line a level, and the roles that reach only part of it on a line of
 *  their own. */
function MatrixList({ table }: { table: MatrixTable }) {
  return (
    <div className="flex flex-col gap-5 xl:hidden">
      {byGroup(table.rows).map((run) => (
        <div key={run.group ?? "all"}>
          {run.group && <h3 className="kicker mb-2 text-foreground-subtle">{run.group}</h3>}
          <ul className="divide-y divide-border rounded border border-border text-ui-sm">
            {run.rows.map((row) => {
              const lines = rowByAccess(row.cells);
              return (
                <li key={row.key} className="px-4 py-3">
                  <p className="font-medium">{row.label}</p>
                  {lines.length === 0 ? (
                    <p className="mt-1.5 text-foreground-subtle">No access</p>
                  ) : (
                    <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2">
                      {lines.map((l) => (
                        <div key={`${l.level}-${l.partial}`} className="contents">
                          <dt>
                            <AccessTag level={l.level} partial={l.partial} />
                          </dt>
                          <dd>
                            {l.roles.map((r, i) => (
                              <span key={r.role}>
                                {i > 0 && ", "}
                                {r.role}
                                {r.part && (
                                  <>
                                    {" "}
                                    <Part part={r.part} />
                                  </>
                                )}
                              </span>
                            ))}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Matrix({ table, caption }: { table: MatrixTable; caption: string }) {
  return (
    <>
      <MatrixGrid table={table} caption={caption} />
      <MatrixList table={table} />
    </>
  );
}

/**
 * Pause all keys: every staff API key stops at once, until a superadmin
 * resumes them (services/api-keys.ts `setAllKeysPaused`, superadmin only).
 * Pausing asks first; resuming does not, as it only puts back what was.
 */
function PauseAllKeys() {
  const [paused, setPaused] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();

  useEffect(() => {
    void fetch("/api/api-keys/pause-all")
      .then((r) => (r.ok ? (r.json() as Promise<{ paused: boolean }>) : Promise.reject(new Error())))
      .then((d) => setPaused(d.paused))
      .catch(() => setErr("Couldn’t load whether keys are paused."));
  }, []);

  const set = async (next: boolean) => {
    if (next) {
      const ok = await confirm({
        title: "Pause all staff keys",
        consequence: "Every API key stops working at once, until a superadmin resumes all keys.",
        confirmLabel: "Pause all keys",
        cancelLabel: "Keep the keys working",
        tone: "primary",
      });
      if (!ok) return;
    }
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch("/api/api-keys/pause-all", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paused: next }) });
      const d = (await r.json().catch(() => ({}))) as { paused?: boolean; error?: string };
      if (!r.ok) throw new Error(d.error ?? "Something went wrong.");
      setPaused(d.paused === true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-pause-all-keys>
      {paused !== null && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {paused && <span className="text-ui-sm text-foreground">All staff keys are paused.</span>}
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void set(!paused)}>
            {paused ? "Resume all keys" : "Pause all keys"}
          </button>
        </div>
      )}
      {err && <p className="notice notice-danger text-caption">{err}</p>}
      {confirmDialog}
    </div>
  );
}

export function StaffAccess() {
  return (
    // A `<div>`: `Shell` already wraps every route in `<main>`.
    <div className="flex flex-1 flex-col">
      <div className="flex flex-col gap-3 border-b border-border px-4 py-5 lg:flex-row lg:items-end lg:justify-between lg:px-7">
        <div>
          <Link to="/reports" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary print:hidden">
            ← Reports
          </Link>
          <h1 className="font-serif text-ui-page font-semibold">Staff access</h1>
        </div>
        <Key />
      </div>

      <Section title="Who holds each role">
        <Holders />
      </Section>
      <Section title="API keys">
        <PauseAllKeys />
      </Section>
      <Section title="People">
        <Matrix table={MATRIX.people} caption="What each role can see and change about a person" />
      </Section>
      <Section title="Sections">
        <Matrix table={MATRIX.sections} caption="What each role can see and change of each section" />
      </Section>
      <Section title="Reports">
        <Matrix table={MATRIX.reports} caption="Which roles open each report" />
      </Section>
    </div>
  );
}
