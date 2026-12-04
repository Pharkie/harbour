import { createHash } from "node:crypto";

// A self-contained HTML preview of a journal article, for the editor's live
// preview pane (mirrors the email composer's preview). Pure + standalone: it
// inlines the article-reader typography so it renders faithfully inside an
// iframe srcDoc with no app CSS. The body is shown in a sandboxed iframe (no
// scripts), so raw bodyHtml can't execute.

export type ArticlePreviewInput = {
  title: string;
  subtitle?: string | null;
  abstract?: string | null;
  bodyHtml?: string | null;
  byline?: string | null;
  reviewedWork?: { title: string; authors?: string | null } | null;
};

/**
 * The preview's typography, one `<style>` element's exact text.
 *
 * 🛑 A srcdoc frame INHERITS THE ADMIN PAGE'S CSP, and that policy's
 * `style-src` is a list of build-time hashes with no `'unsafe-inline'`. So in
 * production this element is refused unless its hash is in the admin page's
 * policy, and the preview renders as bare browser defaults: Times on white,
 * nothing like the reading page it previews. `src/pages/admin/[...path].astro`
 * adds `ARTICLE_PREVIEW_STYLE_HASH`, which is computed from these bytes, so an
 * edit here moves both together. The dev server sends no `style-src`, which is
 * why only the production build ever showed it.
 *
 * The faces are the site's own files at /fonts (Lora and Source Sans 3 from the site overlay, site/sea/public/fonts), named here because a
 * frame's document has its own font set: the admin page's @font-face rules do
 * not reach it. The frame is same-origin (allow-same-origin), so the fetch is
 * an ordinary one. Latin only: a preview of a draft does not need the
 * extended set the reading page carries.
 */
const PREVIEW_CSS = `
  @font-face { font-family: "Lora"; font-style: normal; font-weight: 400 600; font-display: swap; src: url("/fonts/lora-latin-wght-normal.woff2") format("woff2-variations"); }
  @font-face { font-family: "Lora"; font-style: italic; font-weight: 400 600; font-display: swap; src: url("/fonts/lora-latin-wght-italic.woff2") format("woff2-variations"); }
  @font-face { font-family: "Source Sans 3"; font-style: normal; font-weight: 300 600; font-display: swap; src: url("/fonts/source-sans-3-latin-wght-normal.woff2") format("woff2-variations"); }
  @font-face { font-family: "Source Sans 3"; font-style: italic; font-weight: 300 600; font-display: swap; src: url("/fonts/source-sans-3-latin-wght-italic.woff2") format("woff2-variations"); }
  :root {
    --fg: #16120f; --muted: #3b3630; --subtle: #706861; --primary: #1c7073;
    --border: #e2dbd5; --bg: #f7f6f4; --surface: #f1eae2;
    --serif: "Lora", Georgia, "Times New Roman", serif;
    --sans: "Source Sans 3", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--fg); }
  .wrap { max-width: 720px; margin: 0 auto; padding: 40px 28px 64px; }
  h1 { font-family: var(--serif); font-weight: 400; font-size: 36px; line-height: 1.12; letter-spacing: -0.015em; margin: 0; }
  .subtitle { font-family: var(--serif); font-style: italic; font-size: 18px; line-height: 1.45; color: var(--muted); margin: 14px 0 0; }
  .byline { font-family: var(--serif); font-size: 16px; color: var(--fg); margin: 16px 0 0; }
  .reviewed { font-family: var(--serif); font-size: 15px; color: var(--muted); margin: 14px 0 0; }
  .reviewed-label { font-family: var(--sans); font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; color: var(--subtle); margin-right: 6px; }
  .abstract { margin: 28px 0 0; padding: 18px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
  .abstract-label { font-family: var(--sans); font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; color: var(--subtle); }
  .abstract p { font-family: var(--serif); font-size: 16px; line-height: 1.6; color: var(--fg); margin: 8px 0 0; }
  .empty { font-family: var(--serif); font-style: italic; color: var(--subtle); margin-top: 32px; }
  /* Mirrors .article-body in global.css so pasted HTML reads as it will live. */
  .article-body { margin-top: 32px; }
  .article-body h2 { font-family: var(--serif); font-weight: 500; font-size: 26px; margin-top: 2.5rem; }
  .article-body h3 { font-family: var(--serif); font-weight: 500; font-size: 20px; margin-top: 1.5rem; }
  .article-body p { font-family: var(--sans); font-size: 18px; line-height: 1.65; margin-top: 0.875rem; color: var(--fg); }
  .article-body em { font-style: italic; }
  .article-body a { color: var(--primary); }
  .article-body blockquote { margin: 2rem 0; padding: 1.25rem 0; border-top: 3px solid var(--fg); border-bottom: 1px solid var(--border); font-family: var(--serif); font-style: italic; font-size: 26px; line-height: 1.3; }
  .article-body ul, .article-body ol { font-family: var(--sans); font-size: 18px; line-height: 1.6; padding-left: 1.4rem; margin-top: 0.875rem; }
  .article-body img { max-width: 100%; height: auto; }
`;

/** The CSP hash of `PREVIEW_CSS`, for the page that frames the preview. */
export const ARTICLE_PREVIEW_STYLE_HASH: `sha256-${string}` = `sha256-${createHash("sha256").update(PREVIEW_CSS, "utf8").digest("base64")}`;

const esc = (s: string | null | undefined): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Full HTML document (string) for the live preview iframe. Pure. */
export function articlePreviewHtml(i: ArticlePreviewInput): string {
  const title = i.title?.trim() || "Untitled article";
  const subtitle = i.subtitle?.trim()
    ? `<p class="subtitle">${esc(i.subtitle)}</p>`
    : "";
  const byline = i.byline?.trim() ? `<p class="byline">${esc(i.byline)}</p>` : "";
  const reviewed = i.reviewedWork?.title?.trim()
    ? `<p class="reviewed"><span class="reviewed-label">Reviewed work</span> ${esc(i.reviewedWork.title)}${i.reviewedWork.authors ? ` — ${esc(i.reviewedWork.authors)}` : ""}</p>`
    : "";
  const abstract = i.abstract?.trim()
    ? `<div class="abstract"><div class="abstract-label">Abstract</div><p>${esc(i.abstract)}</p></div>`
    : "";
  // Raw, already-clean HTML from the editor; the sandboxed iframe stops any
  // stray script from running.
  const body = i.bodyHtml?.trim()
    ? `<div class="article-body">${i.bodyHtml}</div>`
    // 🛑 IT NAMES THE ACTION, NOT THE PANEL. The panel's heading differs
    // between an empty article and a correction, and the preview is pure and
    // knows nothing about renditions, so it cannot pick between the labels;
    // saying what to do is true under both and stays true if either is
    // renamed.
    : `<p class="empty">No text yet. Add the article's PDF and it will be built from that.</p>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${PREVIEW_CSS}</style></head>
<body><div class="wrap">
  <h1>${esc(title)}</h1>
  ${subtitle}
  ${byline}
  ${reviewed}
  ${abstract}
  ${body}
</div></body></html>`;
}
