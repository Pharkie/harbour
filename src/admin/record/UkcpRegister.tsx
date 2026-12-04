import { useRef, useState } from "react";

import type { AdminMemberRecord } from "../../lib/member-admin";
import { londonDayKey, shortDayKey } from "../../lib/format";
import { dueRoundYear, fiveYearYearsAround, UKCP_ROUND_LABELS, UKCP_ROUNDS, type UkcpRound } from "../../lib/registration-cycle";
import { inputCls, lbl } from "../field-styles";
import { SaveButton } from "../SaveButton";
import { RecField } from "./parts";

/**
 * THE UKCP REGISTER on the member record (docs/ukcp-reaccreditation.md): when
 * they first registered with UKCP and their round, as the Registration Officer
 * loads them from UKCP's records, and the five-year re-accreditation years
 * worked out from the two. Part of the UKCP file, so it has its own Edit…
 * rather than the Membership region's, which the officer does not hold.
 */
export function UkcpRegister({
  memberId,
  firstRegistered,
  round,
  editable,
  onSaved,
}: {
  memberId: string;
  firstRegistered: string | null;
  round: UkcpRound;
  editable: boolean;
  onSaved: (member: AdminMemberRecord) => void;
}) {
  const [draft, setDraft] = useState<{ firstRegistered: string; round: UkcpRound } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const today = londonDayKey(new Date());

  const close = () => {
    setDraft(null);
    setError(null);
    // Back to the control that opened it, so the keyboard does not land at the
    // top of the page.
    requestAnimationFrame(() => editRef.current?.focus());
  };

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ukcpFirstRegistered: draft.firstRegistered || null, ukcpRound: draft.round }),
      });
      const d = (await r.json().catch(() => ({}))) as { member?: AdminMemberRecord; error?: string };
      if (!r.ok || !d.member) throw new Error(d.error ?? `HTTP ${r.status}`);
      onSaved(d.member);
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setSaving(false);
    }
  };

  if (draft) {
    return (
      <div className="border-b border-border py-3">
        <div className="grid max-w-[520px] grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>First registered</span>
            <input
              ref={dateRef}
              type="date"
              className={inputCls}
              max={today}
              value={draft.firstRegistered}
              onChange={(e) => {
                const firstRegistered = e.target.value;
                setDraft((d) => (d ? { ...d, firstRegistered } : d));
              }}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>UKCP round</span>
            <select
              className={inputCls}
              value={draft.round}
              onChange={(e) => {
                const next = e.target.value as UkcpRound;
                setDraft((d) => (d ? { ...d, round: next } : d));
              }}
            >
              {UKCP_ROUNDS.map((r) => (
                <option key={r} value={r}>{UKCP_ROUND_LABELS[r]}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <SaveButton saving={saving} saved={false} onClick={() => void save()}>Save</SaveButton>
          <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" disabled={saving} onClick={close}>Cancel</button>
        </div>
        {error && <p role="alert" className="mt-2 text-ui-xs text-danger">{error}</p>}
      </div>
    );
  }

  // Counted from the year due next in the registrant's own round, which moves
  // on at the round's deadline: a five-year year still before its deadline is
  // the next one.
  const years = firstRegistered ? fiveYearYearsAround(firstRegistered, round, dueRoundYear(today, round)) : null;
  return (
    <>
      <RecField label="First registered">
        {/* Mono, as every date on the record is. */}
        {firstRegistered ? <span className="mono">{shortDayKey(firstRegistered)}</span> : <span className="text-foreground-subtle">Not set</span>}
      </RecField>
      <RecField label="UKCP round">{UKCP_ROUND_LABELS[round]}</RecField>
      {/* Last, then next: the order of the register's columns. */}
      {years && <RecField label="Five-year">{years.last ? `Last ${years.last} · next ${years.next}` : `Next ${years.next}`}</RecField>}
      {/* Under the group, as it edits both fields; in the record's action
          column on a wide screen, under the rows on a phone. */}
      {editable && (
        <div className="grid border-b border-border py-2.5 sm:grid-cols-[112px_1fr_168px] sm:gap-4">
          <div className="sm:col-start-3">
            <button
              ref={editRef}
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setDraft({ firstRegistered: firstRegistered ?? "", round });
                // Into the form it opened, as a keyboard user expects.
                requestAnimationFrame(() => dateRef.current?.focus());
              }}
            >
              Edit…
            </button>
          </div>
        </div>
      )}
    </>
  );
}
