// The two halves of one checkout's throwaway state: the `harbour_dev_<id>`
// database and the `<primary>/.dev-uploads-<id>` directory its rows point at.
//
// 🛑 They must go together or not at all. A database with a live connection is
// never dropped — scripts/dev/clean-test-dbs.ts skips it, deliberately — but the
// uploads directory has no connection count, so a sweep that removed it anyway
// would leave the rows and delete the files they name: every stored document
// 404s, which reads as a broken feature rather than as a half-done clean.
//
// The decision lives here, apart from the script, because the script opens a
// Postgres connection at import time and so cannot be unit-tested. See
// tests/unit/worktree-clean.test.ts.

/** `harbour_dev_<8 hex>` — the same derivation as worktree-db.ts. The test
 *  databases are not paired with anything on disk: helpers.ts re-creates and
 *  re-migrates one on the next run, so dropping one alone loses nothing. */
const DEV_DB_RE = /^harbour_dev_([0-9a-f]{8})$/;

/** EVERY throwaway database this scheme makes, and the checkout id it belongs
 *  to: `harbour_dev_<id>`, `harbour_test_<id>`, `harbour_e2e_<id>` and the
 *  sharded `harbour_e2e_<id>_s<n>`.
 *
 *  🛑 The primary checkout's plain `harbour`, `harbour_test` and `harbour_e2e`
 *  cannot match — the `_<8 hex>` is required — which is what keeps the orphan
 *  sweep below off the primary checkout's own data. */
const HASHED_DB_RE = /^harbour_(?:dev|test|e2e)_([0-9a-f]{8})(?:_s[1-9])?$/;

export type DbRow = { datname: string; connections: number };

/** The ids whose dev database still has a connection, and so will NOT be
 *  dropped. Something is running against it — this checkout's own dev server,
 *  most often, because `idle_timeout: 20` means a live one shows zero
 *  connections only while it is idle. */
export function idsHoldingDevDb(rows: readonly DbRow[]): Set<string> {
  const held = new Set<string>();
  for (const row of rows) {
    const id = row.datname.match(DEV_DB_RE)?.[1];
    if (id && row.connections > 0) held.add(id);
  }
  return held;
}

/** Split the uploads directories found on disk into the ones this run may
 *  remove and the ones a held dev database vetoes.
 *
 *  `mine` is this session closing down, so its own directory goes whether or
 *  not the worktree is still on disk; otherwise a live worktree is the liveness
 *  signal. The veto outranks both: neither answers the question the connection
 *  count answers, which is whether the rows are still there to be orphaned. */
export function planUploadsSweep<T extends { id: string }>(
  dirs: readonly T[],
  opts: { mine: boolean; liveIds: ReadonlySet<string>; heldDevDbIds: ReadonlySet<string> },
): { removable: T[]; vetoed: T[] } {
  return {
    removable: dirs.filter(
      (d) => !opts.heldDevDbIds.has(d.id) && (opts.mine || !opts.liveIds.has(d.id)),
    ),
    vetoed: dirs.filter((d) => opts.heldDevDbIds.has(d.id)),
  };
}

// ── ORPHANS: the sweep that runs on the way IN ───────────────────────────────
//
// 🛑 DISCIPLINE ON THE WAY OUT DOES NOT HOLD, and the arithmetic says why:
// a session is archived, killed or out of budget, the harness removes the
// worktree, and `--mine --drop` is never reached, so the one shared Postgres
// container fills with orphaned databases and `.dev-uploads-*` directories by
// the hundred.
//
// So the sweep runs on the way in (`bun run dev` and the gate), keyed on a
// signal that cannot go stale: THE CHECKOUT PATH, recorded on the database
// itself with `comment on database` when it is created. A path that no longer
// exists on disk cannot have a dev server, a gate or a session behind it.
//
// 🛑 AND IT IS NOT A TIME-BASED RULE, deliberately. The two liveness signals
// already here are both weaker. "No connections" is what makes a bare `--drop`
// 🛑 in the first place: src/db/client.ts sets `idle_timeout: 20`, so another
// session's RUNNING dev server shows zero connections after twenty idle
// seconds. "A live worktree hashes to this id" (`git worktree list`) is better
// but sees only THIS repo's worktrees, so a second clone elsewhere reads as
// abandoned. The recorded path answers both, and an age would answer neither —
// a worktree open for a fortnight is ordinary.
//
// Zero connections is still required, as belt and braces: a database whose
// recorded checkout is gone and which something is nonetheless talking to is
// a state nobody has explained, and this sweep runs unattended.

