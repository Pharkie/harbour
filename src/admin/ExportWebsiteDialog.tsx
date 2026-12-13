import { useEffect, useState } from "react";

import { moduleOn } from "../lib/modules";
import { Dialog } from "./Dialog";
import { ExportDocsLink } from "./ExportDocsLink";
import { orgFileName } from "../lib/org";

// The website as files. docs/website-editing.md, "The off-ramp obligation this
// creates"; the archive itself is services/site-export.ts.
//
// 🛑 A DIALOG, NOT A BARE LINK, like the other two exports on this panel: it
// names what comes out, and the zip takes five or six seconds to build, so a
// bare link would show nothing and then a download out of nowhere.
//
// 🛑 NO TYPED CONFIRMATION, and that is not an oversight. The word on the other
// two guards a disclosure of personal data — the membership, or the whole
// journal leaving Harbour. The website is already published: every page in this
// zip is on the public internet. Asking somebody to type `download` to take a
// copy of public pages is the confirmation-as-ritual that teaches people to
// type past the box on the dialogs where it matters.
//
// 🛑 THE LIST NAMES FILES, NOT THEMES — docs/copy-style.md. And no size: the
// zip is mostly the picture library, so any figure here would be a guess with a
// decimal point on it, which is the mistake the journal dialog records.

/** What comes out, by filename. Taken from services/site-export.ts. */
const CONTENTS: [string, string][] = [
  ["pages/*.html", "one per page, named for its address"],
  ["images/", "the picture library"],
  ["files/", "policies, member forms, accounts"],
  ["menu.md", "the top menu, in order"],
  ["fields.md", "the words on the homepage"],
];

/**
 * Only the exclusions that change what the reader does next.
 *
 * 🛑 The homepage is NOT on this list, and the distinction is load-bearing
 * rather than pedantic: its layout is code, its words are the Society's, and
 * `fields.md` above carries them. Listing it as absent while shipping a file of
 * its copy would send somebody looking for a page they already have.
 */
const NOT_HERE = [
  `Pages built in code aren’t here: Find a therapist, events${moduleOn("journal") ? ", the journal" : ""}.`,
  "Nor the footer, which is built in code too.",
  "No version history — who published what stays in Harbour.",
];

export function ExportWebsiteDialog({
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setBusy(false);
    setError(null);
  }, [open]);

  // The same fetch-and-blob as ExportDatabaseDialog, and for the same reason:
  // a plain <a href> hands the wait to the browser, where nothing on the page
  // can say it is happening. This one press builds and downloads, so the button
  // can stay disabled and read "Exporting…" for the seconds it takes.
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/website/export");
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
      a.download = match?.[1] ?? orgFileName("website.zip");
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
      title="Export the website"
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={run}>
            {busy ? "Exporting…" : "Download the export"}
          </button>
          {/* "Close", not "Cancel" — the same reasoning as the other two
              export dialogs: nothing here is in flight to abandon. */}
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Close
          </button>
        </>
      }
    >
      <h3 className="kicker mb-2">One zip</h3>
      <ul className="m-0 grid list-none grid-cols-1 gap-x-6 p-0 sm:grid-cols-2">
        {CONTENTS.map(([label, detail]) => (
          <li key={label} className="border-b border-border py-1.5 text-ui-sm">
            {label}
            <span className="block text-ui-xs text-foreground-subtle">{detail}</span>
          </li>
        ))}
      </ul>

      <ul className="m-0 mt-3 list-none p-0 text-ui-xs text-foreground-subtle">
        {NOT_HERE.map((line) => (
          <li key={line} className="py-0.5">
            {line}
          </li>
        ))}
      </ul>

      <ExportDocsLink />

      {error && (
        <p className="mt-3 text-ui-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
