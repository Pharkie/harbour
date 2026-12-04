// A small, consistent icon set for the admin sidebars (Lucide-style: 24 viewBox,
// 2px round stroke, currentColor). One visual language so every sidebar button
// can carry a topical icon — see docs/harbour-ia.md. Rendered at 13px to sit
// neatly beside 12.5px button text.

import type { FileKind } from "../lib/site-files";

function Svg({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={`shrink-0 ${className}`}>
      {children}
    </svg>
  );
}

export const UserPlus = () => (
  <Svg>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <line x1="19" x2="19" y1="8" y2="14" />
    <line x1="22" x2="16" y1="11" y2="11" />
  </Svg>
);

export const RefreshCw = () => (
  <Svg>
    <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
    <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
    <path d="M8 16H3v5" />
  </Svg>
);

export const Users = () => (
  <Svg>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </Svg>
);

export const Building = () => (
  <Svg>
    <path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z" />
    <path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
    <path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" />
    <path d="M10 6h4" />
    <path d="M10 10h4" />
    <path d="M10 14h4" />
    <path d="M10 18h4" />
  </Svg>
);

export const CreditCard = () => (
  <Svg>
    <rect width="20" height="14" x="2" y="5" rx="2" />
    <line x1="2" x2="22" y1="10" y2="10" />
  </Svg>
);

export const Tag = () => (
  <Svg>
    <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
    <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
  </Svg>
);

export const BookOpen = () => (
  <Svg>
    <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
    <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
  </Svg>
);

export const Mail = () => (
  <Svg>
    <rect width="20" height="16" x="2" y="4" rx="2" />
    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
  </Svg>
);

export const Copy = () => (
  <Svg>
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </Svg>
);

export const Check = () => (
  <Svg>
    <path d="M20 6 9 17l-5-5" />
  </Svg>
);

export const BarChart = () => (
  <Svg>
    <line x1="18" x2="18" y1="20" y2="10" />
    <line x1="12" x2="12" y1="20" y2="4" />
    <line x1="6" x2="6" y1="20" y2="14" />
  </Svg>
);

export const FileText = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <path d="M14 2v6h6M16 13H8M16 17H8M10 9H8" />
  </svg>
);

export const Paperclip = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

export const Folder = () => (
  <Svg>
    <path d="M4 20a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2z" />
  </Svg>
);

/** Lucide "folder-open": the folder you are IN. The tree draws the selected row
 *  with this and every other row closed, so "you are here" is in the drawing and
 *  not only in the highlight. */
export const FolderOpen = () => (
  <Svg>
    <path d="M6 14l1.45-2.9A2 2 0 0 1 9.24 10H22a1 1 0 0 1 .95 1.32l-2.35 7A2 2 0 0 1 18.7 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h5a2 2 0 0 1 2 2v2" />
  </Svg>
);

/** The bin. Delete has to be a control somebody can see and hit, not a word in
 *  a row of words. */
export const Trash = () => (
  <Svg>
    <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M10 11v6M14 11v6" />
  </Svg>
);

// Lucide "signpost": an old address pointing somewhere else. Used by
// Website → Pages → Redirects.
export const Signpost = () => (
  <Svg>
    <path d="M12 3v3" />
    <path d="M12 13v8" />
    <path d="M18 6H7l-3 3.5L7 13h11a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1z" />
  </Svg>
);

// Lucide "unlink": a chain with a break in it. The Broken links report, which
// is the one place in the admin where a link NOT working is the subject.
export const Unlink = () => (
  <Svg>
    <path d="m18.84 12.25 1.72-1.71a4.95 4.95 0 0 0-7-7l-1.71 1.72" />
    <path d="m5.17 11.75-1.71 1.71a4.95 4.95 0 0 0 7 7l1.71-1.71" />
    <path d="m2 2 20 20" />
  </Svg>
);

