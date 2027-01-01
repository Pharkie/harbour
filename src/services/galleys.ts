import { and, asc, eq, lte } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleGalleys, journalArticles } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { UUID_RE } from "../lib/ids.js";
import { roleCan } from "../lib/capabilities.js";
import { sanitizeArticleHtml } from "../lib/html-sanitize.js";
import { deleteObject, putObject, putObjectOnce, type PutResult } from "./storage.js";

// Article galleys (PDF / JATS / HTML renditions). One galley per format per
// article (re-upload replaces). Bytes go to object storage; the row holds the key.

export type GalleyFormat = "pdf" | "jats" | "html";
/**
 * Where the current bytes came from. `generated` is the pipeline or a rebuild;
 * `uploaded` is the office overriding it by hand. See the 0182 migration.
 */
export type GalleyProvenance = "generated" | "uploaded";
export type Galley = {
  id: string;
  format: GalleyFormat;
  mime: string;
  label: string | null;
  sizeBytes: number | null;
  provenance: GalleyProvenance;
  /** ISO date, or null where the row predates the column. */
  provenanceAt: string | null;
};

const EXT: Record<GalleyFormat, string> = { pdf: "pdf", jats: "xml", html: "html" };
const MIME: Record<GalleyFormat, string> = { pdf: "application/pdf", jats: "application/xml", html: "text/html" };
const LABEL: Record<GalleyFormat, string> = { pdf: "PDF", jats: "JATS XML", html: "Full text (HTML)" };

export async function listGalleys(articleId: string): Promise<Galley[]> {
  const rows = await db
    .select()
    .from(articleGalleys)
    .where(eq(articleGalleys.articleId, articleId))
    .orderBy(asc(articleGalleys.position), asc(articleGalleys.format));
  return rows.map((g) => ({
    id: g.id,
    format: g.format,
    mime: g.mime,
    label: g.label,
    sizeBytes: g.sizeBytes,
    provenance: g.provenance,
    provenanceAt: g.provenanceAt?.toISOString() ?? null,
  }));
}

/**
 * Write a rendition's bytes and record where they came from.
 *
 * 🛑 `provenance` IS REQUIRED, and deliberately has no default. This one
 * function serves both a rebuild (which generates) and the office's override
 * (which does not), and the difference between them is the whole of stage 3 —
 * so the compiler asks every call site rather than a default answering for it.
 */
export async function uploadGalley(
  actor: Actor,
  articleId: string,
  format: GalleyFormat,
  bytes: Uint8Array,
  provenance: GalleyProvenance,
  mime?: string,
  /** `once`: one try, and say whether a failure was a definite one. */
  opts: { once?: boolean } = {},
): Promise<{ ok: boolean; reason?: string; refused?: boolean }> {
  assertSection(actor, "journal", "write");
  const [art] = await db.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.id, articleId)).limit(1);
  if (!art) return { ok: false, reason: "not_found" };
  const key = `journal/${articleId}/${format}.${EXT[format]}`;
  const ct = mime || MIME[format];
  const sent: PutResult = opts.once ? await putObjectOnce(key, bytes, ct) : (await putObject(key, bytes, ct)) ? "stored" : "unclear";
  if (sent !== "stored") return { ok: false, reason: "storage", refused: sent === "refused" };
  const stamp = { provenance, provenanceAt: new Date() };
  const [existing] = await db
    .select({ id: articleGalleys.id })
    .from(articleGalleys)
    .where(and(eq(articleGalleys.articleId, articleId), eq(articleGalleys.format, format)))
    .limit(1);
  if (existing) {
    await db
      .update(articleGalleys)
      .set({ fileKey: key, mime: ct, sizeBytes: bytes.length, ...stamp })
      .where(eq(articleGalleys.id, existing.id));
  } else {
    await db
      .insert(articleGalleys)
      .values({ articleId, format, fileKey: key, mime: ct, label: LABEL[format], sizeBytes: bytes.length, ...stamp });
  }
  return { ok: true };
}

