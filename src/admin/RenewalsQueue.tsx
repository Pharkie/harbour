import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { BulkBar, BulkBtn } from "./BulkBar";
import type { ReviewQueueItem } from "./data";
import { ListLayout } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { usePeopleRail } from "./SectionRails";
import { StackedCard, StackedCards } from "./StackedCard";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { useConfirm } from "./useConfirm";
import { SortHeader as SortHead } from "./SortHeader";
import { shortDate } from "../lib/format";

// The Registration Officer's review queue — a standard admin list (search +
// keyboard nav + click-to-sort headers + multi-select), matching People/Events.
// There are NO per-row decisions here: you open a renewal to review its detail +
// evidence and Approve it there. The one list-level action is bulk Approve (for
// routine batches you've already worked through). Acting removes it from the queue.

const fmtDate = (iso: string | null) => (iso ? shortDate(new Date(iso)) : "—");
const COLS = "grid grid-cols-[28px_1.7fr_1.3fr_0.9fr_0.8fr_0.9fr_0.9fr] items-center gap-x-4";

type SortKey = "member" | "cycle" | "submitted" | "cpd" | "supervision" | "disclosures";
type Sort = { key: SortKey; dir: "asc" | "desc" };

const value = (it: ReviewQueueItem, key: SortKey): number | string => {
  switch (key) {
    case "member": return it.memberName.toLowerCase();
    case "cycle": return it.year;
    case "submitted": return it.submittedAt ?? "";
    case "cpd": return it.cpd.combined;
    case "supervision": return it.supervision.confirmed;
    case "disclosures": return it.disclosures.length;
  }
};

/** `opensPeople`: whether the role opens the People list, which the crumb
 *  leads back to. The Registration officer reaches this queue without it. */
