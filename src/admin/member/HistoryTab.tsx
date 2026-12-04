import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { HistoryLedger, RecRegion } from "../record/parts";
import { loadJson, LoadError, loadMessage } from "../useLoad";
import type { HistoryRows } from "./types";

/** The member's history ledger. Held by the record because sending a message
 *  re-reads it: a sent message is a ledger row (§82). */
export function useMemberHistory(id: string | undefined) {
  /** THE history ledger: one list, kinds as chips (§82). */
  const [history, setHistory] = useState<HistoryRows | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Outside the load effect because sending a message re-reads it: a sent
  // message is a ledger row (§82), so what refreshes is the HISTORY.
  const loadHistory = useCallback(
    () =>
      loadJson<{ history?: HistoryRows }>("the history", `/api/members/${id}/history`)
        .then((d) => {
          setHistory(d.history ?? []);
          setHistoryError(null);
        })
        // `history` stays null on a failure, so a 500 never draws an empty ledger
        // under zeroed chips reading as "nothing has ever happened to this member".
        .catch((e: unknown) => setHistoryError(loadMessage(e))),
    [id],
  );

  useEffect(() => {
    // A per-id verdict, so it is cleared as the id changes.
    setHistoryError(null);
    // Journal authorship, edited issues and organised events are rows in the one
    // history ledger (§82), not fetches of their own.
    //
    // 🛑 UNGATED. Every role that opens a record reads its History; the SERVICE
    // cuts the rows to the ones the role reads. Fetched under an edit gate, a
    // read-only role would sit on "Loading…" for ever, the §46 failure.
    void loadHistory();
  }, [loadHistory]);

  return { history, historyError, loadHistory };
}

/** The History tab: the one ledger, its kinds as chips. */
export function HistoryTab({ history, historyError, narrowLedger }: { history: HistoryRows | null; historyError: string | null; narrowLedger: boolean }) {
  const [params, setParams] = useSearchParams();
  /** The history chips. The GROUPS come from the service, so adding a kind
   *  there adds a chip here and there is no second list to keep in step (§82).
   *  Zero-count chips are dropped for the same reason they are on the money
   *  ledger: a chip for a kind this person has none of answers a question
   *  nobody asked (§45). */
  const HISTORY_KINDS: { key: string; label: string }[] = [
    { key: "all", label: "All" },
    { key: "membership", label: "Membership" },
    { key: "emails", label: "Emails" },
    { key: "events", label: "Events" },
    { key: "cpd", label: "CPD" },
    { key: "journal", label: "Journal" },
    { key: "changes", label: "Record changes" },
  ];
  const historyAll = history ?? [];
  const historyFilters = HISTORY_KINDS.map((k) => ({
    key: k.key,
    label: k.label,
    count: k.key === "all" ? historyAll.length : historyAll.filter((h) => h.group === k.key).length,
  })).filter((f) => f.key === "all" || f.count > 0);
  /** Which kind is showing. 🛑 IN THE URL (`?history=events`), not in state:
   *  every event row leads to its event, and a filter held in state would be
   *  lost on the way back, so Back from the event would land on All. A REPLACE,
   *  as every other filter in the admin is (Reports, Payments): choosing a chip
   *  is not somewhere to go Back to. A value naming a kind this person has none
   *  of (a pasted link, or rows that have since gone) falls back to All once the
   *  ledger has loaded, rather than an empty list with no chip lit. */
  const historyParam = params.get("history") ?? "all";
  const historyFilter = history === null || historyFilters.some((f) => f.key === historyParam) ? historyParam : "all";
  const setHistoryFilter = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === "all") next.delete("history");
    else next.set("history", key);
    setParams(next, { replace: true });
  };
  const historyRows = (historyFilter === "all" ? historyAll : historyAll.filter((h) => h.group === historyFilter)).map((h) => ({
    id: h.id,
    date: h.date,
    kind: h.kind,
    detail: h.detail,
    // A broadcast email row leads to its campaign: a fact in the ledger stays as
    // NAVIGABLE as it is visible.
    href: h.href,
  }));
  return (
    <>
      <RecRegion title="History" />
      {historyError ? (
        // In place of the ledger, not beside it: a filter strip whose
        // every chip reads "0" is the failure wearing the answer's
        // clothes.
        <LoadError message={historyError} className="text-ui-sm text-danger" />
      ) : (
        <HistoryLedger
          // 🛑 The phone variant. The wide row is a 84px/116px/1fr
          // grid; at 390px that leaves the detail ~150px and every
          // row ellipsised to nothing. `narrow` stacks the kind over
          // `date · detail`, which is the same constraint and the
          // same fix as RecFold's (§47).
          narrow={narrowLedger}
          loading={history === null}
          rows={historyRows}
          filters={historyFilters}
          value={historyFilter}
          onChange={setHistoryFilter}
        />
      )}
    </>
  );
}
