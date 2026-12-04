import { useId, useState } from "react";

import { lbl } from "./field-styles";
import { LoadError } from "./useLoad";
import { useTiers } from "./useTiers";

// Changing an existing member's tier. The tier moves at once (a student waits
// for their renewal date: PendingTierMove below); the new rate
// applies from their next renewal (services/membership.ts changeMembershipTier).
//
// 🛑 THE OPEN PANEL LIVES IN THE RECORD'S 168px ACTION COLUMN (record/parts.tsx
// RecField), sized to its content, so nothing in it may be wider than that:
// the buttons stack, each the panel's width, and the tiers are radios whose
// names wrap. NEVER A <select> HERE: a field has one size (ds/space.html,
// Density: 44px, 14.5px), its box leaves about 100px for the name in this
// column, and "International member" takes 133px at 14.5px. A select either
// runs past the row or cuts the name; a radio is the design system's control
// for one exclusive choice anyway (ds/components.html, Selection controls).

export function TierChange({ memberId, currentSlug, onDone }: { memberId: string; currentSlug: string | null; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [toSlug, setToSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { tiers, error: tiersError } = useTiers();
  const labelId = useId();

  const reset = () => {
    setOpen(false);
    setToSlug("");
    setError(null);
  };

  const change = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/tier`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toSlug }),
      });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      reset();
      onDone();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn’t change the tier");
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setOpen(true)}>
        Change tier…
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded border border-border bg-recessed p-3">
      {/* A label in the flow, not a <legend>: the record's row aligns its
          label and value on this panel's first baseline, and a legend is left
          out of it, so the row's "Tier" would drop to the first radio. */}
      <div className="flex flex-col gap-1.5">
        <span id={labelId} className={lbl}>
          Move to
        </span>
        <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-0 pointer-fine:gap-1">
          {/* Every tier but the one they are on, inactive ones included: the
              office moves people onto a tier closed to new joins. The radio sits
              on the name's first line when the name wraps; with a finger the
              whole row is the 44px target (ds/principles.html, touch targets). */}
          {tiers
            .filter((t) => t.slug !== currentSlug)
            .map((t) => (
              <label key={t.slug} className="flex cursor-pointer items-start gap-2 text-ui-sm min-h-11 py-[13px] pointer-fine:min-h-auto pointer-fine:py-0">
                <input type="radio" name={labelId} value={t.slug} checked={toSlug === t.slug} onChange={() => setToSlug(t.slug)} className="mt-[3px] shrink-0" />
                <span className="min-w-0">{t.name}</span>
              </label>
            ))}
        </div>
      </div>
      <LoadError message={tiersError} />

      {error && <p className="text-ui-xs text-danger">{error}</p>}

      <div className="flex flex-col gap-2">
        <button type="button" className="btn btn-primary w-full px-3 py-1.5 text-ui-xs" disabled={busy || !toSlug} onClick={() => void change()}>
          {busy ? "Changing…" : "Change tier"}
        </button>
        <button type="button" className="btn btn-ghost w-full px-3 py-1.5 text-ui-xs" onClick={reset}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** A staff tier change waiting for the renewal date, with its two ways out. */
export function PendingTierMove({ memberId, toName, on, canEdit, onDone }: { memberId: string; toName: string; on: string; canEdit: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (method: "POST" | "DELETE") => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/tier-move`, { method });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      onDone();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn’t do that");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-1 text-ui-sm text-foreground-muted">
      <p data-testid="pending-tier-move">
        Moves to {toName} on {on}
      </p>
      {canEdit && (
        <p className="mt-2 flex flex-wrap gap-2">
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={busy} onClick={() => void run("DELETE")}>
            Cancel the move
          </button>
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={busy} onClick={() => void run("POST")}>
            Apply now
          </button>
        </p>
      )}
      {error && <p className="text-ui-xs text-danger">{error}</p>}
    </div>
  );
}
