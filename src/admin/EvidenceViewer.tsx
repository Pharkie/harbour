import { useState } from "react";

// Inline evidence viewer for the renewal review: a list of items on the left
// (each a CPD activity, the insurance certificate, a supervision confirmation,
// or an officer-attached file) beside an inline frame, so the officer can flick
// through the attachments without leaving the record or opening tabs. Items can
// carry a category badge + hours (CPD) and may have no file (e.g. an event-
// sourced CPD line, where attendance is the evidence) — those show a note in the
// pane instead of a frame. Files are served inline. A picture is an <img>, not
// a frame: Chromium draws an image in a child frame at its own pixel size, which
// shows a large photo or scan only by its top-left corner.

export type EvidenceFile = {
  label: string;
  url: string | null;
  /** Short badge in the row gutter (e.g. CPD category "A" / "B"). */
  badge?: string;
  badgeWarn?: boolean;
  /** Right-aligned meta (e.g. "15h"). */
  meta?: string;
  /** Secondary line under the label. */
  sub?: string;
  /** Shown in the pane when there's no file. */
  note?: string;
  /** The file's type: an image is shown whole, scaled to the pane. */
  mime?: string | null;
};

export function EvidenceViewer({ files }: { files: EvidenceFile[] }) {
  const [sel, setSel] = useState(0);
  if (files.length === 0) return <p className="text-ui-xs text-foreground-subtle">No items to show.</p>;
  const cur = files[Math.min(sel, files.length - 1)]!;
  return (
    <div className="grid gap-3 lg:grid-cols-[1fr_2fr]">
      <ul className="m-0 flex max-h-[72vh] list-none flex-col gap-1 overflow-auto p-0">
        {files.map((f, i) => (
          <li key={`${f.url ?? "none"}-${i}`}>
            <button
              type="button"
              onClick={() => setSel(i)}
              className={`grid w-full grid-cols-[auto_1fr_auto] items-baseline gap-2 rounded px-2.5 py-1.5 text-left text-ui-xs ${i === sel ? "bg-recessed ring-1 ring-inset ring-primary" : "hover:bg-hover"}`}
            >
              {f.badge ? (
                <span className={`tag ${f.badgeWarn ? "tag-warn" : ""} justify-self-start`}>{f.badge}</span>
              ) : (
                <span className="text-foreground-subtle">{f.url ? "📎" : "—"}</span>
              )}
              <span className="min-w-0">
                <span className={`block truncate ${i === sel ? "font-medium text-foreground" : "text-foreground-muted"}`}>{f.label}</span>
                {f.sub && <span className="block truncate text-ui-xs text-foreground-subtle">{f.sub}</span>}
              </span>
              {f.meta && <span className="mono text-ui-xs text-foreground-subtle">{f.meta}</span>}
            </button>
          </li>
        ))}
      </ul>
      <div className="overflow-hidden rounded border border-border">
        {cur.url ? (
          <>
            {/* A4 portrait frame: height drives width so the page fills it instead of
                being letterboxed inside a landscape box. Centred on a grey mat. */}
            <div className="flex justify-center bg-[#f1f1f1]">
              {cur.mime?.startsWith("image/") ? (
                <img key={cur.url} src={cur.url} alt={cur.label} className="h-[72vh] max-h-[880px] w-full object-contain" />
              ) : (
                /* Chrome's and Edge's PDF viewer read the fragment: the page
                   at the frame's width, no thumbnail rail beside it. */
                <iframe key={cur.url} src={`${cur.url}#view=FitH&navpanes=0`} title={cur.label} className="aspect-[210/297] h-[72vh] max-h-[880px] w-auto max-w-full bg-white" />
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border px-2.5 py-1.5 text-ui-xs">
              <span className="truncate text-foreground-subtle">{cur.label}</span>
              <a href={cur.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 shrink-0 items-center text-primary hover:underline pointer-fine:min-h-0">Open in new tab ↗</a>
            </div>
          </>
        ) : (
          <div className="flex h-[60vh] max-h-[880px] items-center justify-center bg-[#f1f1f1] px-6 text-center text-ui-xs text-foreground-subtle">
            {cur.note ?? "No file attached."}
          </div>
        )}
      </div>
    </div>
  );
}
