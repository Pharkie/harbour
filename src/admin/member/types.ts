import type { Dispatch, SetStateAction } from "react";

import type { Capability } from "../../lib/capabilities";
import type { AdminMemberFull } from "../data";
import type { RefundState } from "../../lib/refund-state";

/** One row of the member's history ledger, as the history route sends it. */
export type HistoryRows = { id: string; when: string; date: string; group: string; kind: string; detail: string; href?: string }[];

/** One row of the member's payments, as the payments route sends it. */
export type PaymentRow = { id: string; when: string; type: string; label: string; amountPennies: number; status: string; refund: RefundState | null; stripeRef: string | null; giftAidDeclaredAt: string | null };

/** The record's setter, handed to every block that re-reads or patches it. */
export type SetFull = Dispatch<SetStateAction<AdminMemberFull | null>>;

/** What the signed-in role may see and change on this record (`recordAccess`). */
export type RecordAccess = {
  seesField: (field: keyof AdminMemberFull) => boolean;
  reads: (cap: Capability) => boolean;
  mayEdit: (cap: Capability) => boolean;
  edits: (cap: Capability) => boolean;
};

/** The one save path the tabs share (`savePatch` in MemberDetail): one group
 *  per PATCH, the record re-read, and the refusal kept to show where the save
 *  was made. */
export type RecordSave = {
  saving: boolean;
  saved: boolean;
  saveError: string | null;
  setSaveError: (e: string | null) => void;
  savePatch: (patch: Record<string, unknown>) => Promise<void>;
};
