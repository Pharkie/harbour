import { useEffect, useRef, useState } from "react";

import { RECORDING_VISIBILITIES, RECORDING_VISIBILITY_LABELS, recordingHost, type RecordingVisibility } from "../lib/recordings";
import type { RecordingOffer } from "../lib/recording-sale";
import { LoadError, loadJson, loadMessage } from "./useLoad";

// Recordings of an event: a link, a label, who may watch it, and any passcode.
// Each row saves against the event's id as it is added or changed, as the
// reminders on the Emails tab do: there is no Save to wait for.
//
// The recording is stored as a URL and nothing else, so a Zoom cloud share, a
// Vimeo link and a YouTube video are all the same thing to Harbour. The host is
// shown beside the link because a member is about to leave the site.
type Recording = {
  id: string;
  label: string;
  url: string;
  visibility: RecordingVisibility;
  accessNote: string;
  position: number;
};

// 🛑 THE ONE ADMIN FIELD THAT IS DELIBERATELY NOT `.field` (§62). Every other
// admin field is the shared 44px control; these are not, because a recording is
// edited IN ITS LIST ROW — label, visibility and link on one line, several rows
// stacked — rather than on a form. At 44px each row grows by half again and the
// list stops being a list. It is named for what it is, not `inputCls`, so it reads
// as the different control it is. Converting it is a design decision, not a
// tidy-up — if it is taken, take it for the whole row. Its EDGE is still
// `--border-control`: the 3:1 an unfilled control's outline needs is not a
// density.
const compactCls = "rounded border border-[var(--border-control)] bg-background px-2 py-1.5 text-ui-xs";

type SaleState = { offer: RecordingOffer | null; canSell: boolean; sold: number };

