// Postgres unique-violation (SQLSTATE 23505) retry helper.
//
// Our slug/DOI minting is check-then-write: SELECT a free value, then INSERT/UPDATE
// it. Two concurrent creates can both see the value free and race to write it — the
// unique index then rejects the second with a 23505. The index is the real arbiter;
// this turns that rejection into a re-mint (the next attempt's fresh SELECT sees the
// value the racer took) instead of a 500. Wrap the *mint + write* together so each
// retry recomputes the candidate.

const UNIQUE_VIOLATION = "23505";

/** True if `err`, or anything in its `.cause` chain, is a Postgres unique
 *  violation. Drizzle wraps driver errors in DrizzleQueryError with the underlying
 *  PostgresError as `.cause`, so we walk a bounded chain. */
export function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e != null && depth < 5; depth++) {
    if (typeof e === "object" && (e as { code?: unknown }).code === UNIQUE_VIOLATION) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Run `attempt`, retrying up to `tries` times when it fails with a unique
 *  violation. `attempt` receives the 0-based attempt number so it can vary what it
 *  mints. Any non-unique error — or exhausting the retries — propagates unchanged. */
export async function withUniqueRetry<T>(attempt: (n: number) => Promise<T>, tries = 5): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (n + 1 < tries && isUniqueViolation(err)) continue;
      throw err;
    }
  }
}
