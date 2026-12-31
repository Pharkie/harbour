import type { RefObject } from "react";

import type { AdminMemberFull, Member } from "../data";
import { Dialog } from "../Dialog";
import type { FilingItem } from "../record/FilingMenu";

// Filing: export, archive, log an erasure request, erase (design Rev B §28–29,
// §140). The state and the acts are the record's (MemberDetail), because the
// identity block's menu and the archived band both open the same dialogs.

/**
 * The Filing menu's four items (§140), in the drawn order, Erase last and the
 * only crimson one.
 *
 * 🛑 EACH ONE OPENS AN EXISTING FLOW AND ADDS NOTHING. The confirmations, their
 * consequence lines and the erasure cap of one (§28) all live in the dialogs
 * the record opens; the menu is only WHERE you reach them from, so if a consequence ever
 * needs restating, it is restated in the dialog.
 */
export function filingItems(memberId: string, open: { archive: () => void; logErasure: () => void; erase: () => void }): FilingItem[] {
  return [
    {
      key: "export",
      label: "Export this record…",
      note: "Sensitive, not destructive. Written to Activity",
      href: `/api/members/${memberId}/export`,
    },
    {
      key: "archive",
      label: "Archive this record…",
      note: "Out of every count, mailing and listing. Reversible",
      onSelect: open.archive,
    },
    {
      key: "log-erasure",
      label: "Log an erasure request…",
      note: "When the request cannot be discharged here",
      onSelect: open.logErasure,
    },
    {
      key: "erase",
      label: "Erase this person…",
      note: "One record. Payments and Gift Aid declarations are kept",
      danger: true,
      onSelect: open.erase,
    },
  ];
}

/**
 * THE FILING ACTIONS COME TO THE TOP WHEN A RECORD IS ARCHIVED.
 * On a live record these are rare housekeeping, behind the Filing menu.
 * On an archived one they are the ONLY actions left, so a menu would put
 * the single thing you came to do behind a click. Reinstate is primary
 * here because it is the only one that undoes the state you are looking
 * at; the rest keep their weight.
 */
export function ArchivedActions({
  member,
  filingBusy,
  filingError,
  setFiling,
  logReqBtnRef,
  eraseBtnRef,
  setLogReqOpen,
  setEraseOpen,
}: {
  member: Member;
  filingBusy: boolean;
  filingError: string | null;
  setFiling: (action: "archive" | "reinstate") => Promise<void>;
  logReqBtnRef: RefObject<HTMLButtonElement | null>;
  eraseBtnRef: RefObject<HTMLButtonElement | null>;
  setLogReqOpen: (open: boolean) => void;
  setEraseOpen: (open: boolean) => void;
}) {
  return (
    <section className="border-b border-border px-7 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-primary px-3.5 py-1.5 text-ui-sm" disabled={filingBusy} onClick={() => void setFiling("reinstate")}>
          Reinstate this record
        </button>
        <a href={`/api/members/${member.id}/export`} className="btn btn-ghost px-3 py-1.5 text-ui-xs no-underline" download>
          Export this record
        </a>
        <button ref={logReqBtnRef} type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" disabled={filingBusy} onClick={() => setLogReqOpen(true)}>
          Log an erasure request…
        </button>
        <button ref={eraseBtnRef} type="button" className="btn btn-destructive px-3 py-1.5 text-ui-xs" disabled={filingBusy} onClick={() => setEraseOpen(true)}>
          Erase…
        </button>
        {filingError && <span className="text-ui-xs text-danger">{filingError}</span>}
      </div>
      <p className="mt-2 max-w-[70ch] text-ui-xs leading-[1.5] text-foreground-subtle">
        Reinstating brings the record back into the working list. It does not put the Find a therapist listing or the mailings back on.
      </p>
    </section>
  );
}

/** Archive this record?, opened from the Filing menu only. */
export function ArchiveDialog({
  full,
  open,
  setOpen,
  filingBusy,
  setFiling,
  filingBtnRef,
}: {
  full: AdminMemberFull;
  open: boolean;
  setOpen: (open: boolean) => void;
  filingBusy: boolean;
  setFiling: (action: "archive" | "reinstate") => Promise<void>;
  filingBtnRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title="Archive this record?"
      consequence="Ends the Find a therapist listing, all mailings and sign-in. The membership must have ended first."
      // Archive is reachable ONLY from the menu: an archived record offers
      // Reinstate instead, so there is no band button for this one.
      returnFocusRef={filingBtnRef}
      actions={
        <>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={filingBusy}
            onClick={() => {
              setOpen(false);
              void setFiling("archive");
            }}
          >
            Archive
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
            Keep it
          </button>
        </>
      }
    >
      <p className="text-ui-sm text-foreground-muted">
        {full.name} can be reinstated at any time. Reinstating does not put the listing or the mailings back on.
      </p>
    </Dialog>
  );
}
