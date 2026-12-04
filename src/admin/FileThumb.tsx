import { FileKindGlyph, FolderGlyph } from "./icons";
import type { FileKind } from "../lib/site-files";

/**
 * WHAT A FILE LOOKS LIKE, IN ONE SQUARE — the picture itself when there is one,
 * the kind-of-file glyph plus its extension when there is not.
 *
 * 🛑 ONE RENDERING, USED EVERYWHERE A FILE IS LISTED: the Files manager and
 * every image PICKER — the page editor's, the event promo image, a speaker's
 * headshot — call this rather than drawing their own, so a picture is chosen
 * by sight rather than from its filename, dimensions and size.
 *
 * `lazy`, because a library of two hundred pictures is two hundred full-size
 * requests on one screen otherwise.
 */
export function FileThumb({
  url,
  alt,
  kind,
  format,
  size = "table",
}: {
  url: string | null;
  alt?: string | null;
  kind: FileKind;
  /** The extension, for the non-image square: the glyph tells a spreadsheet
   *  from a Word document from a PDF; the extension under it tells DOC from
   *  DOCX, which no drawing can. */
  format?: string;
  /** `table` is the Files manager's 48px square; `row` is the 40px one that
   *  fits a picker's option without making the list scroll twice as far. */
  size?: "table" | "row";
}) {
  const box = size === "table" ? "h-12 w-12" : "h-10 w-10";
  if (kind === "image" && url) return <img src={url} alt={alt ?? ""} loading="lazy" className={`${box} bg-accent object-contain`} />;
  return (
    // The same square as the thumbnail, so a list of mixed files reads as one
    // column rather than two weights.
    <span className={`${box} flex flex-col items-center justify-center gap-1 bg-accent text-foreground-subtle`}>
      <FileKindGlyph kind={kind} />
      {format && <span className="mono text-kicker uppercase leading-none tracking-[0.1em]">{format}</span>}
    </span>
  );
}

/**
 * A FOLDER's tile, in the same square. The file list draws its subfolders above
 * its files, and folders drawn in a different shape from the files under them
 * would read as a second list stacked on the first rather than as one place
 * with things in it.
 */
export function FolderThumb() {
  return (
    <span className="flex h-12 w-12 items-center justify-center bg-accent text-foreground-subtle">
      <FolderGlyph />
    </span>
  );
}
