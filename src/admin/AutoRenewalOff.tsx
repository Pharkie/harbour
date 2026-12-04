import { useId, useRef, useState } from "react";

import { fullDayKey } from "../lib/format";
import { paidToKey } from "../lib/member-admin";
import { AUTO_RENEWAL_OFF_REASONS, autoRenewalOffEmailDefault, type AutoRenewalOffReason } from "../lib/member-status";
import { Dialog } from "./Dialog";
import { lbl } from "./field-styles";

// The office turns a member's auto-renewal off for them, from the record
// (services/membership.ts, `turnOffAutoRenewalForMember`): beside the Membership
// tab's Renews row, and under its edit form's status picker, where the two
// endings Stripe owns would be. Drawn only while Stripe is collecting
// (`stripeCollects`). There is no "turn on" here: restarting a charge is the
// member's own decision, on their account page.

export function AutoRenewalOff({
  memberId,
  name,
  renewalDate,
  actorName,
  onDone,
}: {
  memberId: string;
  name: string;
  /** The record's `renewalDate`. The membership runs to its Paid to
   *  (`paidToKey`), the day the email gives too. */
  renewalDate: string | null;
  actorName?: string;
  onDone: () => void;
}) {
  const paidTo = paidToKey(renewalDate);
  const runsTo = paidTo ? fullDayKey(paidTo) : null;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<AutoRenewalOffReason | "">("");
  // Email the member: ticked to begin with, and set to the reason's default
  // whenever a reason is picked (unticked for a bereavement).
  const [email, setEmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const labelId = useId();

  const close = () => {
    setOpen(false);
    setReason("");
    setEmail(true);
    setError(null);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/auto-renewal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason, email }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      close();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t turn off auto-renewal.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button ref={openerRef} type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setOpen(true)}>
        Turn off auto-renewal…
      </button>
      <Dialog
        open={open}
        onClose={close}
        size="confirm"
        title={`Turn off auto-renewal for ${name}`}
        consequence={runsTo ? `Their card won’t be charged again. The membership runs to ${runsTo}.` : "Their card won’t be charged again."}
        returnFocusRef={openerRef}
        auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
        actions={
          <>
            <button type="button" className="btn btn-primary" disabled={busy || !reason} onClick={() => void submit()}>
              {busy ? "Turning off…" : "Turn off auto-renewal"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>
              Leave it on
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span id={labelId} className={lbl}>
              Reason
            </span>
            <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-0 pointer-fine:gap-1">
              {AUTO_RENEWAL_OFF_REASONS.map((r) => (
                <label key={r.value} className="flex cursor-pointer items-start gap-2 text-ui-sm min-h-11 py-[13px] pointer-fine:min-h-auto pointer-fine:py-0">
                  <input
                    type="radio"
                    name={labelId}
                    value={r.value}
                    checked={reason === r.value}
                    onChange={() => {
                      setReason(r.value);
                      setEmail(autoRenewalOffEmailDefault(r.value));
                    }}
                    className="mt-[3px] shrink-0"
                  />
                  <span className="min-w-0">{r.label}</span>
                </label>
              ))}
            </div>
          </div>
          {/* The email itself is `membership-autorenewal-off`, previewable on
              the Emails admin; the box, not a sentence, says whether it goes. */}
          <label className="flex cursor-pointer items-start gap-2 text-ui-sm min-h-11 py-[13px] pointer-fine:min-h-auto pointer-fine:py-0">
            <input type="checkbox" checked={email} onChange={(e) => setEmail(e.target.checked)} className="mt-[3px] shrink-0" />
            <span className="min-w-0">Email the member</span>
          </label>
          {error && <p role="alert" className="m-0 text-ui-sm text-danger">{error}</p>}
        </div>
      </Dialog>
    </>
  );
}
