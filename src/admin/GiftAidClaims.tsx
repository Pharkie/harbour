import { useContext, useEffect, useRef, useState } from "react";

import { can } from "../lib/capabilities";
import { fullDayKey, londonDayKey, pounds, shortDayKey } from "../lib/format";
import type { GiftAidClaim, GiftAidClaimsView, GiftAidScheduleDownloaded } from "../lib/gift-aid-claims";
import { api } from "./apiFetch";
import { Dialog, Facts } from "./Dialog";
import { downloadCsv } from "./download";
import { inputCls, lbl } from "./field-styles";
import { MeContext } from "./me-context";
import { useConfirm } from "./useConfirm";

// The claims on the Gift Aid report: HMRC's schedule for the next claim, the
// claim recorded once it is filed, and every claim filed so far
// (services/gift-aid.ts). Reading it is the report's money-read; recording and
// removing a claim is money-edit, the Treasurer's.

const count = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "gift" : "gifts"}`;

/** Today in London, as yyyy-mm-dd: the latest a claim can have been filed. */
const todayLondon = (): string => londonDayKey(new Date());

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="kicker">{label}</span>
      <span className="font-mono text-ui-lg tabular-nums leading-tight">{value}</span>
    </div>
  );
}

export function GiftAidClaims({ onChange }: { onChange: () => void }) {
  const me = useContext(MeContext);
  const mayFile = me === null || can(me.roles, "money", "edit");
  const [upTo, setUpTo] = useState<string | null>(null);
  const [view, setView] = useState<GiftAidClaimsView | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"download" | "remove" | null>(null);
  const [filing, setFiling] = useState(false);
  const fileButtonRef = useRef<HTMLButtonElement>(null);
  const { confirm, confirmDialog } = useConfirm();

  useEffect(() => {
    let live = true;
    api<GiftAidClaimsView>("GET", `/api/gift-aid/claims${upTo ? `?upTo=${upTo}` : ""}`)
      .then((v) => live && setView(v))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load the claims"));
    return () => {
      live = false;
    };
  }, [upTo, version]);

  if (!view) return error ? <p className="text-ui-sm text-danger">{error}</p> : null;
  const { next, claims, schedules, refundedAfterClaiming: refunded } = view;
  // Nothing declared and nothing filed: no claim to make, and none to list.
  if (next.donationCount === 0 && claims.length === 0 && upTo === null) return null;

  const changed = () => {
    setVersion((v) => v + 1);
    onChange();
  };

  const download = async () => {
    setBusy("download");
    setError(null);
    try {
      await downloadCsv("/api/gift-aid/schedule", { upTo: next.upTo });
      setVersion((v) => v + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t download the schedule");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (c: GiftAidClaim) => {
    const ok = await confirm({
      title: "Remove this claim",
      consequence: c.donationCount === 1 ? "The gift it covered goes back to Still to claim." : `The ${count(c.donationCount)} it covered go back to Still to claim.`,
      facts: [`Filed ${fullDayKey(c.filedOn)}`, `Donations up to ${fullDayKey(c.coversUpTo)}`, c.hmrcReference && `HMRC reference ${c.hmrcReference}`],
      confirmLabel: "Remove the claim",
      cancelLabel: "Keep it",
    });
    if (!ok) return;
    setBusy("remove");
    setError(null);
    try {
      await api("DELETE", `/api/gift-aid/claims/${c.id}`);
      changed();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t remove the claim");
    } finally {
      setBusy(null);
    }
  };

  const nothing = next.donationCount === 0;

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3 print:hidden" aria-labelledby="next-claim">
        <h2 id="next-claim" className="kicker">
          Next claim
        </h2>
        <div className="flex flex-wrap items-end gap-x-8 gap-y-4 rounded border border-border px-4 py-4">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Donations up to</span>
            <input
              type="date"
              className={`${inputCls} px-2 py-1 text-ui-sm`}
              value={next.upTo}
              max={next.latestUpTo}
              onChange={(e) => e.target.value && setUpTo(e.target.value)}
            />
          </label>
          <Figure label="Gifts" value={next.donationCount.toLocaleString("en-GB")} />
          <Figure label="Value of gifts" value={pounds(next.amountPennies)} />
          <Figure label="Reclaim at 25%" value={pounds(next.reclaimPennies)} />
          {next.earliestOn && <Figure label="Earliest donation" value={shortDayKey(next.earliestOn)} />}
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={nothing || busy !== null} onClick={() => void download()}>
              {busy === "download" ? "Downloading…" : "Download HMRC schedule"}
            </button>
            {mayFile && (
              <button ref={fileButtonRef} type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={schedules.length === 0 || busy !== null} onClick={() => setFiling(true)}>
                Mark as filed
              </button>
            )}
          </div>
        </div>
        {error && <p className="m-0 text-ui-sm text-danger">{error}</p>}
      </section>

      {refunded.count > 0 && (
        <p className="m-0 text-ui-sm print:hidden" data-testid="refunded-after-claiming">
          <span className="kicker">Refunded after claiming</span>{" "}
          {count(refunded.count)}, {pounds(refunded.refundedPennies)} refunded, {pounds(refunded.reclaimPennies)} over-claimed from HMRC
        </p>
      )}

      {claims.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="claims-filed">
          <h2 id="claims-filed" className="kicker">
            Claims filed
          </h2>
          <div className="relative overflow-x-auto rounded border border-border">
            <table className="w-full border-collapse text-ui-sm">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className="col-head px-4 py-2 text-left">Filed</th>
                  <th scope="col" className="col-head px-4 py-2 text-left">Donations up to</th>
                  <th scope="col" className="col-head px-4 py-2 text-left">HMRC reference</th>
                  <th scope="col" className="col-head px-4 py-2 text-right">Gifts</th>
                  <th scope="col" className="col-head px-4 py-2 text-right">Value of gifts</th>
                  <th scope="col" className="col-head px-4 py-2 text-right">Reclaim at 25%</th>
                  {mayFile && (
                    <th scope="col" className="px-4 py-2 print:hidden">
                      <span className="sr-only">Action</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {claims.map((c) => (
                  <tr key={c.id} className="border-b border-border last:border-b-0">
                    <td className="whitespace-nowrap px-4 py-2">{shortDayKey(c.filedOn)}</td>
                    <td className="whitespace-nowrap px-4 py-2">{shortDayKey(c.coversUpTo)}</td>
                    <td className="whitespace-nowrap px-4 py-2">{c.hmrcReference ?? "—"}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{c.donationCount.toLocaleString("en-GB")}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{pounds(c.amountPennies)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{pounds(c.reclaimPennies)}</td>
                    {mayFile && (
                      <td className="px-4 py-1 text-right print:hidden">
                        <button type="button" className="btn btn-ghost px-2.5 py-1 text-ui-xs" disabled={busy !== null} onClick={() => void remove(c)}>
                          Remove
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <MarkFiledDialog
        open={filing}
        schedules={schedules}
        actorName={me?.name}
        returnFocusRef={fileButtonRef}
        onClose={() => setFiling(false)}
        onFiled={() => {
          setFiling(false);
          changed();
        }}
      />
      {confirmDialog}
    </div>
  );
}

function MarkFiledDialog({
  open,
  schedules,
  actorName,
  returnFocusRef,
  onClose,
  onFiled,
}: {
  open: boolean;
  schedules: GiftAidScheduleDownloaded[];
  actorName?: string;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onFiled: () => void;
}) {
  const [filedOn, setFiledOn] = useState(todayLondon());
  const [reference, setReference] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstFieldRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (!open) return;
    setFiledOn(todayLondon());
    setReference("");
    // With several waiting the treasurer chooses: the newest is not necessarily the one filed.
    setCode(schedules.length === 1 ? schedules[0]!.code : "");
    setError(null);
    setBusy(false);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = schedules.find((s) => s.code === code);

  const submit = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/api/gift-aid/claims", { filedOn, hmrcReference: reference, scheduleCode: chosen.code });
      onFiled();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t record the claim");
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="confirm"
      title="Mark the claim as filed"
      consequence={chosen?.donationCount === 1 ? "Its gift leaves Still to claim." : "Its gifts leave Still to claim."}
      initialFocusRef={firstFieldRef}
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Recorded by ${actorName}` : undefined}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy || !filedOn || !chosen} onClick={() => void submit()}>
            {busy ? "Recording…" : "Mark as filed"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Not yet
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Schedule filed</span>
          <select ref={firstFieldRef} className={`${inputCls} max-w-[34rem]`} value={chosen?.code ?? ""} onChange={(e) => setCode(e.target.value)}>
            {!chosen && <option value="">Choose the schedule you filed</option>}
            {schedules.map((s) => (
              <option key={s.code} value={s.code}>
                {`${s.code}: up to ${shortDayKey(s.coversUpTo)}, ${count(s.donationCount)}, ${pounds(s.amountPennies)}, downloaded ${shortDayKey(londonDayKey(new Date(s.downloadedAt)))}`}
              </option>
            ))}
          </select>
        </label>
        {chosen && <Facts lines={[`Donations up to ${fullDayKey(chosen.coversUpTo)}`, `${count(chosen.donationCount)}, ${pounds(chosen.amountPennies)}`, `${pounds(chosen.reclaimPennies)} to reclaim`]} />}
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Filed with HMRC on</span>
          <input
            type="date"
            className={`${inputCls} max-w-[12rem]`}
            value={filedOn}
            min={chosen?.coversUpTo}
            max={todayLondon()}
            onChange={(e) => setFiledOn(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>HMRC reference</span>
          <input type="text" className={`${inputCls} max-w-[22rem]`} value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />
        </label>
        {error && <p className="m-0 text-ui-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}
