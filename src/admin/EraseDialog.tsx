import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { inputCls } from "./field-styles";

// Erasing one person. Design Rev B §25, revised by §28.
//
// "Are you sure?" adds a click and no information. The office is usually acting
// on an erasure request and has to be able to tell the member the truth, so the
// truth IS the dialog: two columns, what goes today and what is kept, with the
// reason on each kept line rather than in a help page nobody opens at that
// moment.
//
// 🛑 NO RESTORE DATE (§28): a record kept for 30 days has not been erased, and
// the dialog cannot claim both. Archive is the reversible action; erase is not.
// If you are tempted to soften this screen, that is the line to leave alone.

export type EraseInventory = {
  deleted: { label: string; count: number | null }[];
  kept: { label: string; count: number; reason: string }[];
  partial: boolean;
};

export function EraseDialog({
  open,
  memberId,
  memberName,
  actorName,
  onClose,
  onErased,
  onArchiveInstead,
  returnFocusRef,
}: {
  open: boolean;
  memberId: string;
  memberName: string;
  /** Who the Activity line will name. */
  actorName?: string;
  onClose: () => void;
  onErased: () => void;
  /** The lesser action, offered INSIDE the dialog — this is the one moment staff
   *  are certain to read it (§25). */
  onArchiveInstead: () => void;
  /** The control that opened this, so dismissal returns focus there. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const [inventory, setInventory] = useState<EraseInventory | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when the person is erased but something is left for the office to do
  // by hand: Mailchimp refused, or a headshot still in use stays in Website files.
  const [left, setLeft] = useState<{ mailchimp: string[]; check: string[]; files: string[] } | null>(null);
  const nameFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTyped("");
    setError(null);
    setLeft(null);
    setLoadError(null);
    setInventory(null);
    fetch(`/api/members/${memberId}/filing`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { inventory: EraseInventory }) => setInventory(d.inventory))
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Couldn’t load what would be erased"));
  }, [open, memberId]);

  // Focus the name field once the inventory has ARRIVED, not when the dialog
  // opens. §23 puts initial focus on the confirm field, and at open time that
  // field does not exist yet (the inventory is still being fetched), so the
  // shell's fallback (first focusable) would put focus on a button.
  useEffect(() => {
    if (!open || !inventory) return;
    // preventScroll for the same reason as the shell's own initial focus: the
    // field is at the bottom, and scrolling to it would open the dialog past the
    // inventory the reader is meant to weigh.
    nameFieldRef.current?.focus({ preventScroll: true });
    const body = nameFieldRef.current?.closest(".dialog-body") as HTMLElement | null;
    if (body) body.scrollTop = 0;
  }, [open, inventory]);

  // The same rule the service applies: trimmed, case-insensitive, whitespace
  // collapsed. Being pedantic about capitals tests typing accuracy, not intent —
  // and the gate's job is only to stop the button being reached by return-key
  // reflex, which this still does.
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const matches = norm(typed) === norm(memberName) && typed.trim() !== "";

  const erase = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/filing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "erase", typedName: typed }),
      });
      const d: { ok?: boolean; error?: string; mailchimpByHand?: string[]; mailchimpToCheck?: string[]; keptFiles?: string[] } = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      if (d.mailchimpByHand?.length || d.mailchimpToCheck?.length || d.keptFiles?.length) {
        setLeft({ mailchimp: d.mailchimpByHand ?? [], check: d.mailchimpToCheck ?? [], files: d.keptFiles ?? [] });
        setBusy(false);
        return;
      }
      onErased();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t erase this record.");
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={left ? onErased : onClose}
      size="inventory"
      title={`Erase ${memberName}`}
      consequence="This cannot be undone. The record is deleted now, not scheduled — there is no restore window."
      initialFocusRef={nameFieldRef}
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
      actions={
        <>
          {/* Destructive FIRST in the markup: on mobile the footer reverses so
              the way out takes the bottom edge, where a thumb lands by accident. */}
          {left ? (
            <button type="button" className="btn btn-ghost" onClick={onErased}>
              Done
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-destructive-solid" disabled={!matches || busy || !inventory} onClick={erase}>
                {busy ? "Erasing…" : "Erase this record"}
              </button>
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                Keep the record
              </button>
            </>
          )}
        </>
      }
    >
      {left && (
        <div className="text-ui-sm text-danger" role="alert">
          <p className="m-0">Erased.</p>
          {left.mailchimp.length > 0 && <p className="mt-1.5 mb-0">Delete in Mailchimp by hand: {left.mailchimp.join(", ")}</p>}
          {left.check.length > 0 && (
            <p className="mt-1.5 mb-0">
              Check in Mailchimp: {left.check.join(", ")} may be somebody else’s. Delete {left.check.length === 1 ? "it only if it was" : "them only if they were"} theirs.
            </p>
          )}
          {left.files.length > 0 && <p className="mt-1.5 mb-0">Still in use, so left in Website files: {left.files.join(", ")}</p>}
        </div>
      )}
      {loadError && <p className="text-ui-sm text-danger">{loadError}</p>}
      {!inventory && !loadError && <p className="text-ui-sm text-foreground-subtle">Working out what would be erased…</p>}

      {inventory && !left && (
        <>
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
            <div>
              <h3 className="kicker mb-2">Deleted today</h3>
              <ul className="m-0 list-none p-0">
                {inventory.deleted.map((d) => (
                  <li key={d.label} className="border-b border-border py-1.5 text-ui-sm last:border-0">{d.label}</li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="kicker mb-2">What we keep and why</h3>
              {inventory.kept.length === 0 ? (
                <p className="py-1.5 text-ui-sm text-foreground-subtle">Nothing is kept for this person.</p>
              ) : (
                <ul className="m-0 list-none p-0">
                  {inventory.kept.map((k) => (
                    <li key={k.label} className="border-b border-border py-1.5 last:border-0">
                      <span className="text-ui-sm">{k.label}</span>
                      {/* The reason sits ON the line. We cannot promise total
                          erasure, so we must not imply it — and a reason a
                          reader has to go looking for is one they won't find
                          when a member asks them why. */}
                      <span className="block text-ui-xs leading-[1.45] text-foreground-subtle">{k.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* THE ONLY SAFETY NET THERE IS, offered where it is needed rather
              than left to be remembered. There is no restore window (§28), so
              once this dialog completes the record is gone.

              OFFERED, NOT REQUIRED. Forcing an export would create a complete
              copy of somebody's record, outside Harbour and beyond any retention
              rule, at the exact moment they asked to be forgotten, which may be
              the very thing they were asking to prevent. So the choice is the
              office's, and the wording says what the file is rather than
              presenting it as a routine precaution. */}
          <div className="mt-5 rounded border border-border p-3.5">
            <p className="m-0 text-ui-sm leading-relaxed">
              If the Society needs to keep a copy — to answer a query about what was held, or because the request is
              disputed — take it now.
            </p>
            {/* THE FILE, ITS ONE EXCLUSION, AND THE ONE TRAP. Nothing else.
                Attached files live in object storage and the export carries their
                filenames, not their bytes (services/member-export.ts), so erasing
                a member with an insurance certificate or CPD evidence destroys
                those files and the "copy" lists only their names. That exclusion
                changes what the reader does next, which is the test for whether a
                line belongs in a dialog at all.

                "Harbour cannot read it back in" stays: "Export" invites the
                assumption that there is an import, and there isn't. */}
            <p className="mt-1.5 mb-0 text-ui-xs leading-[1.5] text-foreground-subtle">
              One JSON file. Attached files — insurance certificates, CPD evidence — are listed by name, not included.
              Harbour cannot read it back in.
            </p>
            <a
              href={`/api/members/${memberId}/export`}
              className="btn btn-ghost mt-3 px-3 py-1.5 text-ui-xs no-underline"
              download
            >
              Export this record first
            </a>
          </div>

          {/* The lesser action, offered where it will actually be read. */}
          <div className="mt-5 rounded border border-border bg-recessed p-3.5">
            <p className="m-0 text-ui-sm leading-relaxed">
              Most requests are met by archiving instead. No Find a therapist listing, no mailings, no sign-in, and the
              record is kept.
            </p>
            <button type="button" className="btn btn-ghost mt-3 px-3 py-1.5 text-ui-xs" onClick={onArchiveInstead} disabled={busy}>
              Archive instead
            </button>
          </div>

          <label className="mt-5 flex flex-col gap-1.5">
            <span className="text-ui-sm">
              Type <strong>{memberName}</strong> to confirm
            </span>
            <input
              ref={nameFieldRef}
              className={inputCls}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={error ? "erase-error" : undefined}
            />
            {error && <span id="erase-error" className="text-ui-xs text-danger">{error}</span>}
          </label>
        </>
      )}
    </Dialog>
  );
}
