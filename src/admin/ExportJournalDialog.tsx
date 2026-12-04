import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { ExportDocsLink } from "./ExportDocsLink";
import { shortDateTime } from "../lib/format";
import { inputCls } from "./field-styles";

// Taking the journal out of Harbour. docs/journal-export.md.
//
// 🛑 ONE ARCHIVE, TWO STEPS: prepare, then download, and the file holds
// everything. It came out in two pieces for a day — an instant "catalogue" zip
// and a separate build of the PDFs — which meant two buttons, a primary
// competing with two secondaries, a paragraph explaining the difference, and an
// invented word ("catalogue") used nowhere else in Harbour. All-or-nothing is
// easier to understand and removes the failure where somebody leaves holding the
// index without the articles.
//
// 🛑 THE LIST NAMES FILES, NOT THEMES. See docs/copy-style.md, "Say what the
// file is": somebody deciding whether they can act on this needs to know it
// opens in Excel and a PDF reader. "Every issue and article" is a theme and
// tells them nothing.

/**
 * 🛑 "download", not "export", and it gates only the download.
 *
 * Building the ZIP writes a file on the SERVER, where the journal already is.
 * Nothing has left, nothing is at risk, and asking someone to confirm it teaches
 * them to type past a box. The moment that matters is the download — that is
 * when a complete copy of the journal leaves Harbour and stops being under the
 * Society's control.
 *
 * So Export ZIP and Re-export ZIP are plain buttons, and the confirmation
 * appears beside the download, which is the only thing it guards.
 */
const CONFIRM_WORD = "download";

type Build = {
  id: string;
  status: "queued" | "building" | "ready" | "failed" | "expired";
  requestedByLabel: string;
  sizeBytes: number | null;
  fileCount: number | null;
  missingCount: number;
  error: string | null;
  expiresAt: string;
  readyAt: string | null;
  downloadable: boolean;
  /** An issue or article was added after this was prepared. */
  staleSince: string | null;
};

const size = (bytes: number | null): string => {
  if (bytes == null) return "";
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
};

const plural = (n: number | null, one: string): string =>
  n == null ? "" : `${n.toLocaleString("en-GB")} ${one}${n === 1 ? "" : "s"}`;

/**
 * "25 Aug 2026, 13:27" — a moment, not a countdown. "in 7 days" makes the
 * reader do the arithmetic, and goes stale while the dialog sits open.
 */
const when = (iso: string): string =>
  shortDateTime(new Date(iso));

/** What comes out, by filename and format. */
const CONTENTS: [string, string][] = [
  ["PDF, JATS XML and HTML", "per article, in a folder per issue"],
  ["Cover and complete-issue PDF", "per issue"],
  ["issues, articles, authors, citations", "CSV"],
  ["file-manifest.csv", "stored file → its name in here"],
  ["crossref-url-update.txt", "upload to Crossref to repoint DOIs"],
  ["reference/*.ndjson", "one per table, unflattened"],
];

