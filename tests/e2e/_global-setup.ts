import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { FullConfig } from "@playwright/test";

import { shardBasePorts } from "../../scripts/lib/e2e-shards.js";

/**
 * WHAT HAS TO BE TRUE BEFORE THE FIRST SPEC — and two ways it is not.
 *
 * Both refusals here exist because `reuseExistingServer` is on locally, so the
 * server the suite ends up with may be one this run neither started nor
 * configured. One asks whether it is the RIGHT server (the port guard); the
 * other asks whether it was configured (the toolbar guard). Neither infers:
 * each reads something the run has actually got.
 *
 * ── 🛑 REFUSE TO RUN THROUGH ASTRO'S DEV TOOLBAR ────────────────────────────
 *
 * `playwright.config.ts` sets `HARBOUR_NO_DEV_TOOLBAR` in `serverEnv`, and that
 * reaches only a server Playwright STARTS. `reuseExistingServer` is on locally,
 * and Playwright returns early when the URL already answers (see the note in
 * playwright.config.ts) — so a session that has its own `bun run dev` up hands
 * the suite a server with the toolbar ON, and none of the suppression applies.
 *
 * That is not a cosmetic difference. The toolbar floats bottom-centre over the
 * page and eats clicks near the foot (`<astro-dev-toolbar></astro-dev-toolbar>
 * intercepts pointer events`), against an UNMODIFIED tree. The gate never runs
 * that way — `bun run verify` refuses to start while anything is listening on
 * `DEV_PORT` (scripts/dev/verify.ts) — so the failure is unreproducible on the
 * one path anybody trusts, and it reads as a product bug.
 *
 * This runs as `globalSetup`, which Playwright schedules AFTER the webServer
 * plugin and BEFORE any spec (`createGlobalSetupTasks` in
 * playwright/lib/runner/index.js: remove-output-dirs → plugin setup →
 * globalSetup). So by the time it runs the server is up, however it got there,
 * and one request settles which kind it is.
 *
 * It measures the SYMPTOM rather than inferring the cause, which is why there is
 * no reuse detection here: a server Playwright started always carries the flag
 * and always passes, so the check can only fire on a reused one. Anything else
 * would be guessing at what the browser is about to be handed.
 */

/**
 * What a toolbar-ful dev server actually puts in the HTML.
 *
 * 🛑 NOT `<astro-dev-toolbar>`. That element is created by the toolbar's own
 * client script at runtime, so it exists in the DOM Playwright drives — which is
 * why the failure message names it — and is nowhere in the bytes the server
 * sends. Astro injects a `<script type="module" src="…">` for this entrypoint
 * instead, as curling /admin against a `bun run dev` shows.
 * Grepping the served HTML for the element name finds nothing and the guard
 * would pass through every run it exists to stop.
 */
const TOOLBAR_ENTRYPOINT = "astro/runtime/client/dev-toolbar/entrypoint.js";

/** Named so a search for what is on screen lands on this file. */
class HarbourDevToolbarError extends Error {
  override readonly name = "HarbourDevToolbarError";
}

/** The other refusal in this file. Same reason for the name. */
export class HarbourDevPortError extends Error {
  override readonly name = "HarbourDevPortError";
}

function baseURLOf(config: FullConfig): string | undefined {
  // The chromium project's, not the payments one: `webServer` is a config-level
  // array rather than a per-project setting, so both servers come up whichever
  // project was asked for, and both take the same suppression.
  const chromium = config.projects.find((p) => p.name === "chromium") ?? config.projects[0];
  return chromium?.use.baseURL;
}

