/**
 * The Cache-Control for a journal file that is not yet published, which only
 * journal staff are served (a preview). 🛑 NEVER A SHARED-CACHE HEADER: behind
 * Cloudflare a cached staff preview would be handed to the public.
 */
export const UNPUBLISHED_CACHE_CONTROL = "private, no-store";