const toPounds = (pennies: number) => (pennies / 100).toFixed(2);
/** A typed price in pennies, or null for empty or not a number: never zero by default. */
const toPennies = (v: string): number | null => {
  const t = v.trim();
  if (t === "" || !/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
};

const lockOutWarning = (n: number) => `${n === 1 ? "1 person has" : `${n} people have`} bought this recording. Changing who can watch it, or removing it, can lock them out. Continue?`;

/** The recording as something to sell: the one click, then its two prices,
 *  saved together by one Save (or on leaving the form), never one field at a time. */
function SellRecording({ eventId, recordingsKey }: { eventId: string; recordingsKey: string }) {
  const [sale, setSale] = useState<SaleState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [price, setPrice] = useState("");
  const [memberPrice, setMemberPrice] = useState("");
  const take = (d: SaleState) => {
    setSale(d);
    if (d.offer) {
      setPrice(toPounds(d.offer.pricePennies));
      setMemberPrice(toPounds(d.offer.memberPricePennies));
    }
  };
  const send = async (method: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/events/${eventId}/recording-sale`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      const d = (await r.json().catch(() => ({}))) as SaleState & { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      take(d);
    } catch (err) {
      // The typed values stay where they are: only the message appears.
      setError(err instanceof Error ? err.message : "Couldn’t save that.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    loadJson<SaleState>("the recording sale", `/api/events/${eventId}/recording-sale`)
      .then(take)
      .catch(() => setSale(null));
    // Reloaded when a recording is added, changed or removed: the one for
    // people who booked is what makes it sellable.
  }, [eventId, recordingsKey]);
  if (!sale || (!sale.offer && !sale.canSell)) return null;
  const offer = sale.offer;
  const dirty = offer != null && (toPennies(price) !== offer.pricePennies || toPennies(memberPrice) !== offer.memberPricePennies);
  const save = () => {
    const p = toPennies(price);
    const m = toPennies(memberPrice);
    if (p === null || m === null) return setError("Enter both prices as pounds, such as 10 or 4.50.");
    if (m > p) return setError("The member price can’t be more than the price.");
    void send("PUT", { pricePennies: p, memberPricePennies: m });
  };
  return (
    <div className="rounded border border-border bg-surface px-3 py-2.5" data-testid="recording-sale">
      {offer ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            save();
          }}
          onBlur={(ev) => {
            // Saved on leaving the form, not on moving between its fields.
            if (dirty && !busy && !ev.currentTarget.contains(ev.relatedTarget as Node | null)) save();
          }}
        >
          <span className="text-ui-xs font-medium">Recording ticket</span>
          <label className="text-ui-xs text-foreground-muted">
            Price £
            <input name="price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} className={`${compactCls} ml-1 w-20`} />
          </label>
          <label className="text-ui-xs text-foreground-muted">
            Member price £
            <input name="memberPrice" inputMode="decimal" value={memberPrice} onChange={(e) => setMemberPrice(e.target.value)} className={`${compactCls} ml-1 w-20`} />
          </label>
          <button type="submit" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !dirty}>
            Save
          </button>
          <span className="text-ui-xs text-foreground-subtle">{sale.sold === 0 ? "None sold" : `${sale.sold} sold`}</span>
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={busy} onClick={() => void send("DELETE")}>
            Stop selling
          </button>
        </form>
      ) : (
        <button type="button" className="btn btn-secondary px-3 py-1.5 text-ui-xs" disabled={busy} onClick={() => void send("POST")}>
          Sell this recording
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-ui-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** `adding` opens it with the new recording's form already open: the record's
 *  "Add a recording…" draws this section to add one, not to offer the button
 *  again. */
export function EventRecordings({ eventId, adding: addingAtFirst = false }: { eventId: string; adding?: boolean }) {
  const [recordings, setRecordings] = useState<Recording[] | null>(null);
  // Paid recording tickets: changing who may watch, or removing the recording, can lock them out.
  const [sold, setSold] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(addingAtFirst);
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [visibility, setVisibility] = useState<RecordingVisibility>("members");
  const [accessNote, setAccessNote] = useState("");
  // Bumped when a patch fails. The per-row fields are uncontrolled
  // (defaultValue), so reloading state alone leaves the rejected text in the
  // DOM — the key change is what actually puts the stored value back.
  const [fieldEpoch, setFieldEpoch] = useState(0);
  const labelRef = useRef<HTMLInputElement>(null);

  // 🛑 "None yet." IS AN ANSWER: an empty list renders as "None yet.", so a
  // failed load shown as empty tells the office this event has no recording,
  // which is exactly the thing they came to check. The list stays unknown and
  // the failure says so.
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = () =>
    loadJson<{ recordings?: Recording[]; sold?: number }>("the recordings", `/api/events/${eventId}/recordings`)
      .then((d) => {
        setRecordings(d.recordings ?? []);
        setSold(d.sold ?? 0);
        setLoadError(null);
      })
      .catch((e: unknown) => setLoadError(loadMessage(e)));

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId]);

  // Focus the first field when the form opens, so adding a recording is one
  // keystroke away from the button that opened it.
  useEffect(() => {
    if (adding) labelRef.current?.focus();
  }, [adding]);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/events/${eventId}/recordings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label, url, visibility, accessNote }),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      setLabel("");
      setUrl("");
      setAccessNote("");
      setVisibility("members");
      setAdding(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t add that recording.");
    } finally {
      setBusy(false);
    }
  };

  // Saved on blur / on change rather than behind a per-row Save button: there is
  // one field being edited and a button beside it would be the second thing to
  // click for no gain.
  const patch = async (id: string, body: Partial<Recording>) => {
    setError(null);
    const current = recordings?.find((r) => r.id === id);
    if (sold > 0 && body.visibility && current?.visibility === "booked" && body.visibility !== "booked" && !window.confirm(lockOutWarning(sold))) {
      await load();
      return;
    }
    try {
      const r = await fetch(`/api/events/${eventId}/recordings/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t save that change.");
      await load();
      setFieldEpoch((n) => n + 1); // remount the fields so they show what is actually stored
    }
  };

  const remove = async (id: string) => {
    const current = recordings?.find((r) => r.id === id);
    if (sold > 0 && current?.visibility === "booked" && !window.confirm(lockOutWarning(sold))) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/events/${eventId}/recordings/${id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t remove that recording.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sm:col-span-2">
      <span className="kicker">Recordings</span>
      <div className="mt-2 space-y-3">
        {/* A reload that fails after a write leaves the rows above stale, so the
            message renders beside them as well as in place of them. */}
        <LoadError message={loadError} />
        {recordings === null ? (
          loadError ? null : (
            <p className="text-ui-xs text-foreground-subtle">Loading…</p>
          )
        ) : recordings.length === 0 ? (
          <p className="rounded border border-dashed border-border bg-surface px-3 py-4 text-ui-xs text-foreground-subtle">None yet.</p>
        ) : (
          <ul className="space-y-2">
            {recordings.map((rec) => (
              <li key={rec.id} className="rounded border border-border bg-surface px-3 py-2.5">
                <div className="flex flex-wrap items-start gap-2">
                  <input
                    key={fieldEpoch}
                    className={`${compactCls} min-w-[140px] flex-1`}
                    defaultValue={rec.label}
                    aria-label={`Label for ${rec.label}`}
                    onBlur={(ev) => ev.target.value !== rec.label && void patch(rec.id, { label: ev.target.value })}
                  />
                  <select
                    className={compactCls}
                    value={rec.visibility}
                    aria-label={`Who can watch ${rec.label}`}
                    onChange={(ev) => void patch(rec.id, { visibility: ev.target.value as RecordingVisibility })}
                  >
                    {RECORDING_VISIBILITIES.map((v) => (
                      <option key={v} value={v}>
                        {RECORDING_VISIBILITY_LABELS[v]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="px-1 text-foreground-subtle hover:text-danger disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void remove(rec.id)}
                    aria-label={`Remove ${rec.label}`}
                  >
                    ×
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    key={fieldEpoch}
                    className={`${compactCls} min-w-[220px] flex-1`}
                    defaultValue={rec.url}
                    aria-label={`Link for ${rec.label}`}
                    onBlur={(ev) => ev.target.value !== rec.url && void patch(rec.id, { url: ev.target.value })}
                  />
                  <a href={rec.url} target="_blank" rel="noreferrer" className="mono text-ui-xs text-primary no-underline hover:underline">
                    {recordingHost(rec.url) ?? "open"} ↗
                  </a>
                </div>
                <input
                  key={fieldEpoch}
                  className={`${compactCls} mt-2 w-full`}
                  defaultValue={rec.accessNote}
                  placeholder="Passcode, or how to get one"
                  aria-label={`Passcode or access note for ${rec.label}`}
                  onBlur={(ev) => ev.target.value !== rec.accessNote && void patch(rec.id, { accessNote: ev.target.value })}
                />
              </li>
            ))}
          </ul>
        )}

        {recordings && recordings.length > 0 && <SellRecording eventId={eventId} recordingsKey={recordings.map((r) => `${r.id}${r.visibility}`).join()} />}

        {adding ? (
          <div className="rounded border border-border bg-surface px-3 py-2.5">
            <div className="flex flex-wrap items-start gap-2">
              <input ref={labelRef} className={`${compactCls} min-w-[140px] flex-1`} value={label} placeholder="Keynote" aria-label="New recording label" onChange={(ev) => setLabel(ev.target.value)} />
              <select className={compactCls} value={visibility} aria-label="Who can watch the new recording" onChange={(ev) => setVisibility(ev.target.value as RecordingVisibility)}>
                {RECORDING_VISIBILITIES.map((v) => (
                  <option key={v} value={v}>
                    {RECORDING_VISIBILITY_LABELS[v]}
                  </option>
                ))}
              </select>
            </div>
            <input className={`${compactCls} mt-2 w-full`} value={url} placeholder="https://" aria-label="New recording link" onChange={(ev) => setUrl(ev.target.value)} />
            <input
              className={`${compactCls} mt-2 w-full`}
              value={accessNote}
              placeholder="Passcode, or how to get one"
              aria-label="New recording passcode or access note"
              onChange={(ev) => setAccessNote(ev.target.value)}
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !url.trim()} onClick={() => void add()}>
                {busy ? "Adding…" : "Add recording"}
              </button>
              <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setAdding(true)}>
            Add a recording
          </button>
        )}
        {error && <p className="text-ui-xs text-danger">{error}</p>}
      </div>
    </div>
  );
}