/**
 * Put the geocoder fixtures in the cache before any spec runs.
 *
 * 🛑 THE SUITE ARRANGES ITS OWN PRECONDITION rather than trusting the seed.
 * `src/db/seed.ts` writes these rows too, but a worktree's database is
 * "whatever previous runs left"
 * — so a checkout that took this migration with a merge and never re-seeded
 * would have the table and none of the rows, and every spec that places an
 * address would fail for a reason that has nothing to
 * do with the branch in front of it. playwright.config.ts points
 * NOMINATIM_BASE_URL at a dead socket, so there is no live lookup to fall back
 * on and no way for the gap to pass quietly.
 *
 * Never fatal. If this cannot reach the database, the specs are about to say so
 * far more clearly than a setup hook can.
 */
async function cacheTheGeocoderAnswers(): Promise<void> {
  if (process.env.LIVE_PLATFORM_URL) return; // a remote target has its own database
  try {
    borrowTheServersDatabaseUrl();
    const { seedGeocodeCache } = await import("../../src/db/seed-geocode-cache.js");
    await seedGeocodeCache();
  } catch (err) {
    console.warn("[e2e] could not pre-cache the geocoder fixtures — the address specs may go looking for the network.", err);
  }
}

/**
 * 🛑 REFUSE A GATE WHOSE DATABASE OVERRIDE DID NOT ARRIVE.
 *
 * `bun run verify` runs the e2e phase against its own `harbour_e2e_<id>`,
 * rebuilt from nothing every run (scripts/lib/e2e-database.ts), and it gets
 * there by overriding `DATABASE_URL` for that step alone. The step loop hands
 * the child an explicit `env`, and it has to: Node inherits an assigned
 * `process.env` and Bun does not, so a mirrored environment can be inert while
 * announcing itself in the run's own output.
 *
 * So the gate says what it arranged, in `E2E_DATABASE_URL`, and this compares it
 * with what the run actually has. A mismatch means the suite is about to test
 * the session's DEV database while the gate reports on a fresh one — the same
 * silent-wrong-database failure `foreignPort` below exists for, arriving through
 * the environment instead of the port.
 *
 * Nothing to check on CI (which sets neither) or on the ad-hoc
 * `bunx playwright test` path (which is deliberately the dev database).
 */
export function wrongDatabase(
  arranged: string | undefined,
  inUse: string | undefined,
): { arranged: string; inUse: string } | null {
  if (!arranged) return null;
  if (inUse === arranged) return null;
  return { arranged, inUse: inUse ?? "(nothing set)" };
}

function refuseTheWrongDatabase(): void {
  const mismatch = wrongDatabase(process.env.E2E_DATABASE_URL, process.env.DATABASE_URL);
  if (!mismatch) return;
  const named = (url: string) => url.split("/").slice(-1)[0]?.split("?")[0] ?? url;
  throw new HarbourDevPortError(
    [
      "",
      "═".repeat(70),
      "  STOPPED — the gate built one database and the run is pointed at another.",
      "═".repeat(70),
      "",
      `  the gate arranged:  ${named(mismatch.arranged)}`,
      `  this run will use:  ${named(mismatch.inUse)}`,
      "",
      "`bun run verify` rebuilds `harbour_e2e_<id>` from nothing before the e2e step and",
      "overrides DATABASE_URL for it, so the suite stops testing whatever previous runs",
      "left. Both variables are in this process, and they disagree — so the override did",
      "not reach here and the suite is about to run against the DEV database instead.",
      "",
      "That is a step-environment failure, not a spec failure: see the `env: process.env`",
      "note in scripts/dev/verify.ts's step loop, and STEPS' `env` field.",
      "",
    ].join("\n"),
  );
}

