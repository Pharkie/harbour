/**
 * THE E2E PHASE GETS ITS OWN DATABASE, AND THE GATE REBUILDS IT EVERY RUN.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * A suite run against the database the session is looking at in its own dev
 * server tests "whatever previous runs left". CI never has that problem: it
 * migrates and seeds a fresh database immediately before each shard.
 *
 * 🛑 LEFTOVERS LET A GREEN GATE DESCRIBE A SUITE THAT HAS NOT TESTED WHAT IT
 * CLAIMS. For instance:
 *
 *   · a `.serial` group that SUBMITS the finished UKCP cycle in its last test
 *     skips itself on the next run against the same database, exit 0, so every
 *     long-lived worktree prints GREEN over tests that did not execute;
 *   · `rate_limits` is a real table with fixed windows. `login-ip:<ip>` is
 *     checked BEFORE the password, the preview binds `::1`, so every e2e
 *     request in every run shares one key;
 *   · a spec that leaves rows behind (a card that makes the next run's locator
 *     ambiguous, a seeded member's bio rewritten with a timestamp, a Society
 *     page left OFFLINE) poisons the next run.
 *
 * Sweeping those one spec at a time is whack-a-mole; the specs clean up after
 * themselves as well, because a START sweep survives a Ctrl-C that no
 * `finally` reaches and because a bare `bunx playwright test` still runs
 * against the dev database. But the CLASS closes here: the e2e phase gets its
 * OWN per-worktree database, dropped and re-seeded at the start of every full
 * gate, so the session's dev database (and whatever it is looking at in its
 * own browser) is untouched.
 *
 * ── WHY A SEPARATE DATABASE RATHER THAN RE-SEEDING THE DEV ONE ──────────────
 * Re-seeding the dev database was the other option and it costs the same minute.
 * It also destroys the thing the session is in the middle of reviewing, which is
 * why it is not the answer. A second
 * database is one `create database` and the seed we were going to run anyway.
 *
 * ── HOW IT REACHES THE SERVER ───────────────────────────────────────────────
 * `src/db/client.ts`'s `resolveDatabaseUrl()` reads `process.env.DATABASE_URL`
 * FIRST and falls back to the Vite-baked `import.meta.env` value — verified by
 * reading the file, because the whole scheme turns on it. So the gate overrides
 * `DATABASE_URL` for the e2e step only, `playwright.config.ts` spreads
 * `process.env` into `serverEnv`, and the previewed build connects to the e2e
 * database with NO rebuild. `drizzle.config.ts` reads the same variable, so
 * `db:migrate` follows the override too.
 */

/** A database name only this scheme produces. Both halves of the gate check it:
 *  `scripts/dev/e2e-db.ts` refuses to DROP anything that does not match, and
 *  `tests/e2e/_global-setup.ts` refuses to RUN against anything that does not
 *  when the gate said it was arranging one. */
export const E2E_DB_PREFIX = "harbour_e2e";

/**
 * The e2e database for a checkout, derived from its dev one so the pair carry
 * the same id: `harbour_dev_7c4227e3` → `harbour_e2e_7c4227e3`, and the primary
 * checkout's plain `harbour` → `harbour_e2e`.
 *
 * 🛑 DERIVED, NOT ALLOCATED. A second allocation scheme would be a second thing
 * to get out of step with `scripts/dev/worktree-db.ts`, and the id in the dev
 * name is already the sha1 of the checkout path that `helpers.ts` and
 * `clean-test-dbs.ts` agree on. Swapping one segment keeps all four names —
 * dev, test, e2e, uploads — tied to one derivation.
 *
 * @throws when the URL is unusable or already names an e2e database, which is
 *   the shape a double-application would take (the gate overriding DATABASE_URL
 *   and then deriving from its own override).
 */
export function e2eDatabaseUrl(devUrl: string | undefined): string {
  if (!devUrl) throw new Error("DATABASE_URL is not set, so there is no dev database to derive an e2e one from");
  let url: URL;
  try {
    url = new URL(devUrl);
  } catch {
    throw new Error(`DATABASE_URL is not a URL this can derive an e2e database from: ${devUrl}`);
  }
  const name = url.pathname.slice(1);
  if (!name) throw new Error(`DATABASE_URL names no database: ${devUrl}`);
  if (isE2eDatabase(name)) {
    throw new Error(
      `DATABASE_URL already names an e2e database (${name}). Something has applied this twice — the gate ` +
        `overrides DATABASE_URL for the e2e steps and must derive the name from the DEV url, once, before it does.`,
    );
  }
  if (name.startsWith("harbour_test")) {
    throw new Error(
      `DATABASE_URL names the INTEGRATION test database (${name}). tests/integration/helpers.ts owns that one; ` +
        `the e2e database is derived from the dev database in .env.`,
    );
  }
  url.pathname = `/${e2eNameFor(name)}`;
  return url.toString();
}

/** `harbour_dev_<id>` → `harbour_e2e_<id>`; `harbour` → `harbour_e2e`; anything
 *  else keeps its own name with the suffix, so a session that has pointed .env
 *  at something bespoke still gets a database of its own rather than a refusal. */
export function e2eNameFor(devName: string): string {
  if (devName === "harbour") return E2E_DB_PREFIX;
  if (devName.startsWith("harbour_dev_")) return `${E2E_DB_PREFIX}_${devName.slice("harbour_dev_".length)}`;
  return `${devName}_e2e`;
}

/** Is this a database the gate is allowed to drop? Deliberately narrow: it is
 *  the only thing standing between `scripts/dev/e2e-db.ts` and somebody's dev
 *  data, and `bun run test:db:clean --drop` without `--mine` can take every
 *  live session's uploads directory out at once. */
export function isE2eDatabase(name: string): boolean {
  return name === E2E_DB_PREFIX || name.startsWith(`${E2E_DB_PREFIX}_`) || name.endsWith("_e2e");
}

/** The database a URL names, or "" when it names none. */
export function databaseNameOf(url: string): string {
  try {
    return new URL(url).pathname.slice(1);
  } catch {
    return "";
  }
}
