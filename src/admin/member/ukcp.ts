import { useEffect, useState } from "react";

import { asFullRecord, type AdminMemberRecord } from "../../lib/member-admin";
import type { CpdYearSummary, SupervisionConfirmationGiven } from "../data";
import { loadJson, loadMessage } from "../useLoad";
import type { SetFull } from "./types";

/** The UKCP file on the Membership tab: the renewals, the supervision
 *  confirmations, and "UKCP registered" set on its own. Fetched only where the
 *  role reads the file (`canUkcpFile`), which the rows that show it ask too. */
export function useUkcpFile(id: string | undefined, canUkcpFile: boolean, setFull: SetFull) {
  const [cpdHistory, setCpdHistory] = useState<CpdYearSummary[]>([]);
  const [cpdError, setCpdError] = useState<string | null>(null);
  /** The supervision confirmations this person has given, from the emailed
   *  link: sign-offs, not a list of supervisees. Read with the UKCP file, like
   *  the renewals above it. */
  const [supConfirmations, setSupConfirmations] = useState<SupervisionConfirmationGiven[]>([]);
  const [supConfirmationsError, setSupConfirmationsError] = useState<string | null>(null);
  const [ukcpBusy, setUkcpBusy] = useState(false);
  const [ukcpError, setUkcpError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    if (canUkcpFile) {
      setCpdError(null);
      loadJson<{ years?: CpdYearSummary[] }>("the renewals", `/api/members/${id}/cpd-history`)
        .then((d) => live && setCpdHistory(d.years ?? []))
        .catch((e: unknown) => live && setCpdError(loadMessage(e)));
      setSupConfirmationsError(null);
      loadJson<{ confirmations?: SupervisionConfirmationGiven[] }>("the supervision confirmations", `/api/members/${id}/supervision-confirmations`)
        .then((d) => live && setSupConfirmations(d.confirmations ?? []))
        .catch((e: unknown) => live && setSupConfirmationsError(loadMessage(e)));
    }
    return () => {
      live = false;
    };
  }, [id, canUkcpFile]);

  /** "UKCP registered", set on its own: the one field a role without
   *  People-write may change here (the Registration officer; services/members-update.ts
   *  `NARROW_UPDATES`). */
  const setUkcpRegistered = async (next: boolean) => {
    setUkcpBusy(true);
    setUkcpError(null);
    try {
      const r = await fetch(`/api/members/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ukcpRegistered: next }) });
      const d = (await r.json().catch(() => ({}))) as { member?: AdminMemberRecord; error?: string };
      if (!r.ok || !d.member) throw new Error(d.error ?? `HTTP ${r.status}`);
      setFull(asFullRecord(d.member));
    } catch (e) {
      setUkcpError(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setUkcpBusy(false);
    }
  };

  return { cpdHistory, cpdError, supConfirmations, supConfirmationsError, ukcpBusy, ukcpError, setUkcpRegistered };
}

export type UkcpFile = ReturnType<typeof useUkcpFile>;