export function ExportJournalDialog({
  open,
  actorName,
  onClose,
  returnFocusRef,
}: {
  open: boolean;
  /** Who the Activity line will name. */
  actorName?: string;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const [build, setBuild] = useState<Build | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmFieldRef = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = async (): Promise<Build | null> => {
    const r = await fetch("/api/exports/journal-archive");
    if (!r.ok) return null;
    const d = (await r.json()) as { build: Build | null };
    setBuild(d.build);
    return d.build;
  };

  // Poll only while a build is running, and only while the dialog is open.
  useEffect(() => {
    if (!open) {
      if (timer.current) clearTimeout(timer.current);
      return;
    }
    setTyped("");
    setError(null);
    setBusy(false);
    let cancelled = false;
    const tick = async (): Promise<void> => {
      const b = await load();
      if (cancelled) return;
      if (b && (b.status === "queued" || b.status === "building")) timer.current = setTimeout(() => void tick(), 2000);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [open]);

  const prepare = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/exports/journal-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!r.ok) {
        const d = (await r.json().catch(() => ({}))) as { error?: string };
        throw new Error(d.error ?? `Couldn’t start it (HTTP ${r.status})`);
      }
      const d = (await r.json()) as { build: Build };
      setBuild(d.build);
      timer.current = setTimeout(() => void load(), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t start it.");
    } finally {
      setBusy(false);
    }
  };

  const working = build?.status === "queued" || build?.status === "building";
  const ready = build?.downloadable === true;
  const matches = typed.trim().toLowerCase() === CONFIRM_WORD;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="inventory"
      title="Export the journal"
      // Focus the confirmation when there is a ZIP to confirm. The field is
      // rendered only when `ready`, so otherwise the ref is null and Dialog
      // falls back to its own default: the way out ("Close").
      initialFocusRef={confirmFieldRef}
      returnFocusRef={returnFocusRef}
      auditLine={actorName ? `Recorded in Activity as ${actorName}` : "Recorded in Activity"}
      actions={
        <>
          {ready ? (
            // A plain link, not a fetch-and-blob: the file is ~585 MB, so the
            // browser's own download manager should own it. Rendered as a
            // disabled button until the confirmation word is typed — a link
            // cannot be disabled, and the confirmation gates the download because
            // that is the moment the journal actually leaves Harbour.
            matches ? (
              <a href={`/api/exports/journal-archive/${build!.id}`} className="btn btn-primary no-underline" download>
                Download the export
              </a>
            ) : (
              <button type="button" className="btn btn-primary" disabled>
                Download the export
              </button>
            )
          ) : (
            <button type="button" className="btn btn-primary" disabled={busy || working} onClick={prepare}>
              {working ? "Exporting…" : "Export ZIP"}
            </button>
          )}
          {/* Always "Close" — matching the membership dialog, and accurate:
              nothing is in flight to cancel. */}
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      {/* 🛑 NO SIZE HERE. A measured size goes quietly wrong as the journal
          grows, and a size for a file that does not exist yet is a guess
          with a decimal point on it. The size is stated once the archive
          exists, below, where it is the actual number. */}
      <h3 className="kicker mb-2">One zip</h3>
      <ul className="m-0 grid list-none grid-cols-1 gap-x-6 p-0 sm:grid-cols-2">
        {CONTENTS.map(([label, detail]) => (
          <li key={label} className="border-b border-border py-1.5 text-ui-sm">
            {label}
            <span className="block text-ui-xs text-foreground-subtle">{detail}</span>
          </li>
        ))}
      </ul>

      <ExportDocsLink />

      {/* Something IS happening, and the dialog has to say so: a blank
          panel reads as broken rather than as busy. */}
      {working && <p className="mt-5 rounded border border-border bg-recessed p-3.5 text-ui-sm">Exporting…</p>}

      {ready && !working && (
        <div className="mt-5 rounded border border-border bg-recessed p-3.5">
          {/* Label and value, so it is obvious which parts are the archive's own
              facts and which are fixed text — "Requested by" is a field, and
              the name after it is whoever pressed the button. */}
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui-sm">
            <dt className="text-foreground-subtle">Size</dt>
            <dd className="m-0">
              {size(build!.sizeBytes)}, {plural(build!.fileCount, "file")}
            </dd>
            <dt className="text-foreground-subtle">Exported</dt>
            <dd className="m-0">{build!.readyAt ? when(build!.readyAt) : "—"}</dd>
            <dt className="text-foreground-subtle">Expires</dt>
            <dd className="m-0">{when(build!.expiresAt)}</dd>
            <dt className="text-foreground-subtle">Requested by</dt>
            <dd className="m-0">{build!.requestedByLabel}</dd>
          </dl>

          {/* The answer to "what if a new issue is published?" — computed from
              what has been added since, not left for the reader to work out. */}
          {build!.staleSince && (
            <p className="mt-2.5 text-ui-xs text-danger">
              The journal has changed since this was exported ({when(build!.staleSince)}). Re-export to include it.
            </p>
          )}

          {build!.missingCount > 0 && (
            <p className="mt-2.5 text-ui-xs text-danger">
              {plural(build!.missingCount, "file")} in the database had no bytes in storage and {build!.missingCount === 1 ? "is" : "are"} missing.
            </p>
          )}

          {/* 🛑 This BUILDS a fresh ZIP straight away, ungated like Export ZIP:
              building leaves nothing outside Harbour. */}
          <button type="button" className="btn btn-ghost mt-3 px-3 py-1.5 text-ui-xs" disabled={busy} onClick={prepare}>
            Re-export ZIP
          </button>
        </div>
      )}

      {/* Only when there is something to download — the word guards that act
          and nothing else, so before a ZIP exists there is nothing to confirm. */}
      {ready && !working && (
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
            disabled={working}
            aria-describedby={error ? "export-journal-error" : undefined}
          />
        </label>
      )}

      {build?.status === "failed" && <p className="mt-3 text-ui-xs text-danger">Last attempt failed: {build.error ?? "unknown error"}</p>}
      {error && (
        <p id="export-journal-error" className="mt-3 text-ui-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
