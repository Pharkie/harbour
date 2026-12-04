import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { inputCls, lbl } from "./field-styles";
import { ARRIVAL_ROUTES, type ErasureArchiveOutlook } from "../lib/erasure";

// Logging an erasure request. Design Rev B §30, fields settled by §41.
//
// This is the compliance backbone: the interface deliberately cannot discharge
// every request — erasing is one record at a time, and requests routinely cover
// more — so it records the request and its clock instead of pretending.
//
// The two field decisions worth not undoing:
//   · RECEIVED DATE, not the logging date. Requests get logged days after they
//     arrive and the month runs from arrival, so computing the deadline from
//     "now" would quietly grant the Society time it does not have.
//   · NO OWNER PICKER. There is no DPO to assign to, and a picker invites
//     assigning the duty to somebody who never agreed to hold it. The form
//     records who logged it, which is a name against the logging without
//     pretending to assign responsibility.

/** Today in the browser's own timezone, as yyyy-mm-dd for a date input.
 *  `toISOString()` would be UTC and shows yesterday for anyone west of London
 *  after midnight UTC — on a statutory clock that is not a rounding error. */
function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function LogErasureRequestDialog({
  open,
  memberId,
  memberName,
  liveAs,
  actorName,
  onClose,
  onLogged,
  returnFocusRef,
}: {
  open: boolean;
  memberId: string;
  memberName: string;
  /** What logging does to the record, decided on the server
   *  (`AdminMemberFull.erasureArchive`, lib/erasure.ts). */
  liveAs: ErasureArchiveOutlook;
  actorName?: string;
  onClose: () => void;
  onLogged: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const [receivedAt, setReceivedAt] = useState(todayLocal());
  const [arrivedVia, setArrivedVia] = useState<string>("");
  const [covers, setCovers] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setReceivedAt(todayLocal());
    setArrivedVia("");
    setCovers("");
    setError(null);
  }, [open]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/erasure-request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receivedAt, arrivedVia, covers }),
      });
      const d: { request?: unknown; error?: string } = await r.json();
      if (!r.ok || !d.request) throw new Error(d.error ?? `HTTP ${r.status}`);
      onLogged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t log the request.");
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="confirm"
      title={`Log an erasure request from ${memberName}`}
      consequence={
        liveAs === "ending"
          ? "This archives the record after their membership ends. It does not erase anything."
          : liveAs === "live"
            ? "Their membership is still live, so this does not archive the record. Archive it once the membership has ended. It does not erase anything."
            : liveAs === "pending"
              ? "Their join is still pending, so this does not archive the record. Archive it once the join has ended. It does not erase anything."
            : "This archives the record now, so they leave Find a therapist and every mailing while the request is open. It does not erase anything."
      }
      initialFocusRef={firstFieldRef}
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Logged by ${actorName}` : undefined}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy || !arrivedVia || !receivedAt} onClick={submit}>
            {busy ? "Logging…" : "Log the request"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Don’t log it
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          {/* The one-month deadline runs from this date, not from the day it is
              logged (services/erasure.ts). */}
          <span className={lbl}>Date the request reached the Society</span>
          <input
            ref={firstFieldRef}
            type="date"
            className={`${inputCls} max-w-[12rem]`}
            value={receivedAt}
            max={todayLocal()}
            onChange={(e) => setReceivedAt(e.target.value)}
          />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className={lbl}>How it arrived</span>
          <select
            className={`${inputCls} max-w-[22rem]`}
            value={arrivedVia}
            onChange={(e) => setArrivedVia(e.target.value)}
          >
            <option value="">Choose…</option>
            {ARRIVAL_ROUTES.map((r) => (
              <option key={r.value} value={r.value}>{r.label}</option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1.5">
          <span className={lbl}>What the request covers, in their words</span>
          <textarea
            className={inputCls}
            rows={3}
            value={covers}
            onChange={(e) => setCovers(e.target.value)}
          />
          {/* The field exists because the request usually covers more than this
              record, and erasing here only deals with this one. */}
        </label>

        {error && <p className="m-0 text-ui-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}
