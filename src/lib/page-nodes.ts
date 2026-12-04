import { UUID_RE } from "./ids.js";
import { FIGURE_KINDS, type FigureKind } from "./page-body.js";

/**
 * 🛑 THE ATTRIBUTE THAT NAMES WHICH FILES A LIST SHOWS: a FOLDER UUID.
 *
 * By id and not by name, for the reason `data-page-id` exists: storing the name
 * would mean renaming "Policies" on the Files screen silently empties every
 * page that lists it.
 *
 * Read and written through this ONE constant on the editor side
 * (`admin/page-nodes.tsx` parses and renders it), so a future swap is a line
 * rather than a search through three files that each half-know the name.
 */
export const DOCUMENTS_KEY = "data-folder";

/**
 * Where a stored picture is served from — the same address as `imageUrl` in
 * `services/site-media.ts`, verified there rather than recalled, but spelled
 * out here because `lib/` cannot import a service.
 */
export const imageSrc = (id: string): string => `/api/website/image/${id}`;

/**
 * Somewhere on this site a link — or a button — can point.
 *
 * `pageId` is set only for an EDITABLE page: those can move, so the link
 * carries the id and the renderer keeps the address correct. A developer page
 * has no record and a fixed address, so a plain href is the whole truth about
 * it.
 *
 * In `lib/` because BOTH the toolbar (RichText.tsx) and a node view
 * (page-nodes.tsx) offer this choice, and the node views are imported by the
 * toolbar's own module — defining it in either one would make the other import
 * its importer.
 */
export type LinkablePage = { id: string; heading: string; slug: string; pageId?: string };

/**
 * Reading the editor's inserted nodes back out of a stored body.
 *
 * `page-body.ts` cuts the body at the placeholders that become COMPONENTS. This
 * is the other half: the nodes that stay HTML but still need something looked
 * up before the page is served — a picture's description, and which live
 * figures the prose quotes so the page counts only what it asks for.
 *
 * Pure and client-safe. One side of every test here is real stored markup.
 */

/**
 * A picture the editor placed, as opposed to one that came from anywhere else.
 *
 * The two halves are deliberately separate. OURS matches the ADDRESS, whatever
 * follows it, so an image node saved before anybody chose a picture — `src` ends
 * at the slash — is still recognised as ours and can be dropped. UUID_RE then says
 * whether the id is real. Matching only the uuid would let the empty one slip
 * through both tests and reach the page as a broken image.
 */
const OURS = /\/api\/website\/image\/([^"'\s>]*)/;
const IMG_TAG = /<img\b[^>]*>/g;
const FIGURE = /<figure\b[^>]*>[\s\S]*?<\/figure>/g;

/** Every image id this body names, deduped, so the page asks the database once. */
export function imageIdsInBody(html: string): string[] {
  return [...new Set([...html.matchAll(new RegExp(OURS, "g"))].map((m) => m[1]!).filter((id) => UUID_RE.test(id)))];
}

/** null when the picture is not one of ours; "" when it is ours and unset. */
const ourImageId = (markup: string): string | null => OURS.exec(markup)?.[1] ?? null;

/** Every live figure this body quotes, so a page of plain prose counts nothing. */
export function figureKindsInBody(html: string): FigureKind[] {
  const found = [...html.matchAll(/<span\b[^>]*\bdata-figure="([^"]*)"/g)].map((m) => m[1]!);
  return FIGURE_KINDS.filter((k) => found.includes(k));
}

/**
 * Fill each picture's description from the image record, and DROP a picture
 * that is no longer in the library.
 *
 * 🛑 THE DESCRIPTION LIVES WITH THE IMAGE, not with the page. That is what stops
 * re-using a picture from shipping it undescribed: the body carries `alt=""`
 * unless the page deliberately overrode it, and the record's own description
 * fills the blank here, at render time — so correcting it once corrects every
 * page that shows it.
 *
 * A missing row means the picture was deleted since the page was written (a
 * restored old version can name one). The whole `<figure>` goes: an <img> whose
 * file is gone is a broken image on a live page, and its caption without it is
 * a caption about nothing.
 */
export function withImageAlts(html: string, alts: Map<string, string | null>): string {
  const known = (markup: string): boolean => {
    const id = ourImageId(markup);
    return id !== null && alts.has(id);
  };
  const dropped = html.replace(FIGURE, (figure) => (ourImageId(figure) !== null && !known(figure) ? "" : figure));
  return dropped.replace(IMG_TAG, (tag) => {
    const id = ourImageId(tag);
    // Not ours at all — a picture pasted from elsewhere. Leave it alone.
    if (id === null) return tag;
    // Ours, and no longer in the library, or never chosen. A bare <img> the
    // sanitiser let through rather than one inside a figure; same rule.
    if (!alts.has(id)) return "";
    const own = /\balt="([^"]*)"/.exec(tag)?.[1] ?? "";
    if (own) return tag;
    const fallback = alts.get(id) ?? "";
    if (!fallback) return tag;
    // Escaped: an alt is an attribute value, and a description with a quote in
    // it would otherwise end the attribute and inject markup.
    const value = fallback.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    return /\balt="/.test(tag) ? tag.replace(/\balt="[^"]*"/, `alt="${value}"`) : tag.replace(/<img\b/, `<img alt="${value}"`);
  });
}
