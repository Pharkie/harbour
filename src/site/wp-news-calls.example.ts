import type { Verdict } from "../lib/wp-news.js";

// No back-imported posts: an installation with an old site's news lists a call
// per post here (scripts/migrate/import-wp-news.ts), and a post not listed is out.
export const CALLS: Record<number, Verdict> = {};
