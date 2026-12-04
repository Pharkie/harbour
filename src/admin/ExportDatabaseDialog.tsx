import { useEffect, useRef, useState } from "react";

import { moduleOn } from "../lib/modules";
import { Dialog } from "./Dialog";
import { ExportDocsLink } from "./ExportDocsLink";
import { inputCls } from "./field-styles";

// Downloading the whole membership. docs/data-export.md.
//
// The largest single disclosure Harbour can make, so the dialog's job is to
// make sure nobody does it without meaning to — and, just as importantly, that
// somebody who DOES mean to understands what they are about to be holding.
//
// 🛑 NOT STYLED AS A DANGER ZONE, deliberately. Nothing here destroys anything,
// and the artboards' Danger zone was removed from Settings on purpose (§28/§32).
// Dressing an export up as a deletion teaches people to ignore red borders. The
// weight sits in this dialog, where it is read, rather than in decoration on the
// page behind it.
//
// The confirmation is typed rather than a second button because the two states
// this dialog can be in differ by one checkbox and produce very different files.

/**
 * "download" — the same word, and the same reasoning, as the journal dialog:
 * the confirmation guards the moment data LEAVES Harbour, not the moment a file
 * is made. Here one press does both, so the press is the download.
 */
const CONFIRM_WORD = "download";

export function ExportDatabaseDialog({
  open,
  actorName,
  onClose,
  returnFocusRef,
}: {
  open: boolean;
  /** Who the Activity line will name. */
  actorName?: string;
  onClose: () => void;
  /** The control that opened this, so dismissal returns focus there. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const [includeConfidential, setIncludeConfidential] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmFieldRef = useRef<HTMLInputElement>(null);

  // Reset every time it opens. In particular the confidential tick: leaving it
  // on from a previous export is exactly how somebody downloads the
  // fitness-to-practise declarations without deciding to.
  useEffect(() => {
    if (!open) return;
    setIncludeConfidential(false);
    setTyped("");
    setError(null);
    setBusy(false);
  }, [open]);

  const matches = typed.trim().toLowerCase() === CONFIRM_WORD;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/exports/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ includeConfidential }),
      });
      if (!r.ok) {
        const d = (await r.json().catch(() => ({}))) as { error?: string };
        throw new Error(d.error ?? `Export failed (HTTP ${r.status})`);
      }
      const blob = await r.blob();
      // Filename from the server's content-disposition, so the name and the
      // contents are decided in one place.
      const match = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "");
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = match?.[1] ?? "harbour-export.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t build the export.");
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="inventory"
      title="Export the membership records"
      initialFocusRef={confirmFieldRef}
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={!matches || busy} onClick={run}>
            {busy ? "Building the file…" : "Download the export"}
          </button>
          {/* "Close", not "Cancel". Cancel is for abandoning something you
              started — a half-typed form, an edit in progress — which is how
              the rest of the admin uses it. Nothing here is in flight. */}
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Close
          </button>
        </>
      }
    >
      <h3 className="kicker mb-2">One zip, a few MB</h3>
      <ul className="m-0 grid list-none grid-cols-1 gap-x-6 p-0 sm:grid-cols-2">
        {(
          [
            ["README.md", "what is in the zip, and what is not"],
            ["members.csv", "one row per person, to import elsewhere"],
            ["data/memberships.csv", "membership history, one row per run"],
            ["people.json", "one entry per person, with their whole record"],
            ["society.json", "tiers, events, the do-not-email list, names of files on the server"],
            ["reference/*.csv", "row counts, and every CSV column explained"],
          ] as [string, string][]
        ).map(([label, detail]) => (
          <li key={label} className="border-b border-border py-1.5 text-ui-sm">
            {label}
            <span className="block text-ui-xs text-foreground-subtle">{detail}</span>
          </li>
        ))}
      </ul>

      {/* Terse, and every line is something that changes what the reader does
          next. No "and why" column of paragraphs. */}
      <ul className="mt-3 m-0 list-none p-0 text-ui-xs text-foreground-subtle">
        {[
          "No attached files — insurance and CPD evidence stay on the server.",
          "No passwords or 2FA secrets. Everyone signs in afresh.",
          "Stripe subscriptions do not transfer; the IDs are here to reconcile.",
          ...(moduleOn("journal") ? ["The journal is a separate export."] : []),
        ].map((line) => (
          <li key={line} className="py-0.5">
            {line}
          </li>
        ))}
      </ul>

      <ExportDocsLink />

      {/* The second decision. Default off, and named for what it actually is —
          not "advanced", not "everything", which would make it a formality. */}
      <div className="mt-5 rounded border border-border bg-recessed p-3.5">
        <label className="flex cursor-pointer items-start gap-2.5">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={includeConfidential}
            onChange={(e) => setIncludeConfidential(e.target.checked)}
            disabled={busy}
          />
          <span className="text-ui-sm leading-relaxed">
            Also include the confidential records
            <span className="block text-ui-xs text-foreground-subtle">
              {/* What ticking it adds, and nothing else. "Left out unless you
                  tick this" restated the unticked box; "either way the file
                  says which choice was made" is true and changes nothing about
                  the decision being made here. */}
              {moduleOn("ukcp") ? "Office notes, and the UKCP renewals — fitness-to-practise declarations, insurance details and client hours." : "Office notes."}
            </span>
          </span>
        </label>
      </div>

      <label className="mt-5 flex flex-col gap-1.5">
        <span className="text-ui-sm">
          Type <strong>{CONFIRM_WORD}</strong> to confirm
        </span>
        <input
          ref={confirmFieldRef}
          className={inputCls}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={error ? "export-db-error" : undefined}
        />
        {error && (
          <span id="export-db-error" className="text-ui-xs text-danger">
            {error}
          </span>
        )}
      </label>
    </Dialog>
  );
}