/**
 * 🛑 THE COUNTERS ARE A TABLE, AND NOTHING LOCAL EMPTIES IT.
 *
 * `src/services/rate-limit.ts` keeps fixed windows in `rate_limits`, and
 * `src/pages/api/auth/login.ts` checks `login-ip:<ip>` BEFORE the password — so
 * a full key refuses a CORRECT login. The preview binds `::1`, so every request
 * the suite makes is one address and one key; the gate spends about seven failed
 * logins a run (rate-limit.spec.ts's six and auth.spec.ts's one) against a limit
 * of 50 per 15 minutes. A session debugging rate-limit.spec.ts eight times
 * inside that window fills it, and every `loginAsAdmin` afterwards times out on
 * `/sign-in?error=rate` — which reads as "sign-in is broken" across the whole
 * suite. Same family, same table: `2fa:<ip>` at 10/15 min, `join:<ip>` at 10/h,
 * and two more keyed on the SEEDED superadmin's id, which is stable across runs.
 *
 * Mostly moot on the gate — the e2e database is rebuilt every run, so the
 * table arrives empty. Kept, and ASSERTED, for the two paths that are not the
 * gate: a bare `bunx playwright test` against the dev database, and CI, whose
 * database is fresh per shard but not per run of this file. An empty table is
 * cheap to guarantee and impossible to reason about when it is not.
 *
 * Never fatal, like the geocode cache beside it: if this cannot reach the
 * database the specs are about to say so far more clearly.
 */
async function clearRateLimits(): Promise<void> {
  if (process.env.LIVE_PLATFORM_URL) return; // a remote target's counters are not ours to clear
  try {
    borrowTheServersDatabaseUrl();
    const pg = (await import("postgres")).default;
    const sql = pg(process.env.DATABASE_URL ?? "", { max: 1, connect_timeout: 5, onnotice: () => {} });
    try {
      await sql`delete from rate_limits`;
      // 🛑 READ IT BACK. A cleanup that filters on the wrong column passes every
      // time while removing nothing, which is the argument for asserting rather
      // than trusting every sweep in this file.
      const [row] = await sql<{ count: string }[]>`select count(*)::text as count from rate_limits`;
      if (row && row.count !== "0") {
        console.warn(`[e2e] rate_limits still holds ${row.count} row(s) after the sweep — a per-IP limiter may refuse a correct sign-in.`);
      }
    } finally {
      await sql.end({ timeout: 2 });
    }
  } catch (err) {
    console.warn("[e2e] could not clear rate_limits — a full login-ip window will refuse correct sign-ins.", err);
  }
}

/**
 * 🛑 PLAYWRIGHT'S OWN PROCESS DOES NOT ALWAYS HAVE `.env`.
 *
 * `bun run verify` is a Bun FILE entrypoint (`bun scripts/dev/verify.ts`), so
 * the dotenv values are in its own environment and every child inherits them;
 * ci.yml sets what it needs at job level. `bun run <script>` is the other path
 * and it has neither. From a worktree whose `.env` reads `DEV_PORT=4426`:
 *
 *     $ bun --print 'process.env.DEV_PORT'                            4426
 *     $ bun run --silent node -e 'console.log(process.env.DEV_PORT)'  undefined
 *
 * The dev server is unaffected either way, because Vite loads `.env` for
 * itself. Two things in the Playwright process notice: this file, which talks
 * to Postgres directly, and `playwright.config.ts`, which takes the port from
 * `process.env.DEV_PORT` and falls back to the shared 4321 without it.
 *
 * One key at a time, matched plainly. This is not a dotenv implementation and
 * must not grow into one — anything more elaborate belongs in a runtime that
 * already has one.
 */
