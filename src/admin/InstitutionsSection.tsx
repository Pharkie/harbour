import { useEffect, useState } from "react";
import { api } from "./apiFetch";
import { ReorderableList } from "./ReorderableList";
import { useConfirm } from "./useConfirm";
import { inputCls, inputRowCls } from "./field-styles";

// Manage the institution list (People → Institutions) — the controlled
// vocabulary behind member "trained at" / "current affiliation". Self-contained:
// mutates /api/institutions directly (immediate saves). People at Edit (people
// write), which the route and the API both enforce.

type Inst = { id: string; name: string; position: number; active: boolean; approved: boolean; inUse: number };

export function InstitutionsSection() {
  const [list, setList] = useState<Inst[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const { confirm, confirmDialog } = useConfirm();
  const [busy, setBusy] = useState(false);

  const load = () =>
    api<{ institutions: Inst[] }>("GET", "/api/institutions?all=1")
      .then((d) => setList(d.institutions))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load institutions"));
  useEffect(() => {
    void load();
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  };

  const add = () => {
    const name = newName.trim();
    if (!name) return;
    void run(() => api("POST", "/api/institutions", { name })).then(() => setNewName(""));
  };
  const rename = (i: Inst, name: string) => {
    if (name.trim() && name.trim() !== i.name) void run(() => api("PATCH", `/api/institutions/${i.id}`, { name: name.trim() }));
  };
  const toggle = (i: Inst) => void run(() => api("PATCH", `/api/institutions/${i.id}`, { active: !i.active }));
  const approve = (i: Inst) => void run(() => api("PATCH", `/api/institutions/${i.id}`, { approved: true }));
  // The whole list, once — not a pair of position PATCHes. Two of those leave
  // two rows sharing a number if the second fails, and a row dragged three
  // places down is not a pair exchanged at all.
  const reorder = (next: Inst[]) => run(() => api("PUT", "/api/institutions", { ids: next.map((i) => i.id) }));
  const remove = async (i: Inst) => {
    if (
      // No facts: the row's own Delete is disabled while `inUse > 0`, so nothing
      // with a member behind it reaches this dialog.
      !(await confirm({
        title: `Delete “${i.name}”`,
        confirmLabel: "Delete the institution",
        cancelLabel: "Keep it",
      }))
    )
      return;
    void run(() => api("DELETE", `/api/institutions/${i.id}`));
  };
  const usage = (i: Inst) => `${i.inUse} ${i.inUse === 1 ? "member" : "members"}`;

  const items = list ?? [];

  return (
    <div>
      {/* No standfirst. A member's typed "Other" suggestion arrives here
          tagged Pending, and the Approve control on the row is the thing to
          press. */}

      {error && (
        <div className="mb-3 rounded border border-border bg-accent px-3 py-2 text-ui-xs text-foreground">
          {error} <button type="button" onClick={() => setError(null)} className="ml-1 text-primary underline-offset-2 hover:underline">dismiss</button>
        </div>
      )}

      <div className="overflow-hidden rounded border border-border">
        <ReorderableList
          items={items}
          keyOf={(i) => i.id}
          nameOf={(i) => i.name}
          onReorder={reorder}
          // 🛑 NO `disabled={busy}` HERE. Greying the grip and the arrows for the
          // length of the save would drop keyboard focus to `<body>` after every
          // move and throw away the second of two quick presses.
          // `ReorderableList` queues its own saves and holds the order it is
          // showing until they land.
          rowAs="div"
          rowClassName="grid grid-cols-[26px_1fr_auto] items-center gap-3 border-b border-border px-3 py-2 last:border-0"
        >
          {(i, ctl) => (
          <>
            <span className="flex items-center">{ctl.grip}</span>
            <div className="flex min-w-0 items-center gap-2">
              <input
                defaultValue={i.name}
                key={`${i.id}:${i.name}`}
                aria-label={`Name of ${i.name}`}
                onBlur={(e) => rename(i, e.target.value)}
                disabled={busy}
                className={`${inputRowCls} min-w-0 flex-1 text-ui-sm ${i.active ? "" : "text-foreground-subtle line-through"}`}
              />
              {!i.active && (
                <span className="kicker shrink-0 rounded bg-recessed px-1.5 py-0.5">
                  Hidden
                </span>
              )}
              {!i.approved && (
                <span className="mono shrink-0 rounded bg-accent px-1.5 py-0.5 text-ui-xs uppercase tracking-[0.1em] text-primary">
                  Pending
                </span>
              )}
            </div>
            <div className="flex items-center justify-end gap-1">
              {!i.approved && (
                <button type="button" onClick={() => approve(i)} disabled={busy} className="btn btn-primary px-2 py-1 text-ui-xs">
                  Approve
                </button>
              )}
              {i.inUse > 0 && (
                <span className="mono mr-1 whitespace-nowrap text-ui-xs text-foreground-subtle" title={`Linked to ${usage(i)}`}>{usage(i)}</span>
              )}
              {ctl.arrows}
              <button
                type="button"
                onClick={() => toggle(i)}
                disabled={busy}
                className="btn btn-ghost px-2 py-1 text-ui-xs"
              >
                {i.active ? "Deactivate" : "Activate"}
              </button>
              <button
                type="button"
                onClick={() => remove(i)}
                disabled={busy || i.inUse > 0}
                className="btn btn-ghost px-2 py-1 text-ui-xs text-primary"
                aria-label={`Delete ${i.name}`}
              >
                ×
              </button>
            </div>
          </>
          )}
        </ReorderableList>
        {list === null && <div className="px-3 py-3 text-ui-xs text-foreground-subtle">Loading…</div>}
        {list !== null && items.length === 0 && <div className="px-3 py-3 text-ui-xs text-foreground-subtle">No institutions yet.</div>}
      </div>

      <div className="mt-3 flex gap-2">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="New institution name…"
          disabled={busy}
          className={`${inputCls} flex-1`}
        />
        <button type="button" onClick={add} disabled={busy || !newName.trim()} className="btn btn-primary px-3 py-2 text-ui-sm">Add institution</button>
      </div>
      {confirmDialog}
    </div>
  );
}
