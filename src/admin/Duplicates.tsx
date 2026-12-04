import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { can } from "../lib/capabilities";
import { londonDayKey, monthYearKey, shortDayKey } from "../lib/format";
import type { DuplicateGroup as DupGroup, Me } from "./data";
import { ListLayout } from "./ListLayout";
import { usePeopleRail } from "./SectionRails";
import { useConfirm } from "./useConfirm";

// Possible-duplicate members (linked by shared name/email) + a side-by-side merge.
// Pick the record to keep; the others' history re-points to it and they're soft-
// deleted. Finding them needs the whole list and Record history; merging is
// Record history and data requests, at Edit (row 13, "merging duplicates").
// See src/services/member-merge.ts.

export function Duplicates({ me }: { me: Me }) {
  const canWrite = can(me.roles, "person.records", "edit");
  const [groups, setGroups] = useState<DupGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The record to keep, per group: the office's pick if it is still in the
  // group, else the server's suggestion (none when it is a tie).
  const [picked, setPicked] = useState<Record<number, string>>({});
  const keepOf = (gi: number, g: DupGroup) => (g.members.some((m) => m.id === picked[gi]) ? picked[gi]! : g.suggestedKeepId);
  const [busy, setBusy] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  // The menu's count follows this screen's own list, so it drops as groups merge.
  const rail = usePeopleRail(groups ? groups.length : null);

  const load = () =>
    fetch("/api/members/duplicates")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { groups: DupGroup[] }) => setGroups(d.groups))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load duplicates"));
  useEffect(() => {
    void load();
  }, []);

  const fmt = (iso: string) => monthYearKey(londonDayKey(new Date(iso)));
  const fmtDay = (iso: string) => shortDayKey(londonDayKey(new Date(iso)));

  const merge = async (gi: number, group: DupGroup) => {
    const keepId = keepOf(gi, group);
    if (!keepId) return;
    const keep = group.members.find((m) => m.id === keepId)!;
    const others = group.members.filter((m) => m.id !== keepId);
    const kept = keep.name;
    const many = `${others.length} record${others.length > 1 ? "s" : ""}`;
    // 🛑 TYPE-TO-CONFIRM, and it is the SURVIVOR's name that gets typed — the
    // one thing this dialog decides. Everything on this screen looks alike by
    // definition (that is why the rows are grouped as duplicates at all), so
    // the risk is keeping the wrong one of two near-identical records, and
    // nothing here is a click away from putting back.
    if (
      !(await confirm({
        title: `Merge ${many} into ${kept}`,
        facts: [
          `Their history moves to ${kept}.`,
          // 🛑 NAMED BY EMAIL, NOT BY NAME. Half these groups are linked BY the
          // name, so "soft-deleted: Wren Screenshot" is the same words as the
          // heading and the survivor and says nothing about which row goes. The
          // address is what tells two identical-looking records apart, and it is
          // the line printed on each card behind this dialog.
          `${others.length === 1 ? "The other record is" : `The other ${others.length} records are`} soft-deleted: ${others.map((m) => m.email).join(", ")}.`,
        ],
        typeToConfirm: kept,
        confirmLabel: "Merge the records",
        cancelLabel: "Keep them separate",
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      for (const o of others) {
        const r = await fetch("/api/members/merge", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ survivorId: keepId, mergedId: o.id }) });
        const d = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      }
      setPicked((s) => {
        const n = { ...s };
        delete n[gi];
        return n;
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Merge failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    // A `<div>`: `Shell` already wraps every route in `<main id="admin-main">`,
    // so a `<main>` here is a second landmark inside the first (SectionNav.tsx).
    <ListLayout tools={rail} toolsFromLg>
      <div className="flex flex-1 flex-col">
        <div className="border-b border-border px-7 py-5">
          <Link to="/" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0 print:hidden">← People</Link>
          <h1 className="mt-1 font-serif text-ui-page font-semibold">Possible duplicates{groups ? ` · ${groups.length}` : ""}</h1>
          {/* The list's own criterion, which is the one thing a reader cannot see
              from the rows. The controls say how to merge. */}
          <p className="mt-0.5 max-w-2xl text-ui-sm text-foreground-subtle">Members linked by a shared name or email.</p>
        </div>

        {error && (
          <div className="mx-7 mt-4 flex items-center justify-between gap-3 rounded border border-border bg-accent px-3.5 py-2.5 text-ui-sm text-foreground">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="text-primary underline-offset-2 hover:underline">dismiss</button>
          </div>
        )}

        <div className="flex flex-col gap-5 px-7 py-6">
          {groups === null ? (
            <div className="text-ui-sm text-foreground-subtle">Loading…</div>
          ) : groups.length === 0 ? (
            <div className="rounded border border-border px-4 py-6 text-center text-ui text-foreground-subtle">No possible duplicates found.</div>
          ) : (
            groups.map((g, gi) => (
              <div key={g.members.map((m) => m.id).join("-")} className="overflow-hidden rounded border border-border">
                <div className="flex items-center justify-between border-b border-border bg-recessed px-4 py-2">
                  <span className="text-ui font-medium">{g.members[0]!.name}</span>
                  <span className="kicker">linked by {g.reason === "both" ? "name + email" : g.reason}</span>
                </div>
                {canWrite && <p className="px-4 pt-3 text-ui font-medium">Choose the main record</p>}
                {canWrite && <p className="px-4 text-ui-xs text-foreground-subtle">Its name, email and sign-in stay. Where it has no phone, work email or home address, the other record’s is used.</p>}
                <div className="grid gap-3 p-3 sm:grid-cols-2 lg:grid-cols-3">
                  {g.members.map((m) => (
                    <label key={m.id} className={`flex cursor-pointer flex-col gap-1.5 rounded border p-3 transition-colors ${keepOf(gi, g) === m.id ? "border-primary bg-accent" : "border-border hover:bg-hover"}`}>
                      <div className="flex items-center gap-2">
                        <input type="radio" name={`surv-${gi}`} checked={keepOf(gi, g) === m.id} onChange={() => setPicked((s) => ({ ...s, [gi]: m.id }))} disabled={!canWrite} />
                        <span className="text-ui text-foreground">{m.name}</span>
                        {keepOf(gi, g) === m.id && <span className="mono text-ui-xs uppercase tracking-[0.1em] text-primary">Main record</span>}
                        {m.archived && <span className="ml-auto rounded-full border border-border bg-background px-2 py-0.5 text-ui-xs text-foreground">Archived</span>}
                        {m.id === g.suggestedKeepId && <span className="ml-auto rounded-full border border-border bg-background px-2 py-0.5 text-ui-xs text-foreground">Most recent</span>}
                      </div>
                      <span className="mono break-all text-ui-xs text-foreground-subtle">{m.email}</span>
                      <span className="text-ui-xs text-foreground">{m.membership}</span>
                      <span className="text-ui-xs text-foreground-muted">{[m.accreditation, m.town].filter(Boolean).join(" · ") || "—"}</span>
                      {m.joined && <span className="mono text-ui-xs text-foreground-subtle">First joined {fmt(m.joined)}</span>}
                      <span className="mono text-ui-xs text-foreground-subtle">Last updated {fmtDay(m.updatedAt)}</span>
                      <Link to={`/people/${m.id}`} className="mono inline-flex min-h-11 items-center text-ui-xs text-primary no-underline hover:underline pointer-fine:min-h-0">View record →</Link>
                    </label>
                  ))}
                </div>
                {canWrite && (
                  <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2.5">
                    <button type="button" onClick={() => void merge(gi, g)} disabled={busy || !keepOf(gi, g)} className="btn btn-primary px-3 py-1.5 text-ui-xs">
                      Merge into the main record
                    </button>
                    <span className="text-ui-xs text-foreground-subtle">Both records’ history, bookings and payments end up on the main record.</span>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
        {confirmDialog}
      </div>
    </ListLayout>
  );
}