/** What `comment on database` is made of. A prefix rather than a bare path so
 *  the sweep can tell ITS OWN record from a comment a human left, and so an
 *  unrecognised comment reads as "no record" rather than as a path that
 *  happens not to exist. */
export const CHECKOUT_COMMENT_PREFIX = "harbour checkout: ";

/** The comment a hashed database carries: where the checkout that made it is. */
export const checkoutComment = (root: string): string => `${CHECKOUT_COMMENT_PREFIX}${root}`;

/** The checkout a database's comment records, or null when it records none —
 *  a database made before this existed, or one somebody has commented by hand. */
export function checkoutOf(comment: string | null | undefined): string | null {
  if (!comment || !comment.startsWith(CHECKOUT_COMMENT_PREFIX)) return null;
  const path = comment.slice(CHECKOUT_COMMENT_PREFIX.length).trim();
  return path === "" ? null : path;
}

/** `comment on database "<name>" is '<checkout>'`, ready for `sql.unsafe`.
 *
 *  Neither half can be parameterised — an identifier never can, and `comment on`
 *  takes a string literal rather than a placeholder — so both are escaped here,
 *  once, where a unit test can see it. The name is always sha1-derived and the
 *  path always comes from git or `process.cwd()`, but "the input is safe" is how
 *  every injection gets written.
 *
 *  🛑 The comment is a SHARED-CATALOG row (`pg_shdescription`), so this runs on
 *  the `postgres` maintenance connection that just created the database —
 *  there is no need to connect to the new database to stamp it. Verified
 *  against Postgres 17, which is what the local container and ci.yml both run. */
export function stampCheckoutSql(datname: string, root: string): string {
  const name = datname.replaceAll('"', '""');
  const comment = checkoutComment(root).replaceAll("'", "''");
  return `comment on database "${name}" is '${comment}'`;
}

export type OrphanRow = DbRow & { comment?: string | null };

export type OrphanPlan<T> = {
  /** Recorded checkout is gone and nothing is connected: drop these. */
  drop: T[];
  /** Recorded checkout is gone and something IS connected. Left alone, and its
   *  uploads directory with it — see the veto in planUploadsSweep above. */
  vetoed: T[];
  /** No recorded checkout: made before this scheme, or commented by hand.
   *  NEVER dropped by an orphan sweep — there is no evidence either way, and
   *  this runs unattended. The bare `--drop` is the tool for those. */
  unlabelled: T[];
  /** Checkout ids whose `.dev-uploads-<id>` (and `-e2e-s<n>` siblings) may go:
   *  every database of theirs records a path that is gone, and none is busy. */
  uploadIds: Set<string>;
};

/** Classify the hashed databases against what is still on disk.
 *
 *  `exists` is the seam: the caller passes `fs.existsSync`, and the unit test
 *  passes a set, so the whole decision is testable without a Postgres. */
export function planOrphanSweep<T extends OrphanRow>(
  rows: readonly T[],
  opts: { exists: (checkout: string) => boolean },
): OrphanPlan<T> {
  // Two passes. An id is decided by ALL of its databases, not by whichever row
  // came first: one database of a checkout answering "my path is still there"
  // makes the whole id live, however the others read.
  const liveIds = new Set<string>();
  const goneIds = new Set<string>();
  for (const row of rows) {
    const id = row.datname.match(HASHED_DB_RE)?.[1];
    if (!id) continue;
    const checkout = checkoutOf(row.comment);
    if (checkout === null) continue;
    (opts.exists(checkout) ? liveIds : goneIds).add(id);
  }

  const drop: T[] = [];
  const vetoed: T[] = [];
  const unlabelled: T[] = [];
  const heldIds = new Set<string>();
  for (const row of rows) {
    const id = row.datname.match(HASHED_DB_RE)?.[1];
    if (!id) continue;
    if (checkoutOf(row.comment) === null) {
      unlabelled.push(row);
      continue;
    }
    if (liveIds.has(id) || !goneIds.has(id)) continue;
    if (row.connections > 0) {
      vetoed.push(row);
      heldIds.add(id);
      continue;
    }
    drop.push(row);
  }

  const uploadIds = new Set<string>();
  for (const id of goneIds) if (!liveIds.has(id) && !heldIds.has(id)) uploadIds.add(id);

  return { drop, vetoed, unlabelled, uploadIds };
}
