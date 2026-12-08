import { useState } from "react";

import { inputCls, lbl } from "./field-styles";
import { PostcodeInput } from "./PostcodeInput";
import { useConfirm } from "./useConfirm";

// Self-contained venue widget for the event editor: pick a venue for this
// event, and add / edit / delete venues from the shared list (with a delete
// confirmation) without leaving the page. Venues are a shared resource — every
// event editor sees the same list. Removing one keeps past events' saved
// address (the FK goes null; the displayed location is denormalised).

/** `editable` is the service's answer for whoever is looking: false where a
 *  Conference organiser would be changing a venue another kind of event uses
 *  (services/venues.ts). Absent reads as editable. */
export type Venue = { id: string; name: string; address: string | null; city: string | null; postcode: string | null; mapsUrl: string | null; editable?: boolean };


const MANAGE = "__manage__";

type Draft = { name: string; address: string; city: string; postcode: string; mapsUrl: string };
const emptyDraft: Draft = { name: "", address: "", city: "", postcode: "", mapsUrl: "" };
const toDraft = (v: Venue): Draft => ({ name: v.name, address: v.address ?? "", city: v.city ?? "", postcode: v.postcode ?? "", mapsUrl: v.mapsUrl ?? "" });

// 🛑 Functional updates throughout, not `{ ...draft, … }`. `onResolved` runs
// when the postcode lookup replies, which is several renders after the arrow
// that handles it was authored — so spreading `draft` there would write back a
// form from before the reply, silently discarding anything typed while the
// lookup was in flight. tests/unit/stale-draft-writes.test.tsx holds that case.
function DraftFields({ draft, setDraft }: { draft: Draft; setDraft: React.Dispatch<React.SetStateAction<Draft>> }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <input className={inputCls} placeholder="Venue name" value={draft.name} onChange={(e) => setDraft((v) => ({ ...v, name: e.target.value }))} />
      <PostcodeInput
        className={inputCls}
        value={draft.postcode}
        onChange={(postcode) => setDraft((v) => ({ ...v, postcode }))}
        /* A venue's "City" is the same field by another name — offer it, don't overwrite. */
        onResolved={(d) => setDraft((v) => ({ ...v, postcode: d.postcode, city: v.city.trim() || d.town || "" }))}
      />
      <input className={`${inputCls} sm:col-span-2`} placeholder="Address" value={draft.address} onChange={(e) => setDraft((v) => ({ ...v, address: e.target.value }))} />
      <input className={inputCls} placeholder="City" value={draft.city} onChange={(e) => setDraft((v) => ({ ...v, city: e.target.value }))} />
      <input className={inputCls} type="url" placeholder="Google Maps link" value={draft.mapsUrl} onChange={(e) => setDraft((v) => ({ ...v, mapsUrl: e.target.value }))} />
    </div>
  );
}

