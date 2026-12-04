// Legacy-URL 301 map and Harbour's own moves. The legacy map itself (old
// WordPress paths to their Harbour home, so inbound links and search-engine
// results survive a cut-over) is the installation's data: `src/site/
// legacy-redirects.ts`, beside `config.ts`. Pure + client-safe.
//
// DORMANT by design: until the old domains point at Harbour, none of those
// paths are ever requested; the mechanism just sits ready, so a cut-over is a
// DNS switch, not a code change.

import { retiredArticleRedirect } from "./joint-reviews.js";
import { PATTERNS, REDIRECTS } from "../site/legacy-redirects.js";

/** Exported so `site-routes.ts` can refuse an editable page an address this map
 *  already 301s: a page there would be shadowed by the redirect and never seen. */
export { REDIRECTS };

// In-product moves: Harbour's own old paths → their new home, prefix-aware so
// children move too (/directory/jane-smith → /find-a-therapist/jane-smith).
// 302, not 301 — the site is a basic-auth beta with no link equity to protect,
// and a cached 301 would outlive a rename we might still adjust. Cut-over §10
// carries the reminder to decide whether each becomes a 301 at launch.
/** Exported for `site-routes.ts`, like REDIRECTS: an editable page saved at a
 *  moved address would be shadowed by the 302 and never seen. */
export const MOVES: Record<string, string> = {
  // "Find a therapist" is the product name everywhere, and the URL matches it.
  // The machine name stays `directory` — see docs/conventions.md, "Renames stop
  // at the user-facing surface".
  "/directory": "/find-a-therapist",
  // The bulletin guideline is evergreen, so it lives under Publications, not
  // News. Its migration (`_bulletin_guidelines_under_publications.sql`) also
  // forwards whatever address the page had; this is the one Move to… gives a
  // page under News.
  "/about/news/bulletin-content": "/about/publications/bulletin-guidelines",
};

/** The Harbour path a moved Harbour URL should 302 to, or null. Prefix-aware:
 *  a child of a moved path moves with it, keeping the rest of the path. */
export function resolveMove(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  for (const [from, to] of Object.entries(MOVES)) {
    if (path === from) return to;
    if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  }
  return null;
}

/** The Harbour path an old URL should 301 to, or null when there's no mapping.
 *  Trailing slashes are ignored (Harbour is trailingSlash:never). Returns null for
 *  a path that already equals its target, so the caller never self-redirects. */
export function resolveRedirect(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const exact = REDIRECTS[path];
  if (exact) return exact === path ? null : exact;
  // The 20 retired joint-review items (lib/joint-reviews.ts): their Harbour
  // addresses go to the kept review.
  const retired = retiredArticleRedirect(path);
  if (retired) return retired;
  for (const p of PATTERNS) {
    const m = path.match(p.test);
    if (m) {
      const to = p.to(m);
      if (to !== path) return to;
    }
  }
  return null;
}
