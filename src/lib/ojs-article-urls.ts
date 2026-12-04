// The OJS journal's article addresses, which outlive OJS: search engines,
// Google Scholar and readers' bookmarks hold about 1,400 of them. Each goes to
// its own Harbour article (services/ojs-article-redirect.ts), found by the OJS
// submission id Harbour holds as `journal_articles.source_ref` ("ojs:sub:<id>").
// Pure + client-safe (its one import, lib/joint-reviews.ts, is pure too).
//
// What OJS served, with `/index.php` in front or not:
//   /ea/article/view/<id>                 the article's page
//   /ea/article/view/<id>/<galley>        a galley's viewer page
//   /ea/article/download/<id>/<galley>    a galley's file (some add /<file>)
//
// 🛑 ONLY THESE SHAPES MATCH, and only with a numeric id of at most nine
// digits. Anything else under /ea (an OJS custom url path, a malformed id)
// is not matched here and falls through to the section-level map in
// lib/redirects.ts, which sends it to /journal.
import { KEPT_OJS_BY_RETIRED_OJS } from "./joint-reviews.js";

const OJS_ARTICLE = /^\/(?:index\.php\/)?ea\/article\/(view|download)\/(\d{1,9})(?:\/[^/]+){0,2}$/;

export type OjsArticleAddress = { ojsId: number; download: boolean };

/** The OJS submission id an old article address names, and whether it asked
 *  for a file (`download`) rather than a page. Null for any other address.
 *  Trailing slashes are ignored, as in `resolveRedirect`. */
export function parseOjsArticleAddress(pathname: string): OjsArticleAddress | null {
  const path = pathname.replace(/\/+$/, "");
  const m = OJS_ARTICLE.exec(path);
  if (!m) return null;
  return { ojsId: Number(m[2]), download: m[1] === "download" };
}

/** The OJS submission id a `journal_articles.source_ref` holds ("ojs:sub:<id>"),
 *  or null for any other value, an empty id or zero. */
export function ojsSubmissionId(sourceRef: string | null | undefined): number | null {
  const m = /^ojs:sub:(\d{1,9})$/.exec(sourceRef ?? "");
  const id = m ? Number(m[1]) : 0;
  return id > 0 ? id : null;
}

/**
 * OJS submissions retired when two records of one article were merged into
 * one (the joint-review merge): retired OJS submission id → the OJS submission
 * id of the record kept. A retired id's address then reaches the kept article.
 * The list itself is lib/joint-reviews.ts (`KEPT_OJS_BY_RETIRED_OJS`).
 */
export const RETIRED_OJS_SUBMISSIONS: Readonly<Record<number, number>> = Object.fromEntries(KEPT_OJS_BY_RETIRED_OJS);
