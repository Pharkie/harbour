// Legacy addresses to redirect: an old site's paths and where each now lives,
// so inbound links and search-engine results survive a move to Harbour. Exact
// paths go in REDIRECTS; a family of paths goes in PATTERNS. Both are empty
// here: a new installation has no old site.

export const REDIRECTS: Record<string, string> = {};

export const PATTERNS: { test: RegExp; to: (m: RegExpMatchArray) => string }[] = [];
