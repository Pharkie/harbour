import { sanitizePageHtml } from "../lib/html-sanitize.js";
import { hasUnpublishedChanges } from "../lib/site-blocks.js";
import { classifyPost, newsSlug, postDay, wpBodyToHtml, type Verdict, type WpPost } from "../lib/wp-news.js";
import type { Actor } from "../services/authz.js";
import { listNavTree } from "../services/site-nav.js";
import { createPage, findPageByWpPostId, getPage, pageSlugTaken, publishPage, saveDraft } from "../services/site-pages.js";

/**
 * The noticeboard back-import: each news-type WordPress post becomes a page
 * under About → News, through the page and navigation services, keyed by the
 * post's id so a re-run updates and never duplicates. The development seed runs
 * it too, from the same export, so dev, e2e and the beta hold the same pages.
 *
 * A re-run never undoes work done in Harbour: a page an editor has changed,
 * unpublished or left a draft on is skipped and listed.
 */

export type Plan = "create" | "update" | "unchanged" | "skip" | "blocked";
export type ImportLine = {
  post: WpPost;
  verdict: Verdict;
  /** What the run would do (dry run) or did (commit); absent for an OUT post. */
  plan?: Plan;
  done?: boolean;
  /** Why it is skipped or blocked, or what went wrong. */
  note?: string;
  failed?: boolean;
};
export type ImportResult = { lines: ImportLine[]; problems: string[] };

export async function importWpNews(actor: Actor, posts: WpPost[], opts: { commit: boolean }): Promise<ImportResult> {
  const lines: ImportLine[] = posts.map((post) => ({ post, verdict: classifyPost(post) }));
  const problems: string[] = [];
  const news = (await listNavTree(actor)).find((e) => e.root === "menu" && e.slug === "about/news");
  if (!news) problems.push("There is no About → News section to file the posts under");

  for (const line of lines) {
    if (!line.verdict.in) continue;
    const { post } = line;
    const title = line.verdict.title ?? post.title;
    const slug = newsSlug(post);
    try {
      const body = wpBodyToHtml(post.content ?? "");
      const existing = await findPageByWpPostId(post.id);
      if (!existing) {
        if (await pageSlugTaken(slug)) {
          line.plan = "blocked";
          line.note = `/${slug} is taken by a page that did not come from WordPress`;
        } else line.plan = "create";
        if (line.plan === "create" && opts.commit && news) {
          const page = await createPage(actor, { slug, title, heading: title, navParent: news.id, wpPostId: post.id });
          await saveDraft(actor, page.id, { content: { ...page.draft, title, heading: title, date: postDay(post), body } });
          await publishPage(actor, page.id);
          line.done = true;
        }
        continue;
      }
      const page = (await getPage(actor, existing.id))!;
      if (page.published === null) {
        line.plan = "skip";
        line.note = "skipped: unpublished in Harbour";
      } else if (hasUnpublishedChanges(page.draft, page.published)) {
        line.plan = "skip";
        line.note = "skipped: edited in Harbour (holds a draft)";
      } else if (existing.updatedBy !== null) {
        line.plan = "skip";
        line.note = "skipped: edited in Harbour";
      } else {
        // The stored body has been through the page sanitiser, so compare like with like.
        const wanted = { title, heading: title, date: postDay(post), body: sanitizePageHtml(body) };
        const same = (["title", "heading", "date", "body"] as const).every((k) => page.draft[k] === wanted[k]);
        line.plan = same ? "unchanged" : "update";
        if (line.plan === "update" && opts.commit) {
          await saveDraft(actor, page.id, { content: { ...page.draft, title, heading: title, date: postDay(post), body } });
          await publishPage(actor, page.id);
          line.done = true;
        }
      }
    } catch (e) {
      line.failed = true;
      line.note = `failed: ${(e as Error).message}`;
    }
  }
  return { lines, problems };
}
