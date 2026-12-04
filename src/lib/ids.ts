/** Guard caller-supplied ids before uuid-typed queries — Postgres throws a
 *  22P02 cast error (→ HTTP 500) on junk like /api/…/not-a-uuid otherwise.
 *  Services early-return null/false instead. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
