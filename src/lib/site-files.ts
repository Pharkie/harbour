// ONE LIBRARY, and the vocabulary both ends of it need.
//
// Pure and client-safe (no db, no env, no service): the admin bundle imports
// this directly and the service imports the same module, so the kind a file is
// filed under on screen and the kind the API filters by cannot drift
// (docs/conventions.md, "Shared vocabulary lives in client-safe lib/").
//
// An image is a kind of FILE. Finder has no images tab, and neither does this —
// `contentType` is the discriminator and pictures simply get extra handling.

import { DOCUMENT_ACCEPT, DOCUMENT_LIMIT_TEXT, DOCUMENT_TYPES, IMAGE_ACCEPT, IMAGE_LIMIT_TEXT, isUuid } from "./site-blocks.js";

/** The five buckets the type filter offers. Derived from the mime type, never
 *  stored: a stored kind is one more thing that can be wrong about its file. */
export const FILE_KINDS = ["image", "pdf", "spreadsheet", "document", "other"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const FILE_KIND_LABELS: Record<FileKind, string> = {
  image: "Images",
  pdf: "PDFs",
  spreadsheet: "Spreadsheets",
  document: "Word documents",
  other: "Other",
};

/**
 * The mime types that are NOT images, mapped to their bucket. Read off
 * `DOCUMENT_TYPES` in site-blocks.ts — the list of what the Society actually
 * publishes — rather than guessed at: adding a type there without adding it
 * here files it under "Other", which is wrong but harmless, and the unit test
 * holds the two together.
 */
const KIND_BY_MIME: Record<string, FileKind> = {
  "application/pdf": "pdf",
  "application/msword": "document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
  "application/vnd.ms-excel": "spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
  "text/csv": "spreadsheet",
};

/**
 * The extensions each bucket accepts, DERIVED from the same lists the upload
 * enforces (IMAGE_ACCEPT, DOCUMENT_TYPES) — so the filter can name them and a
 * newly permitted type appears in its label with no second edit. "Other" is
 * the defensive bucket for a mime nothing maps; it accepts nothing by name.
 */
export const FILE_KIND_EXTENSIONS: Record<FileKind, string[]> = {
  image: IMAGE_ACCEPT.split(","),
  pdf: [],
  spreadsheet: [],
  document: [],
  other: [],
};
for (const [mime, ext] of Object.entries(DOCUMENT_TYPES)) {
  FILE_KIND_EXTENSIONS[KIND_BY_MIME[mime] ?? "other"].push(`.${ext}`);
}

/** "Images .jpg .jpeg .png" — the label with what counts, spelt out. */
export const fileKindLabel = (kind: FileKind): string => {
  const exts = FILE_KIND_EXTENSIONS[kind];
  return exts.length ? `${FILE_KIND_LABELS[kind]} ${exts.join(" ")}` : FILE_KIND_LABELS[kind];
};

export function fileKind(contentType: string): FileKind {
  if (contentType.startsWith("image/")) return "image";
  return KIND_BY_MIME[contentType] ?? "other";
}

/** `image/*` is a picture — the one branch the upload path and the thumbnail
 *  both turn on, named once so neither re-tests the prefix by hand. */
export const isPictureType = (contentType: string): boolean => contentType.startsWith("image/");

/** One upload button, so it offers everything the one library takes. Composed
 *  from the two lists rather than restated, so adding a format in one place is
 *  enough. */
export const FILE_ACCEPT = `${IMAGE_ACCEPT},${DOCUMENT_ACCEPT}`;
export const FILE_LIMIT_TEXT = `${IMAGE_LIMIT_TEXT} · ${DOCUMENT_LIMIT_TEXT}`;

/** What the row shows in a size column. */
export const fileSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** The shape both the API and the admin pass around. */
export type SiteFileRow = {
  id: string;
  url: string;
  folderId: string | null;
  /** Carried on the row so a list can show it without a second fetch. Null is
   *  unfiled. */
  folderName: string | null;
  title: string;
  filename: string;
  originalFilename: string | null;
  contentType: string;
  kind: FileKind;
  /** The extension, upper-cased on screen: "PDF", "XLSX". */
  format: string;
  sizeBytes: number;
  alt: string | null;
  width: number | null;
  height: number | null;
  year: number | null;
  sortOrder: number;
  createdAt: string;
  /** Page addresses this file appears on, draft or published. Empty means
   *  nothing links to it — which is the flag the Files screen shows. */
  usedOn: string[];
  /** This file's cover picture, resolved, or null when it has none.
   *
   *  🛑 NULL IS THE NORMAL STATE, not an error and not a missing value. Most
   *  files here are policies and forms that will never have a cover, so
   *  everything that renders a file has to read correctly without one. Only
   *  the newsletter back issues carry one today.
   *
   *  Resolved on the row rather than fetched per file, the same way
   *  `folderName` is, so a list of 26 issues is one extra query and not 26. */
  cover: SiteFileCover | null;
};

/** A cover as everything that renders one needs it: enough to draw the image
 *  and nothing more. Deliberately not the whole file — a cover is being used as
 *  a picture here, not managed as a file. */
export type SiteFileCover = {
  id: string;
  url: string;
  /** The picture's own alt text. A cover with none is decorative beside the
   *  title it sits next to, which is the honest reading: the title already says
   *  which issue this is. */
  alt: string | null;
  width: number | null;
  height: number | null;
};

export type SiteFolderRow = {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  fileCount: number;
  /** Set here, or on a folder above this one. The admin needs both facts —
   *  which folder carries the switch, and whether this one is covered — so a
   *  subfolder can say it is protected without offering a toggle that would do
   *  nothing. `membersOnly` is the switch; `membersOnlyInherited` is the state
   *  it arrives in from a parent. */
  membersOnly: boolean;
  membersOnlyInherited: boolean;
  /** A folder the system relies on: it cannot be renamed, moved or deleted. */
  system: boolean;
};

/** Free-text match, over the two strings somebody would actually type: what the
 *  Society calls the file, and what the file is called. */
export function matchesFileQuery(file: Pick<SiteFileRow, "title" | "filename" | "originalFilename">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${file.title} ${file.filename} ${file.originalFilename ?? ""}`.toLowerCase().includes(needle);
}

/** A file's name on a public documents list: its year first, so a folder of
 *  accounts reads down the years. A title that already opens with its year
 *  ("2019 <short name> Accounts", how the library names its files) is left alone, or
 *  the list would say the year twice. */
export function documentListLabel(file: { title: string; year: number | null }): string {
  if (!file.year) return file.title;
  return new RegExp(`^${file.year}\\b`).test(file.title.trim()) ? file.title : `${file.year} ${file.title}`;
}

export const FILE_SORTS = ["name", "newest", "oldest", "largest", "year"] as const;
export type FileSort = (typeof FILE_SORTS)[number];

export const FILE_SORT_LABELS: Record<FileSort, string> = {
  name: "Name",
  newest: "Newest first",
  oldest: "Oldest first",
  largest: "Largest first",
  year: "Year",
};

const byName = (a: SiteFileRow, b: SiteFileRow): number => a.title.localeCompare(b.title, "en-GB");

/**
 * Sort a list of files. Returns a NEW array — the caller's list is usually
 * React state.
 *
 * "year" puts the ones that HAVE a year first and newest, because the only
 * things that carry one are the annual accounts and the one anybody wants is
 * this year's. Everything else falls back to the name, so a mixed folder still
 * reads sensibly instead of collapsing into an arbitrary order.
 */
export function sortFiles(files: SiteFileRow[], sort: FileSort): SiteFileRow[] {
  const out = [...files];
  switch (sort) {
    case "newest":
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || byName(a, b));
    case "oldest":
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || byName(a, b));
    case "largest":
      return out.sort((a, b) => b.sizeBytes - a.sizeBytes || byName(a, b));
    case "year":
      return out.sort((a, b) => (b.year ?? -Infinity) - (a.year ?? -Infinity) || byName(a, b));
    default:
      // By NAME, not by upload date. A library is something you look things up
      // in, and newest-first only helps for the few minutes after an upload.
      return out.sort(byName);
  }
}

/**
 * 🛑 EVERY FILE THIS PAGE USES. A page is one piece of HTML, in which a picture
 * is an `<img src="/api/website/image/<uuid>">` and a PDF is an href: no uuid
 * field for a scan to read.
 *
 * Getting this wrong is not a cosmetic miss. Under-matching means the delete
 * guard stops guarding and a live page loses its picture; it also means the
 * "used on no page" flag invites somebody to delete files that are on the site.
 *
 * So it runs against the RAW JSON of the stored content rather than against a
 * named field. The URL is a literal string wherever it sits — the `body`, one
 * of the named `fields` — and JSON escaping leaves it alone, so this keeps
 * working whatever shape the body lands in.
 *
 * `image` and `document` are the two live serving routes; `file` is matched too
 * so a later rename of those cannot silently un-guard deletion.
 */
const MEDIA_URL = /\/api\/website\/(?:image|document|file)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

export function mediaIdsOnPage(content: unknown): Set<string> {
  const found = new Set<string>();
  for (const m of JSON.stringify(content ?? "").matchAll(MEDIA_URL)) found.add(m[1]!.toLowerCase());
  return found;
}

/** One file, one page. The delete guard's question. */
export function pageUsesMedia(content: unknown, mediaId: string): boolean {
  if (!isUuid(mediaId)) return false;
  return mediaIdsOnPage(content).has(mediaId.toLowerCase());
}

/**
 * 🛑 HOW LONG A LIBRARY FILE MAY BE CACHED. Any file's access can change
 * (a folder made members only, a file moved into one) while its address
 * stays the same, so no file is cached long: a public one for five minutes,
 * which is as long as a gate change takes to bite, and a members-only one
 * not at all, so a shared cache never keeps it and the next lapsed reader is
 * asked again. The card that changes a folder's access says the five minutes
 * (services/agent-website-files.ts).
 */
export const PUBLIC_FILE_CACHE_SECONDS = 300;
export const fileCacheControl = (membersOnly: boolean): string => (membersOnly ? "private, no-store" : `public, max-age=${PUBLIC_FILE_CACHE_SECONDS}`);