export function RenewalsQueue({ initial, opensPeople = true }: { initial?: ReviewQueueItem[]; opensPeople?: boolean }) {
  const navigate = useNavigate();
  const [items, setItems] = useState<ReviewQueueItem[] | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>({ key: "submitted", dir: "asc" });
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const rail = usePeopleRail();

  useEffect(() => {
    if (initial) return;
    fetch("/api/accreditation/queue")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { items: ReviewQueueItem[] }) => setItems(d.items))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load."));
  }, [initial]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const filtered = (items ?? []).filter((it) => needle === "" || it.memberName.toLowerCase().includes(needle));
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const va = value(a, sort.key), vb = value(b, sort.key);
      return (va < vb ? -1 : va > vb ? 1 : a.memberName.localeCompare(b.memberName)) * dir;
    });
  }, [items, q, sort]);

  const kbd = useRowKeyboard(rows, { onEnter: (it) => navigate(`/people/${it.memberId}/renewals/${it.year}`), query: q, setQuery: setQ, resetKey: `${q}|${sort.key}|${sort.dir}` });

  const toggle = (id: string) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOnPage = rows.length > 0 && rows.every((r) => sel.has(r.id));
  const toggleAll = () => setSel(allOnPage ? new Set() : new Set(rows.map((r) => r.id)));

  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  const SortH = ({ col, label, align = "left" }: { col: SortKey; label: string; align?: "left" | "right" }) => (
    <SortHead label={label} dir={sort.key === col ? sort.dir : null} onSort={() => sortBy(col)} align={align} />
  );

  const bulkApprove = async () => {
    const ids = [...sel];
    if (ids.length === 0) return;
    const many = `${ids.length} renewal${ids.length === 1 ? "" : "s"}`;
    if (
      !(await confirm({
        title: `Approve ${many}`,
        // No "Approve only ones you've reviewed": it is advice about how to do
        // the job, which docs/copy-style.md bans under any control. The count and
        // the email are the facts.
        facts: [`${ids.length === 1 ? "The member is" : `All ${ids.length} members are`} emailed the approval.`],
        tone: "primary",
        confirmLabel: `Approve ${many}`,
        cancelLabel: "Not yet",
      }))
    )
      return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch("/api/accreditation/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
      const d = (await r.json()) as { approved?: number; error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      const done = new Set(ids);
      setItems((xs) => (xs ?? []).filter((x) => !done.has(x.id)));
      setSel(new Set());
      setMsg(`Approved ${d.approved ?? 0} renewal${d.approved === 1 ? "" : "s"}.`);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Couldn’t approve.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ListLayout tools={rail} toolsFromLg>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
          <span className="mono">
            {/* 44px (§61) — the only way back to People from the queue. */}
            {opensPeople ? (
              <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline" onClick={() => navigate("/")}>People</button>
            ) : (
              <span className="inline-flex min-h-11 items-center">People</span>
            )}
            {" / "}<span className="text-foreground">UKCP renewals</span>
          </span>
        </div>
        <div className="border-b border-border px-7 py-5">
          <div className="kicker">UKCP renewals</div>
          <h1 className="mt-1 text-ui-page font-semibold">{items == null ? "Review queue" : `${items.length} awaiting review`}</h1>
          {/* 🛑 NO STANDFIRST (docs/copy-style.md). "Open a renewal to review
              its evidence and approve it; tick several to bulk-approve routine
              ones" would describe the interface to somebody already looking at
              it, and a tickable row explains itself. */}
        </div>

        {msg && <div className="mx-7 mt-3 rounded border border-border bg-accent px-[18px] py-2.5 text-ui-sm text-foreground">{msg} <button type="button" onClick={() => setMsg(null)} className="ml-1 text-primary underline-offset-2 hover:underline">dismiss</button></div>}
        {error && <div className="mx-7 mt-3 rounded border border-border bg-accent px-[18px] py-2.5 text-ui-sm text-foreground">Couldn’t load the queue: {error}</div>}

        <ListSearchBar value={q} onChange={setQ} onKeyDown={kbd.onSearchKey} label="Filter members" placeholder="⌕  Filter by member…" hasFilters={q !== ""} onClearFilters={() => setQ("")} />

        <BulkBar count={sel.size} onClear={() => setSel(new Set())} summary={`${[...sel].length} renewal${sel.size === 1 ? "" : "s"}`}>
          <BulkBtn onClick={bulkApprove} disabled={busy}>{busy ? "Approving…" : `Approve ${sel.size}`}</BulkBtn>
        </BulkBar>

        {/* ── The phone list (§91) ──────────────────────────────────────────
            Sorted oldest-submitted first, so the submission date leads. The three
            figures are the three things a reviewer decides on: hours, supervision
            confirmations, and whether there is a disclosure to read.

            🛑 THE CARD CARRIES A SELECTION CHECKBOX, in `StackedCard`'s opt-in
            control slot, so bulk Approve reaches the phone. Opening a renewal is
            the reviewed path for anything that needs reading; the bar is for the
            routine ones. */}
        <StackedCards>
          {rows.map((it, i) => (
            <StackedCard
              key={it.id}
              to={`/people/${it.memberId}/renewals/${it.year}`}
              active={kbd.isActive(i)}
              elRef={kbd.rowRef(i)}
              select={{ checked: sel.has(it.id), onChange: () => toggle(it.id), label: `Select ${it.memberName}` }}
              kicker={`Submitted ${fmtDate(it.submittedAt)}`}
              title={it.memberName}
              qualifiers={[it.period]}
              figures={[
                { value: `${it.cpd.combined}h`, label: "CPD" },
                { value: `${it.supervision.confirmed}/${it.supervision.total}`, label: "Supervision" },
                { value: it.disclosures.length || "None", label: "Disclosures" },
              ]}
              status={
                it.kind === "five_year" || it.disclosures.length > 0 ? (
                  <span className="flex flex-wrap justify-end gap-1.5">
                    {it.kind === "five_year" && <span className="tag tag-primary">Five-year</span>}
                    {it.disclosures.length > 0 && <span className="tag tag-warn">To review</span>}
                  </span>
                ) : undefined
              }
            />
          ))}
        </StackedCards>

        {/* `print:block` — paper gets the table, whatever the sheet width makes
            `lg:` resolve to. See StackedCards. */}
        <div className="hidden overflow-x-auto lg:block print:block">
          <div className="min-w-[820px] print:min-w-0">
            <div className={`${COLS} mx-7 border-b border-border py-0 pointer-fine:py-2.5`}>
              <label className="flex min-h-11 items-center pointer-fine:min-h-0"><input type="checkbox" aria-label="Select all" checked={allOnPage} onChange={toggleAll} /></label>
              <SortH col="member" label="Member" />
              <SortH col="cycle" label="Cycle" />
              <SortH col="submitted" label="Submitted" />
              <SortH col="cpd" label="CPD" />
              <SortH col="supervision" label="Supervision" />
              <SortH col="disclosures" label="Disclosures" />
            </div>
            {rows.map((it, i) => (
              // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the name link inside is the keyboard's and the screen reader's way in; the row click is a mouse convenience
              <div
                key={it.id}
                data-row
                ref={kbd.rowRef(i)}
                // A click anywhere opens it; the keyboard and a screen reader
                // open it by the name link (no role="button" row round a checkbox).
                onClick={(e) => { if (!(e.target as HTMLElement).closest("label")) navigate(`/people/${it.memberId}/renewals/${it.year}`); }}
                aria-current={kbd.isActive(i) || undefined}
                className={`group ${COLS} cursor-pointer mx-7 border-b border-border py-3 text-ui-sm transition-colors has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-inset has-[a:focus-visible]:ring-primary ${kbd.isActive(i) ? ROW_HIGHLIGHT : sel.has(it.id) ? "bg-accent" : "hover:bg-hover"}`}
              >
                <label className="flex min-h-11 items-center pointer-fine:min-h-0"><input type="checkbox" aria-label={`Select ${it.memberName}`} checked={sel.has(it.id)} onChange={() => toggle(it.id)} /></label>
                <span className="min-w-0">
                  <Link to={`/people/${it.memberId}/renewals/${it.year}`} onClick={(e) => e.stopPropagation()} onFocus={() => kbd.setHi(i)} className="block truncate text-ui font-semibold text-foreground no-underline focus:outline-none group-hover:text-primary">{it.memberName}</Link>
                  {it.disclosures.length > 0 && <span className="mono block text-ui-xs text-primary">⚠ disclosure to review</span>}
                </span>
                <span className="min-w-0 text-ui-xs text-foreground-muted">
                  {it.period}
                  {/* A five-year re-accreditation replaces the year's renewal, so
                      it sits in the same queue, tagged. */}
                  {it.kind === "five_year" && <span className="tag tag-primary ml-2">Five-year</span>}
                </span>
                <span className="mono text-ui-xs">{fmtDate(it.submittedAt)}</span>
                <span className={`mono text-ui-xs ${it.cpd.meets ? "text-good" : "text-primary"}`}>{it.cpd.combined}h</span>
                <span className="mono text-ui-xs">{it.supervision.confirmed}/{it.supervision.total}</span>
                <span className={`text-ui-xs ${it.disclosures.length > 0 ? "text-primary" : "text-foreground-subtle"}`}>{it.disclosures.length > 0 ? `${it.disclosures.length} to review` : "none"}</span>
              </div>
            ))}
          </div>
        </div>

        {/* The empty state belongs to NEITHER layout, so it is stated once. */}
        {items != null && rows.length === 0 && (
          <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">{items.length === 0 ? "No renewals are awaiting review. 🎉" : "No renewals match your search."}</div>
        )}
        {confirmDialog}
      </div>
    </ListLayout>
  );
}