// Lucide "panel-bottom": a page with a band across its foot. Website → Footer.
export const PanelBottom = () => (
  <Svg>
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <path d="M3 15h18" />
  </Svg>
);

// The public site's top menu — the hamburger the site's own header draws below
// `md`, so the button and the thing it edits look like each other.
export const Menu = () => (
  <Svg>
    <path d="M4 6h16" />
    <path d="M4 12h16" />
    <path d="M4 18h16" />
  </Svg>
);

// ── The Files library's preview tile ──────────────────────────────────────────
//
// A file that is not a picture stands where a picture's thumbnail stands, so the
// tile has to say what the file IS from the drawing; the extension as grey text
// on a wash would be a label on nothing.
//
// 🛑 NOT brand marks. An Acrobat or Excel logo is a block of vendor colour in a
// greyscale list, and it dates the day the vendor redraws it. These stay in the
// same Lucide language as the set above — a grid, lines of text, a letterform —
// at 20px, because here the glyph carries the row rather than trailing a word.

function FileGlyph({ children }: { children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      {children}
    </svg>
  );
}

/** The drawing for a kind. The extension still sits under it: "DOC" and "DOCX"
 *  are the same drawing and not the same file. */
export function FileKindGlyph({ kind }: { kind: FileKind }) {
  switch (kind) {
    // Lucide "file-spreadsheet": cells.
    case "spreadsheet":
      return (
        <FileGlyph>
          <path d="M8 13h2M14 13h2M8 17h2M14 17h2" />
        </FileGlyph>
      );
    // Lucide "file-type": the letterform of something TYPED, as against the
    // fixed page a PDF is.
    case "document":
      return (
        <FileGlyph>
          <path d="M9 14v-1h6v1M12 13v5M11 18h2" />
        </FileGlyph>
      );
    // Lucide "file-text": lines on a page.
    case "pdf":
      return (
        <FileGlyph>
          <path d="M16 13H8M16 17H8M10 9H8" />
        </FileGlyph>
      );
    // Lucide "file-image". Files itself shows the picture, so this is what a
    // caller with no room for a thumbnail gets rather than a blank file.
    case "image":
      return (
        <FileGlyph>
          <circle cx="10" cy="12" r="2" />
          <path d="m20 17-1.09-1.09a2 2 0 0 0-2.82 0L10 22" />
        </FileGlyph>
      );
    // Lucide "file": no promise about what is inside, because there is none.
    default:
      return <FileGlyph>{null}</FileGlyph>;
  }
}

/** The folder, at the size the file glyphs use — for the tile a folder ROW
 *  draws in the file list, where the drawing carries the row. */
export const FolderGlyph = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
    <path d="M4 20a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2z" />
  </svg>
);

// Lucide "grip-vertical": the drag handle on a reorderable row. Six dots is the
// convention every list in every other product uses for "pick this up", which
// is exactly why it needs no words beside it (docs/copy-style.md: conventions
// are free). Dots rather than strokes, so it reads as a texture to grab and not
// as a menu — `Menu` above is three lines and means something else.
export const GripVertical = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="none" aria-hidden className="shrink-0">
    <circle cx="9" cy="6" r="1.4" />
    <circle cx="9" cy="12" r="1.4" />
    <circle cx="9" cy="18" r="1.4" />
    <circle cx="15" cy="6" r="1.4" />
    <circle cx="15" cy="12" r="1.4" />
    <circle cx="15" cy="18" r="1.4" />
  </svg>
);

// Lucide "ellipsis": a list row's menu of what the row can do (Website → Pages).
export const MoreHorizontal = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" stroke="none" aria-hidden className="shrink-0">
    <circle cx="5" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="19" cy="12" r="1.8" />
  </svg>
);

// Lucide "chevron-right": a folded row of a tree (Website → Pages). Turned a
// quarter by its button when the row is open.
export const ChevronRight = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
    <path d="m9 18 6-6-6-6" />
  </svg>
);
