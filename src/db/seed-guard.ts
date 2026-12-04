/**
 * "Is this database safe to load the dev seed into?" — the environment half.
 *
 * 🛑 IT LIVES IN ITS OWN FILE SO A TEST CAN ASK IT. `src/db/seed.ts` calls
 * `main()` and then `process.exit(0)` at module scope, so importing it to test
 * the guard would seed whatever database the test runner is pointed at, which is
 * the accident this guard exists to prevent.
 *
 * ── LOOPBACK ONLY ────────────────────────────────────────────────────────────
 * Docker service names are not local machines. `harbour-db` is the beta's own
 * database service (deploy/docker-compose.yml), and docs/deploy.md documents
 * `docker compose … run --rm harbour-app bun run db:seed` as a one-off on the
 * box, so a service name on the allow-list would leave only the data heuristic
 * below between a slip and ~700 fixture members upserted over real rows. `db`
 * and `postgres` are the two names a compose service is most likely to be
 * renamed TO, so allowing those would reopen the same hole on a rename. The
 * allow-list is therefore LOOPBACK ONLY. Nothing inside a container network
 * reaches its database over loopback — that is what a service name is for —
 * so a compose file cannot satisfy this check by accident, whatever it calls
 * its database.
 *
 * ── AND A POSITIVE MARKER, BECAUSE A TUNNEL MAKES PROD LOOK LOCAL ────────────
 * Loopback is a strong signal and not a proof: an SSH tunnel presents a remote
 * database on 127.0.0.1. So a deployment that NAMES ITSELF is refused whatever
 * the host says. `HARBOUR_ENV` is that name: the beta sets it
 * (`HARBOUR_ENV: preview`) for the preview banner.
 *
 * Nothing that legitimately seeds sets it: `bun run db:worktree` and a laptop's
 * `.env` leave it unset, and it is in the FORBIDDEN list in
 * `scripts/lib/gate-env.ts`, so neither the gate nor a CI runner may have it.
 * Both halves have to be defeated to seed the beta by accident — the database
 * would have to be renamed to a loopback address AND the banner marker removed.
 *
 * `SEED_ALLOW_REMOTE=1` is the deliberate override, and the documented on-box
 * seed in docs/deploy.md carries it.
 */

/**
 * The only hosts that are this machine. 🛑 Docker service names are NOT local:
 * see the note above before adding one back.
 */
export const LOCAL_DB_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1"];

/**
 * `HARBOUR_ENV` values that describe a developer's own machine rather than a
 * deployment. Unset (the ordinary local and CI state) also passes; anything else
 * — `preview` on the beta today, `production` at cut-over — is refused.
 */
export const LOCAL_HARBOUR_ENVS: readonly string[] = ["local", "development", "test"];

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/**
 * Why this environment must not be seeded, or `null` if it may be.
 *
 * Pure and env-in, so the test can hand it the beta's real connection string
 * read out of deploy/docker-compose.yml rather than a remembered one.
 */
export function seedEnvironmentRefusal(env: Record<string, string | undefined>): string | null {
  const named = (env.HARBOUR_ENV ?? "").trim();
  if (named && !LOCAL_HARBOUR_ENVS.includes(named.toLowerCase())) {
    return `Refusing to seed: HARBOUR_ENV is "${named}", which names a deployment, not a local machine. Set SEED_ALLOW_REMOTE=1 if you really mean it.`;
  }
  const host = hostOf(env.DATABASE_URL ?? "");
  if (host && !LOCAL_DB_HOSTS.includes(host)) {
    return `Refusing to seed: DATABASE_URL points at "${host}", which is not a local database — a container or compose service name is not local. Set SEED_ALLOW_REMOTE=1 if you really mean it.`;
  }
  return null;
}