/**
 * The office replaces the full text by hand, overriding what the PDF derives.
 *
 * 🛑 IT WRITES `body_html` TOO, AND THAT IS THE POINT. The reader reads
 * `journal_articles.body_html` — the HTML galley is a download. Writing only
 * the galley row would be an override nobody could see: the office uploads a
 * corrected full text, the article page goes on showing the mangled one, and
 * the screen says "uploaded". The issue importer already treats the HTML galley
 * as the source of the body (`journal-import.ts`, `sanitizeArticleHtml` over
 * the same bytes) and this is the same act on one article.
 *
 * 🛑 AND THE SANITISED HTML IS WHAT GETS STORED, NOT THE FILE AS UPLOADED.
 * Two reasons:
 *
 *  1. `api/journal/galley/[id]` serves an html galley **inline**, with
 *     `content-type: text/html`, from Harbour's own origin. Keeping the raw
 *     bytes would leave the route's sandboxed CSP as the only thing between a
 *     `<script>` in an uploaded file and that origin, for anyone who opens the
 *     rendition. `body_html` is a sink too (`set:html` on the public page).
 *
 *  2. The rendition and the body are meant to be the same document. Storing a
 *     file that differs from the text the article serves would be, in one
 *     article, exactly the drift the one-control rule exists to prevent.
 */
export async function overrideHtmlGalley(
  actor: Actor,
  articleId: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; reason?: string }> {
  assertSection(actor, "journal", "write");
  const clean = sanitizeArticleHtml(new TextDecoder().decode(bytes));
  // An upload that sanitises down to nothing would blank the article's text
  // while reporting success. Refuse it: an empty full text is never the
  // correction somebody meant to make.
  if (!clean?.trim()) {
    throw new ServiceError("invalid", "There is no readable text in that file once scripts and styling are stripped, so it would empty the article.");
  }
  const res = await uploadGalley(actor, articleId, "html", new TextEncoder().encode(clean), "uploaded", "text/html");
  if (!res.ok) return res;
  await db.update(journalArticles).set({ bodyHtml: clean }).where(eq(journalArticles.id, articleId));
  return { ok: true };
}

/** A galley + its article's access/slug — for the gated download endpoint.
 *
 * 🛑 PUBLISHED ARTICLES ONLY, unless the reader is journal staff (who preview
 * before publishing). The article page applies the same rule
 * (`articleIsPublic` in services/journal.ts); without it here, an article taken
 * back to draft, or scheduled, keeps serving its files at an old address. */
export async function getGalleyForDownload(
  galleyId: string,
  actor: Actor,
): Promise<{ fileKey: string; mime: string; format: GalleyFormat; access: "open" | "paywall"; slug: string; articleId: string; issueId: string | null; published: boolean } | null> {
  if (!UUID_RE.test(galleyId)) return null; // junk URL, not a Postgres cast error
  const [row] = await db
    .select({
      fileKey: articleGalleys.fileKey,
      mime: articleGalleys.mime,
      format: articleGalleys.format,
      access: journalArticles.access,
      slug: journalArticles.slug,
      articleId: journalArticles.id,
      issueId: journalArticles.issueId,
      publishedAt: journalArticles.publishedAt,
    })
    .from(articleGalleys)
    .innerJoin(journalArticles, eq(journalArticles.id, articleGalleys.articleId))
    .where(
      and(
        eq(articleGalleys.id, galleyId),
        // The same rule as `articleIsPublic` (services/journal.ts), written out
        // because journal.ts imports this file.
        roleCan(actor, "journal", "read") ? undefined : lte(journalArticles.publishedAt, new Date()),
      ),
    )
    .limit(1);
  if (!row) return null;
  const { publishedAt, ...rest } = row;
  return { ...rest, published: publishedAt != null && publishedAt <= new Date() };
}

export async function deleteGalley(actor: Actor, galleyId: string): Promise<void> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(galleyId)) return;
  const [g] = await db.select().from(articleGalleys).where(eq(articleGalleys.id, galleyId)).limit(1);
  if (!g) return;
  await deleteObject(g.fileKey);
  await db.delete(articleGalleys).where(eq(articleGalleys.id, galleyId));
}