export function VenueManager({
  venues,
  setVenues,
  value,
  onChange,
}: {
  venues: Venue[];
  setVenues: React.Dispatch<React.SetStateAction<Venue[]>>;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const [manage, setManage] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch("/api/venues", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) });
      const d: { venue?: Venue; error?: string } = await r.json();
      if (!r.ok || !d.venue) throw new Error(d.error ?? `HTTP ${r.status}`);
      const created = d.venue;
      setVenues((vs) => [...vs, created].sort((a, b) => a.name.localeCompare(b.name)));
      onChange(created.id);
      setAdding(false);
      setDraft(emptyDraft);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn’t add venue");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (id: string) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(`/api/venues/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) });
      const d: { venue?: Venue; error?: string } = await r.json();
      if (!r.ok || !d.venue) throw new Error(d.error ?? `HTTP ${r.status}`);
      const saved = d.venue;
      setVenues((vs) => vs.map((v) => (v.id === id ? saved : v)).sort((a, b) => a.name.localeCompare(b.name)));
      setEditingId(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn’t save venue");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (v: Venue) => {
    if (
      !(await confirm({
        title: `Delete the venue “${v.name}”`,
        facts: ["Events already using it keep their saved address.", "Nothing restores it."],
        confirmLabel: "Delete the venue",
        cancelLabel: "Keep it",
      }))
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(`/api/venues/${v.id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setVenues((vs) => vs.filter((x) => x.id !== v.id));
      if (value === v.id) onChange(null);
      if (editingId === v.id) setEditingId(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn’t delete venue");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <span className={lbl}>Venue</span>
      {/* "Manage venues" is the list's last entry: choosing it opens the manager
          and leaves the venue as it was. */}
      <select
        className={`${inputCls} mt-1.5 block w-full`}
        aria-label="Venue"
        value={manage ? MANAGE : (value ?? "")}
        onChange={(e) => {
          if (e.target.value === MANAGE) {
            setManage(true);
            setAdding(false);
            setEditingId(null);
            return;
          }
          setManage(false);
          onChange(e.target.value || null);
        }}
      >
        <option value="">— Choose a venue —</option>
        {venues.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
            {v.postcode ? ` (${v.postcode})` : ""}
          </option>
        ))}
        <option value={MANAGE}>Manage venues</option>
      </select>

      {manage && (
        <div className="mt-2 rounded border border-border bg-recessed p-3">
          {venues.length === 0 && !adding && <p className="px-1 py-1 text-ui-xs text-foreground-subtle">No venues yet.</p>}
          <ul className="flex flex-col">
            {venues.map((v) => (
              <li key={v.id} className="border-b border-border py-2.5 last:border-0">
                {editingId === v.id ? (
                  <div className="flex flex-col gap-2">
                    <DraftFields draft={draft} setDraft={setDraft} />
                    <div className="flex items-center gap-2">
                      <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !draft.name.trim()} onClick={() => saveEdit(v.id)}>
                        Save
                      </button>
                      <button type="button" className="text-ui-xs text-foreground-subtle underline-offset-2 hover:underline" onClick={() => setEditingId(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0">
                      <span className="text-ui-sm text-foreground">{v.name}</span>
                      <span className="block text-ui-xs text-foreground-subtle">
                        {[v.address, v.city, v.postcode].filter(Boolean).join(", ") || "—"}
                        {v.mapsUrl && (
                          <>
                            {" · "}
                            <a href={v.mapsUrl} target="_blank" rel="noopener" className="text-primary no-underline hover:underline">
                              map ↗
                            </a>
                          </>
                        )}
                      </span>
                    </span>
                    {v.editable !== false && (
                      <span className="flex shrink-0 items-center gap-3">
                        <button
                          type="button"
                          className="text-ui-xs text-primary underline-offset-2 hover:underline"
                          onClick={() => {
                            setEditingId(v.id);
                            setAdding(false);
                            setDraft(toDraft(v));
                          }}
                        >
                          Edit
                        </button>
                        <button type="button" className="text-ui-xs text-foreground-subtle underline-offset-2 hover:text-primary hover:underline disabled:opacity-50" disabled={busy} onClick={() => remove(v)}>
                          Delete
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>

          {adding ? (
            <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
              <DraftFields draft={draft} setDraft={setDraft} />
              <div className="flex items-center gap-2">
                <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !draft.name.trim()} onClick={create}>
                  Add venue
                </button>
                <button type="button" className="text-ui-xs text-foreground-subtle underline-offset-2 hover:underline" onClick={() => setAdding(false)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm mt-3"
              onClick={() => {
                setAdding(true);
                setEditingId(null);
                setDraft(emptyDraft);
              }}
            >
              + New venue
            </button>
          )}

          <button type="button" className="mt-3 block text-ui-xs text-primary underline-offset-2 hover:underline" onClick={() => setManage(false)}>
            Done managing venues
          </button>
          {err && <p className="mt-2 text-ui-xs text-primary">{err}</p>}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}
