import { existsSync, readFileSync } from "node:fs";

import type { WpPost } from "../lib/wp-news.js";
import type { Actor } from "../services/authz.js";
import { importWpNews } from "./wp-news-import.js";

/** Where the noticeboard export lives. An installation without one has no old
 *  news to bring across. */
export const WP_NEWS_EXPORT = "data/wp-news-export.json";

/**
 * The news pages of the old WordPress noticeboard, made by the same importer
 * the box runs (scripts/migrate/import-wp-news.ts) from the same export, so
 * dev, e2e and the beta hold the same pages and every legacy redirect to one
 * lands on a page that serves. Idempotent, like the importer.
 */
export async function seedWpNews(actor: Actor): Promise<string> {
  if (!existsSync(WP_NEWS_EXPORT)) return "no export to import";
  const posts = JSON.parse(readFileSync(WP_NEWS_EXPORT, "utf8")) as WpPost[];
  const { lines, problems } = await importWpNews(actor, posts, { commit: true });
  const failed = lines.filter((l) => l.failed);
  if (problems.length || failed.length) throw new Error(`the noticeboard import: ${[...problems, ...failed.map((l) => `${l.post.id} ${l.note}`)].join("; ")}`);
  return `${lines.filter((l) => l.verdict.in).length} noticeboard posts in News`;
}
