// The noticeboard back-import's rules: the in/out rule, a page's address, and
// how a post's HTML becomes a Harbour page body. Pure, so the importer, the seed
// and the tests share it. WHICH posts are news is the installation's own list,
// `site/wp-news-calls.ts`; the export is `data/wp-news-export.json`
// (docs/content-parity.md, "The noticeboard back-import").
import { CALLS } from "../site/wp-news-calls.js";
import { sanitizePageHtml } from "./html-sanitize.js";

export type WpPost = {
  id: number;
  /** "2019-07-16 13:33:38", WordPress local time. */
  date: string;
  status: string;
  title: string;
  slug: string;
  categories: string[];
  /** The post's permalink on the live site. */
  url: string;
  /** Only on a post that is IN: the export holds nothing more of the others. */
  content?: string;
  excerpt?: string;
  featuredImage?: string | null;
};

export type Verdict = { in: true; why: string; title?: string } | { in: false; why: string };

/** IN or OUT for a post, and why. Only a published post can be in, and a post
 *  the list has not met is out. */
export function classifyPost(post: Pick<WpPost, "id" | "status">, calls: Record<number, Verdict> = CALLS): Verdict {
  if (post.status !== "publish") return { in: false, why: `${post.status} on WordPress, never public` };
  return calls[post.id] ?? { in: false, why: "Not reviewed: add a call in site/wp-news-calls.ts" };
}

/** The new page's address under About → News. */
export function newsSlug(post: Pick<WpPost, "slug">): string {
  return `about/news/${post.slug.toLowerCase()}`;
}

/** The day the post was dated, "2019-07-16". */
export function postDay(post: Pick<WpPost, "date">): string {
  return post.date.slice(0, 10);
}

/** Every path the post answered at on WordPress: its permalink, and the same
 *  address under each category it was filed in ("/2019/noticeboard/scoped",
 *  "/2019/ukcp-matters/scoped"), which WordPress also serves. */
export function legacyPaths(post: Pick<WpPost, "url" | "slug" | "date" | "categories">): string[] {
  const paths = [new URL(post.url).pathname.replace(/\/+$/, "")];
  for (const category of post.categories) paths.push(`/${post.date.slice(0, 4)}/${category}/${post.slug}`);
  return [...new Set(paths)].filter((p) => /^\/\d{4}\//.test(p));
}

const BLOCK_TAGS = "p|div|ul|ol|h[1-6]|blockquote|table|figure|pre|iframe";
const BLOCK = new RegExp(`^<(${BLOCK_TAGS})\\b`, "i");
const ANY_BLOCK = new RegExp(`<(${BLOCK_TAGS})\\b`, "i");

/** One blank-line-separated chunk as paragraphs: text before its first block
 *  element is a paragraph of its own, and a block element is left as it is. */
function chunkToHtml(chunk: string): string {
  if (BLOCK.test(chunk)) return chunk;
  const at = chunk.search(ANY_BLOCK);
  if (at > 0) return `${chunkToHtml(chunk.slice(0, at).trim())}\n${chunk.slice(at)}`;
  return `<p>${chunk.replace(/\s*\n\s*/g, "<br>\n")}</p>`;
}

/** Outlook's link checker wraps a link in `…safelinks.protection.outlook.com/?url=<real>&data=…`:
 *  the address a reader should land on is the one inside. */
function unwrapSafelinks(html: string): string {
  return html.replace(/href="https?:\/\/[a-z0-9.-]*safelinks\.protection\.outlook\.com\/\?([^"]*)"/gi, (whole, query: string) => {
    const url = new URLSearchParams(query.replace(/&amp;/g, "&")).get("url");
    return url ? `href="${url.replace(/&/g, "&amp;")}"` : whole;
  });
}

/** Text left after a closing block element (a list, a heading) is a paragraph. */
function wrapBareText(html: string): string {
  const inline = "(?:[^<]|<\\/?(?:em|strong|a|span|u|i|b|br)\\b[^>]*>)";
  return html.replace(new RegExp(`(<\\/(?:ul|ol|h[1-6]|table|blockquote)>\\s*)([^<\\s]${inline}*?)(?=\\s*(?:<(?:${BLOCK_TAGS})\\b|<\\/div>|$))`, "gi"), "$1<p>$2</p>");
}

/** Paragraphs, divisions and inline wrappers with nothing in them, however
 *  deeply nested, go. */
function dropEmpty(html: string): string {
  const empty = /<(p|div|span|em|strong|u|i|b)\b[^>]*>(?:\s|&nbsp;)*<\/\1>/gi;
  let out = html;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(empty, "");
  }
  return out;
}

/**
 * WordPress stores a post as text that `wpautop` turns into paragraphs when it
 * is shown: blank lines separate paragraphs and a lone newline is a line break.
 * Do that once here, drop the pictures (WordPress uploads, not in Harbour's
 * library), the empty paragraphs and the `&nbsp;` ones, unwrap Outlook's link
 * checker, and leave tidying attributes to the page sanitiser.
 */
export function wpBodyToHtml(content: string): string {
  const noImages = content.replace(/<img\b[^>]*>/gi, "");
  const html = noImages
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map(chunkToHtml)
    .join("\n");
  // Sanitised here as well as on save, because stripping what a page may not hold leaves empty elements behind.
  return wrapBareText(dropEmpty(sanitizePageHtml(unwrapSafelinks(html)))).replace(/\n{2,}/g, "\n").trim();
}
