import { useId, useRef, useState } from "react";

import { MAX_SETTLE_REASON, SETTLED_OUTCOME_LABEL, type SettledOutcome } from "../lib/refund-state";
import { Dialog } from "./Dialog";
import { inputCls, lbl } from "./field-styles";

// Staff mark a refund note as dealt with (services/refund-settle.ts). No money
// moves here.

export function RefundSettle({ paymentId, amount, actorName, onDone }: { paymentId: string; amount: string; actorName?: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<SettledOutcome | "">("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const groupId = useId();
  const reasonId = useId();

  const close = () => {
    setOpen(false);
    setOutcome("");
    setReason("");
    setError(null);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/donations/${paymentId}/settle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome, reason }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      close();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t mark it as settled.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button ref={openerRef} type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setOpen(true)}>
        Mark as settled…
      </button>
      <Dialog
        open={open}
        onClose={close}
        size="confirm"
        title={`Mark the ${amount} refund as settled`}
        consequence="No money is moved."
        returnFocusRef={openerRef}
        auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
        actions={
          <>
            <button type="button" className="btn btn-primary" disabled={busy || !outcome || !reason.trim()} onClick={() => void submit()}>
              {busy ? "Saving…" : "Mark as settled"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>
              Cancel
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div role="radiogroup" aria-labelledby={groupId} className="flex flex-col gap-0 pointer-fine:gap-1">
            <span id={groupId} className={lbl}>
              The money
            </span>
            {(Object.keys(SETTLED_OUTCOME_LABEL) as SettledOutcome[]).map((k) => (
              <label key={k} className="flex cursor-pointer items-start gap-2 text-ui-sm min-h-11 py-[13px] pointer-fine:min-h-auto pointer-fine:py-0">
                <input type="radio" name={groupId} value={k} checked={outcome === k} onChange={() => setOutcome(k)} className="mt-[3px] shrink-0" />
                <span className="min-w-0">{SETTLED_OUTCOME_LABEL[k]}</span>
              </label>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={reasonId} className={lbl}>
              Reason
            </label>
            <textarea id={reasonId} className={`${inputCls} min-h-20`} maxLength={MAX_SETTLE_REASON} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          {error && <p role="alert" className="m-0 text-ui-sm text-danger">{error}</p>}
        </div>
      </Dialog>
    </>
  );
}