function fromDotEnv(key: string): string | undefined {
  const dotEnv = join(process.cwd(), ".env");
  if (!existsSync(dotEnv)) return undefined;
  const declaration = new RegExp(`^\\s*${key}\\s*=`);
  const line = readFileSync(dotEnv, "utf8")
    .split("\n")
    .find((l) => declaration.test(l));
  const value = line?.replace(declaration, "").trim().replace(/^["'](.*)["']$/, "$1");
  return value || undefined;
}

/**
 * Take the database URL from the same file the server will. Never overwrites a
 * value that is already set — CI's and the gate's win.
 */
function borrowTheServersDatabaseUrl(): void {
  if (process.env.DATABASE_URL) return;
  const value = fromDotEnv("DATABASE_URL");
  if (value) process.env.DATABASE_URL = value;
}

/**
 * 🛑 REFUSE TO RUN AGAINST ANOTHER CHECKOUT'S PORT.
 *
 * `.env` allocates this worktree a `DEV_PORT` (`allocatePort` in
 * scripts/dev/worktree-db.ts) precisely so nine concurrent sessions do not
 * share one dev server. On the `bun run test:e2e` path the value is not in
 * Playwright's environment at
 * all, `playwright.config.ts` falls back to 4321, and `reuseExistingServer` is
 * on locally — so a suite that finds a healthy server there adopts ANOTHER
 * SESSION'S dev server, database and uploads. No port error, no warning; just
 * specs reading rows they never seeded.
 *
 * Which is why this compares the two numbers rather than reading DEV_PORT and
 * hoping: the question is what Playwright ACTUALLY used, and `baseURL` is that
 * answer whether the port came from `.env`, from the command line, or from the
 * fallback.
 *
 * Pure, and exported, so `tests/unit/e2e-dev-port-guard.test.ts` can put every
 * case through it without a browser or a server.
 *
 * 🛑 IT ACCEPTS A SET, NOT ONE NUMBER — and the set is this checkout's.
 * `bun run verify` runs the browser suite as three concurrent shards, and
 * shards 2 and 3 are deliberately NOT on `DEV_PORT`: `scripts/lib/e2e-shards.ts`
 * derives a base per shard, far outside the 4400-4798 range `worktree-db.ts`
 * allocates from, because `DEV_PORT + 2` is the next worktree's dev server. So
 * the question is "is this run aimed at a port belonging to this checkout?",
 * and the answer is the three derived bases. Another checkout's port is
 * refused: two worktrees' bases differ by an even number between 2 and 398,
 * and no two shard offsets differ by anything in that range.
 *
 * @param allocated `.env`'s DEV_PORT line, or undefined in the primary
 *   checkout (which keeps 4321 and gets no line) and on a CI runner (no `.env`
 *   at all). Nothing to compare against, so nothing to refuse.
 * @param baseURL the chromium project's, i.e. the port the run is aimed at.
 */
export function foreignPort(
  allocated: string | undefined,
  baseURL: string | undefined,
): { allocated: number; used: number } | null {
  const mine = Number(allocated);
  if (!mine) return null;
  let used = 0;
  try {
    used = Number(new URL(baseURL ?? "").port);
  } catch {
    return null; // not a URL this guard can reason about
  }
  if (!used || shardBasePorts(mine).includes(used)) return null;
  return { allocated: mine, used };
}

/** What a refused run prints. Separate from the decision so the test can read both. */
export function devPortRefusal({ allocated, used }: { allocated: number; used: number }): string {
  return [
    "",
    "═".repeat(70),
    `  STOPPED — this run is aimed at port ${used}, not this checkout's ${allocated}.`,
    "═".repeat(70),
    "",
    `\`.env\` allocates DEV_PORT=${allocated} to this worktree. Playwright used ${used}.`,
    "",
    `A sharded gate is also allowed ${shardBasePorts(allocated).slice(1).join(" and ")} — the other two`,
    "shards' bases (scripts/lib/e2e-shards.ts). This is none of the three.",
    "",
    "Almost always that is `bun run test:e2e` losing the dotenv values on the",
    "way in: a Bun FILE entrypoint has them and a `bun run <script>` child does",
    "not, so playwright.config.ts falls back to its shared 4321 default.",
    "",
    "It matters because `reuseExistingServer` is on locally. Playwright adopts",
    "whatever is already answering on that port — which on 4321 is the PRIMARY",
    "checkout, and on any other worktree's port is that session's dev server,",
    "database and uploads. The suite then passes or fails on somebody else's",
    "data, with nothing on screen saying so.",
    "",
    "Name the port, or run the gate, which is a Bun entrypoint and has `.env`:",
    "",
    `  DEV_PORT=${allocated} bun run test:e2e`,
    `  DEV_PORT=${allocated} bun run test:e2e tests/e2e/<one>.spec.ts`,
    "  bun run verify",
    "",
    "A genuinely remote target — staging, the beta, prod — sets",
    "LIVE_PLATFORM_URL and is not checked.",
    "",
  ].join("\n");
}

function refuseAForeignPort(config: FullConfig): void {
  // A remote target is chosen on purpose and has no DEV_PORT to disagree with.
  if (process.env.LIVE_PLATFORM_URL) return;
  const mismatch = foreignPort(fromDotEnv("DEV_PORT"), baseURLOf(config));
  if (mismatch) throw new HarbourDevPortError(devPortRefusal(mismatch));
}

async function refuseADevToolbar(config: FullConfig): Promise<void> {
  // A remote target (staging, the beta, prod) is a production build, where Astro
  // emits no toolbar at all — and a setup hook has no business making requests
  // of it either way.
  if (process.env.LIVE_PLATFORM_URL) return;

  const baseURL = baseURLOf(config);
  if (!baseURL) return;

  // /admin because it is the surface the collision happens on. Unauthenticated
  // it redirects to /sign-in, which `fetch` follows — still HTML from the same
  // server, carrying the same injection, which is the whole question here.
  let html: string;
  try {
    const response = await fetch(new URL("/admin", baseURL), {
      signal: AbortSignal.timeout(10_000),
    });
    html = await response.text();
  } catch {
    // Not our failure to report. The webServer plugin has already waited for
    // this URL to answer, and a spec will say far more about a server that has
    // stopped answering since than a guard misfiring in front of it.
    return;
  }

  if (!html.includes(TOOLBAR_ENTRYPOINT)) return;

  const worktree = process.cwd().split("/").slice(-1)[0];
  throw new HarbourDevToolbarError(
    [
      "",
      "═".repeat(62),
      `  STOPPED — the server on ${baseURL} has Astro's dev toolbar on.`,
      "═".repeat(62),
      "",
      "Playwright reused a dev server that was already listening, so none of",
      "playwright.config.ts's serverEnv reached it — HARBOUR_NO_DEV_TOOLBAR",
      "included. The toolbar floats bottom-centre and swallows clicks near the",
      "foot of the page: Playwright reports that as",
      "`<astro-dev-toolbar></astro-dev-toolbar> intercepts pointer events`, or as",
      "a bare click timeout, and both read as a broken control rather than as",
      "furniture in front of it.",
      "",
      "Either kill this worktree's dev server:",
      "",
      `  pkill -f "${worktree}.*astro"`,
      "",
      "or restart it without the toolbar and keep the server you are using:",
      "",
      "  HARBOUR_NO_DEV_TOOLBAR=1 bun run dev",
      "",
    ].join("\n"),
  );
}

/**
 * Everything that has to be true before the first spec.
 *
 * Order matters, and it is not the order the checks were written in.
 *
 * The PORT refusal comes first because it is the only one that says the whole
 * run is aimed at the wrong machine. Both steps below assume the server on
 * `baseURL` and the database in `.env` belong to the same checkout: the cache
 * seeding would write fixtures into THIS worktree's database for a suite about
 * to read another's, and the toolbar probe would fetch a server this session
 * has no business making requests of. It is also pure and local, so it costs a
 * file read.
 *
 * Then arrange the data, then refuse on the toolbar. A refusal throws, and
 * there is no point arranging anything after it — but there is every point in
 * having arranged the cache before a run that goes ahead.
 *
 * 🛑 THE DATABASE REFUSAL JOINS THE PORT ONE AT THE FRONT, for the same reason
 * and in the same words: both say the whole run is aimed at the wrong data, and
 * everything below assumes the server and the database belong together. Port
 * first, because a run aimed at another checkout's server is wrong about the
 * database too.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  refuseAForeignPort(config);
  refuseTheWrongDatabase();
  await cacheTheGeocoderAnswers();
  await clearRateLimits();
  await refuseADevToolbar(config);
}
