import { defineConfig, devices } from '@playwright/test';

import { ASTRO_FOREGROUND } from './scripts/lib/astro-foreground.js';
import { currentShard, e2eReportDir, e2eResultsDir, e2eSummaryPath, shardOutDir } from './scripts/lib/e2e-shards.js';
import { E2E_LAUNCH_ARGS } from './scripts/lib/shot-chrome.js';
import { STRIPE_STUB_CONTROL_PATH, stripeStubPort, stripeStubUrl } from './tests/e2e/_stripe-stub-url.js';
import { FAT_GEO_CONTROL_PATH, fatGeoPort, fatGeoUrl, fatNominatimUrl, fatPostcodesUrl, fatBasemapStyleUrl } from './tests/e2e/_fat-geo-url.js';

const isCI = !!process.env.CI;

// 🛑 WHICH SHARD THIS PROCESS IS, AND WHY THE ARTEFACT PATHS DEPEND ON IT.
//
// `bun run verify` runs the browser suite as three concurrent Playwright
// processes in ONE checkout (scripts/dev/e2e-shards.ts), the way ci.yml's
// matrix runs it on three runners. Three runners have three filesystems; one
// laptop does not, and Playwright CLEARS `outputDir` at the START of a run, so
// three shards sharing one would delete each other's traces and screenshots
// mid-run, and the last to finish would overwrite the JSON report the skip
// audit reads.
//
// CI sets HARBOUR_E2E_SHARD nowhere, so `currentShard()` is null there and every
// path below is the plain one, which is what ci.yml uploads
// `tests/test-results/e2e-summary.json` from. A bare `bunx playwright test` is
// unsharded too.
const SHARD = currentShard(process.env);

// 🛑 WHICH BUILD THIS SHARD SERVES. `PUBLIC_BASE_URL` is baked into the client
// bundle, so one build cannot serve three ports: a shard serving on another
// port would carry links (the header's "View site", among others) pointing at
// shard 1's. shardOutDir() gives shards 2 and 3 a build of their own; shard 1 is
// already correct, because it runs on the checkout's own DEV_PORT. CI is
// unsharded and gets plain `dist`.
const OUT_DIR = shardOutDir(SHARD);

// 🛑 WHAT SERVES THE APP UNDER TEST. The flag names the SERVER, not the machine.
//
// The production-build-only class of bug (a CSP that refuses an inline handler,
// a script hash that cannot exist because the body varies with the row) shows
// only under `astro preview`, and a spec racing a page timer can pass against
// `astro dev` on a fast laptop and fail against a preview on a slower runner.
// So `bun run verify` sets this for every step, locally and on CI
// (scripts/lib/gate-env.ts): the gate and the release serve the same bytes at
// the same speed, and every csp.spec.ts assertion runs in both.
//
// 🛑 A BARE `bunx playwright test` GETS THE DEV SERVER, deliberately. The
// variable is not in `.env` and a `bun run <script>` child does not inherit the
// gate's environment, so iterating on one spec against the `bun run dev` you
// already have open just works. That path is not claiming to be a gate, and it
// is the one the toolbar guard in tests/e2e/_global-setup.ts exists for.
const PROD_BUILD = !!process.env.HARBOUR_E2E_PROD_BUILD;

// THIS CHECKOUT'S dev port, not everybody's.
//
// 🛑 A SHARED PORT HERE WOULD BE THE WORST COLLISION IN THE PARALLEL SETUP,
// because `reuseExistingServer` turns a port clash into silent data sharing:
// several sessions run at once, each with its own database and uploads
// directory, and a suite pointed at a port another session's dev server holds
// finds a healthy server there, reuses it, and runs its specs against ANOTHER
// SESSION'S DATABASE, with no port error and no warning.
//
// `bun run db:worktree` allocates DEV_PORT per checkout (see allocatePort in
// scripts/dev/worktree-db.ts) and `bun run dev` repairs a worktree that hasn't
// got one. CI never sets DEV_PORT, so it stays on 4321/4322, which matters,
// because ci.yml pins PUBLIC_BASE_URL to http://localhost:4321 and the CSRF
// check in middleware.ts compares against it.
const DEV_PORT = Number(process.env.DEV_PORT) || 4321;

// Target a remote URL when given (staging/live), otherwise the local dev server.
const remote = process.env.LIVE_PLATFORM_URL;
const baseURL = remote ?? `http://localhost:${DEV_PORT}`;

// A PREVIEW ON A NON-DEFAULT PORT SIGNS IN, AND THE GATE DEPENDS ON THAT.
//
// `src/middleware.ts` compares a form POST's Origin against
// `context.url.origin`, not against `PUBLIC_BASE_URL`; and in Astro 7 /
// @astrojs/node 11 `createRequestFromNodeRequest` builds that URL from the
// request's own Host header, falling back to the built-in port only when there
// is no Host (astro/dist/core/app/node.js). A browser always sends one. Against
// `bun run preview -- --port 4512` in a worktree whose `.env` allocates 4512:
//
//   POST /api/auth/login  Origin: http://localhost:4512  ->  303 to /admin
//   POST /api/auth/login  Origin: http://localhost:4321  ->  403 refused
//
// Which is correct in both directions. `PUBLIC_BASE_URL` still has to name this
// worktree's port (`bun run db:worktree` writes it into `.env` and the build
// bakes it into every canonical and og:url), but it is not what the CSRF check
// reads.
//
// If failures are erratic rather than consistent (different specs each run, run
// times climbing from seconds to minutes), suspect the environment before the
// code: a shared STORAGE_DIR full of journal uploads slows the server enough to
// time specs out. `bun run db:worktree` gives this checkout its own.
//
// Reach for LIVE_PLATFORM_URL when you mean a remote target (staging, the beta,
// prod); otherwise every linked checkout has its own DEV_PORT, so run
// `bun run db:worktree` and let the port come from .env.

// A SECOND server, with Stripe configured.
//
// isStripeConfigured() gates whole surfaces: the event booking panel's
// donation control and the Gift Aid disclosure only render when payments are
// live, and the main server runs with Stripe dormant. So there are two servers,
// and specs under tests/e2e/payments/ run against the configured one. The key
// is fake and no test completes a checkout: these drive the panel, which is
// entirely client-side.
const PAYMENTS_PORT = DEV_PORT + 1;
const paymentsURL = `http://localhost:${PAYMENTS_PORT}`;

/**
 * 🛑 THE PREVIEW IS STARTED BY ITS ABSOLUTE PATH SO THAT IT CAN BE FOUND AGAIN.
 *
 * `node scripts/dev/e2e-preview.ts --port N --out-dir dist` would carry NO
 * worktree path in its argv, so CLAUDE.md's scoped sweep (`pkill -f
 * "worktrees/<yours>"`, the one rule that stops a session killing another
 * session's run) would match nothing, report success, and leave the preview
 * running. That is not a tidy orphan: the previewed build is a PRODUCTION
 * build, `src/middleware.ts` starts pg-boss whenever `import.meta.env.PROD`,
 * and pg-boss POLLS, so its connections never go idle and `test:db:clean
 * --mine --drop` refuses to drop the database as "in use".
 *
 * Spelling the path absolutely puts the worktree in the cmdline at no cost:
 * `node` resolves it identically, CI is unaffected (its cwd is the workspace,
 * which is simply what the absolute path names there), and the scoped pkill
 * finds the process with no new convention to remember.
 *
 * `scripts/dev/e2e-shards.ts` also sweeps its own ports by PID on every exit
 * path, which works even when the cmdline is not what anybody expected.
 */
const PREVIEW_SCRIPT = new URL('./scripts/dev/e2e-preview.ts', import.meta.url).pathname;

// Shared by both servers. Spread process.env explicitly: the server needs
// DATABASE_URL, STORAGE_DIR and the rest from the CI job's own env, and `env`
// is not relied on to merge rather than replace them.
const serverEnv = {
  ...(process.env as Record<string, string>),
  // Keep `astro dev` / `astro preview` in the FOREGROUND, which Playwright
  // requires: it spawns the webServer command, polls `url`, and treats a process
  // that exits as the server dying. Astro 7 backgrounds both when it detects an
  // AI agent and the command returns 0 at once, so `bun run test:e2e` in an
  // agent session would die on `Error: Process from config.webServer exited
  // early.` before a single test ran. scripts/lib/astro-foreground.ts has the
  // check, and why "0" means foreground. CI never looks like an agent, so this
  // changes nothing there.
  ...ASTRO_FOREGROUND,
  // Take Astro's dev toolbar off the page for the whole suite. astro.config.mjs
  // reads it; see the note there for why the overlay is worth removing rather
  // than working around.
  //
  // The gate and CI serve the main server from the production build, where
  // Astro emits no toolbar at all, so on those two paths this line and the
  // `globalSetup` refusal that backs it cannot fire. It covers the payments
  // server below when that is `astro dev`, and a bare `bunx playwright test
  // <file>` against the `bun run dev` a session already has open, where a click
  // under the toolbar is refused with `<astro-dev-toolbar></astro-dev-toolbar>
  // intercepts pointer events`.
  //
  // It reaches only a server Playwright STARTS, which is why the reused-server
  // case needs the probe rather than this variable; see
  // tests/e2e/_global-setup.ts for the marker it reads and why.
  HARBOUR_NO_DEV_TOOLBAR: '1',
  // 🛑 SIX SERVERS SHARE ONE POSTGRES, AND THE DEFAULT POOLS DO NOT KNOW THAT.
  //
  // A sharded gate runs three shards, each with a main server and a payments
  // server, and each of those opens TWO pools: the app's (postgres.js, default
  // max 10) and pg-boss's own (pg.Pool, default max 10, plus a session-pinned
  // LISTEN client). Both servers are production previews under
  // HARBOUR_E2E_PROD_BUILD, and `src/middleware.ts` starts the job runner
  // whenever `import.meta.env.PROD`, so the job runner, which the suite barely
  // uses, runs six times over. At the defaults that is close to the container's
  // max_connections of 100 on a box where other sessions each hold a dev server,
  // and past it Postgres refuses with "sorry, too many clients already". At that
  // peak nearly every slot is an idle connection a pool is keeping warm.
  //
  // So the two numbers are cut differently. **pg-boss is cut hard**: its
  // `boss.work()` pollers saturate a pool whether or not there is work,
  // `pg.Pool` queues past its max rather than refusing, and the only real job
  // the suite drives is the campaign drain in admin-emails.spec.ts (batchSize
  // 1). Three is ample. **The app pool is trimmed, not cut**: reaching 10 means
  // 10 requests really were in flight at once, so 8 takes the fat off the worst
  // case without throttling a concurrency the suite uses.
  //
  // Worst case is 6 x (8 + 3 + 1) = 72 rather than 6 x 21 = 126.
  //
  // 🛑 HERE RATHER THAN IN ci.yml, deliberately: one file feeds the gate and the
  // release alike, so the two cannot drift. A runner has a Postgres to itself
  // and does not need this, but it costs a runner nothing and a shared box
  // everything.
  DB_POOL_MAX: '8',
  JOBS_POOL_MAX: '3',
  // An at-rest key for add-on credentials, matching the one ci.yml sets on the
  // e2e job.
  //
  // 🛑 THE ADD-ONS PAGE HAS TWO BRANCHES and this env var picks which one runs.
  // With a key, credentials can be typed into the page, the branch the office
  // uses. Without one, the page says the value has to be set on the server and
  // renders no fields at all. The gate must exercise the same branch as CI, and
  // the drift test next door compares the two files' SCRIPTS, not their
  // environments, so it is set here.
  //
  // Throwaway, and identical to ci.yml's on purpose: it encrypts nothing that
  // outlives the run. An explicitly set key still wins: the spread above puts
  // the real process.env in first, and this only fills the gap.
  EXTENSION_SECRETS_KEY: process.env.EXTENSION_SECRETS_KEY ?? '0'.repeat(64),
  // 🛑 FIND A THERAPIST'S PLACE SEARCH TALKS TO A FAKE, NEVER TO A REAL SERVICE.
  // The directory's own lookups (its place search and its suggestions) go to
  // tests/e2e/_fat-geo.ts, a local service shaped like Nominatim and
  // postcodes.io that answers only from tests/e2e/_fat-places.ts and that a
  // spec can switch into the outages docs/find-a-therapist-spec.md names (2.5).
  // Member address geocoding keeps the dead sockets below.
  //
  // Same caveat as every line here: it reaches only a server Playwright STARTS.
  DIRECTORY_NOMINATIM_BASE_URL: process.env.DIRECTORY_NOMINATIM_BASE_URL ?? fatNominatimUrl(),
  DIRECTORY_POSTCODES_IO_BASE_URL: process.env.DIRECTORY_POSTCODES_IO_BASE_URL ?? fatPostcodesUrl(),
  // And every map draws a plain local style from the same fake, never a real
  // provider's tiles (the note on `basemapStyle` in tests/e2e/_fat-geo.ts).
  BASEMAP_STYLE_URL: process.env.BASEMAP_STYLE_URL ?? fatBasemapStyleUrl(),
  // 🛑 THE SUITE MAY NOT TALK TO OPENSTREETMAP. AT ALL.
  //
  // A dead socket, on purpose: port 9 is the discard service, so a connection
  // there is refused immediately rather than hanging. Every live Nominatim
  // lookup the suite attempts therefore fails fast, and
  // `services/geocode.ts` answers "unavailable": no coordinates.
  //
  // Which means a spec that saves an address passes ONLY out of
  // `geocode_cache`, seeded with real captured answers by
  // src/db/seed-geocode-cache.ts and re-applied in _global-setup.ts. Break the
  // cache and those specs go red, rather than quietly going back to hammering a
  // free public service.
  //
  // It has to be enforced rather than trusted: Nominatim answers 429 to a user
  // agent that asks too often, for the best part of an hour, and the gate is
  // what generates that traffic, so a live lookup turns a passing tree red.
  //
  // Same caveat as the directory fake above: this reaches only a server
  // Playwright STARTS, which the gate guarantees twice over (verify refuses to
  // run while anything is listening on DEV_PORT, and the gate never reuses) and
  // a bare `bunx playwright test` against your own `bun run dev` does not.
  // No spec asks Have I Been Pwned (services/breached-passwords.ts).
  HIBP_RANGE_URL: 'off',
  NOMINATIM_BASE_URL: process.env.NOMINATIM_BASE_URL ?? 'http://127.0.0.1:9',
  // 🛑 AND NOR MAY IT TALK TO postcodes.io. Same dead socket: every postcode
  // a spec types is otherwise a real GET awaited inside the save request.
  // postcodes.io publishes no rate ceiling, so there is nothing to protect it
  // FROM, but a gate a third party can fail is not a gate whichever way it
  // fails: a 429, an outage, a laptop on a train. So the address specs pass
  // ONLY out of `geocode_cache`, seeded with the real captured answers by
  // src/db/seed-geocode-cache.ts, the same claim the Nominatim line above buys.
  //
  // This reaches the SERVER's lookups (services/geocode.ts). The type-ahead's
  // own requests come from the reader's browser, a different path this line
  // does not reach.
  POSTCODES_IO_BASE_URL: process.env.POSTCODES_IO_BASE_URL ?? 'http://127.0.0.1:9',
  // 🛑 AND ASTRO MAY NOT PHONE HOME EITHER. Without this, both servers POST to
  // telemetry.astro.build on every gate and every CI run. It is not a
  // correctness risk in the way the two geocoders are (nothing waits on it), but
  // it is a third party the gate talks to for no benefit to the Society, and
  // Astro's own opt-out is one variable. `scripts/lib/gate-env.ts` sets it for
  // the gate and CI; this line covers a bare `bunx playwright test`.
  ASTRO_TELEMETRY_DISABLED: process.env.ASTRO_TELEMETRY_DISABLED ?? '1',
  // 🛑 AND THE SECOND EGRESS, WHICH IS A DIFFERENT ONE. `astro dev` also asks
  // registry.npmjs.org whether a newer Astro exists. Unlike telemetry it is
  // LOCAL ONLY: astro's own `core/dev/update-check.js` short-circuits on
  // `ci-info`'s `isCI`, so a runner never makes the call and ci.yml is right to
  // say nothing.
  //
  // The string 'true' exactly: astro compares
  // `process.env.ASTRO_DISABLE_UPDATE_CHECK !== "true"`, so '1' would leave the
  // check on. Reaches the payments server when that is `astro dev`, and any dev
  // server a bare `bunx playwright test` starts; the main server is `astro
  // preview` on a gate and has no such check.
  ASTRO_DISABLE_UPDATE_CHECK: process.env.ASTRO_DISABLE_UPDATE_CHECK ?? 'true',
};

export default defineConfig({
  testDir: './tests/e2e',
  // Runs after the webServer plugin and before any spec, so it sees whichever
  // server the suite ended up with — started or reused. See the
  // HARBOUR_NO_DEV_TOOLBAR note above.
  globalSetup: './tests/e2e/_global-setup.ts',
  fullyParallel: false,
  workers: 1,
  // The timeout is about what a FAILING run costs, not about making a green one
  // faster.
  //
  // With retries on CI, every failure costs its whole timeout TWICE, in series,
  // and a run that fails many specs on one root cause multiplies that into a job
  // many times its green length, billed against the monthly Actions allowance
  // (see the note at the top of ci.yml).
  //
  // 25s, not 60s. A passing test takes a second or two, so 25s is still an order
  // of magnitude past the mean, and the overwhelming failure mode is "a locator
  // that could never appear": a definite answer we are simply waiting on. A
  // longer timeout does not rescue a structural failure. A genuinely slow spec
  // should say so locally with test.setTimeout() rather than everything paying
  // for it.
  timeout: 25_000,
  retries: isCI ? 1 : 0,
  // Stop after five. When a run fails this badly the failures share one cause,
  // so the sixth onwards costs 50s each to re-report the same thing, and CI
  // saves billed minutes on a bad push instead of spending them. Re-run without
  // the cap (`bunx playwright test`) when the full list is wanted.
  maxFailures: isCI ? 5 : 0,
  // 🛑 A FLAKE IS A FAILURE ON THE RELEASE. With `retries: 1` and no such flag, a
  // spec that failed and passed on the retry would be reported "flaky", the job
  // would go green, and `if: failure()` would keep no report artefact, so the
  // one run that had evidence would discard it. The release is the run that
  // deploys.
  //
  // Local stays off: with `retries: 0` there is nothing to be flaky, and the
  // option would have nothing to say.
  failOnFlakyTests: isCI,
  reporter: [
    ['list'],
    ['html', { outputFolder: `./${e2eReportDir(SHARD)}` }],
    // 🛑 THE MACHINE-READABLE ONE, AND IT IS LOAD-BEARING. `bun run verify` reads
    // it after the e2e step to find tests that SKIPPED THEMSELVES: Playwright
    // exits 0 over a skip, so without it the verdict line could not tell a suite
    // that ran from one that declined. scripts/lib/e2e-skips.ts owns the path and
    // the allow-list; it fails the gate if this reporter goes missing, rather than
    // passing over the silence.
    ['json', { outputFile: e2eSummaryPath(SHARD) }],
  ],
  outputDir: `./${e2eResultsDir(SHARD)}`,
  use: {
    baseURL,
    screenshot: 'only-on-failure',
    // 🛑 THE LOCAL GATE KEEPS A TRACE, AND IT IS THE ONLY GATE THERE IS.
    // GitHub does not run the suite on pull requests, so `off` here would mean a
    // red that cannot be opened. When a page dies, Playwright can capture neither
    // a snapshot nor a screenshot despite `screenshot: 'only-on-failure'` above;
    // a trace still shows it.
    //
    // `retain-on-failure`, not `on`: every test is recorded and the recording is
    // DISCARDED when it passes, so a green run leaves nothing behind. CI keeps
    // `on-first-retry` because it has `retries: 1` and this one does not.
    //
    // The cost is about 55ms a test, measured as interleaved pairs of the same
    // file rather than two gates apart (a gate's e2e wall clock varies by minutes
    // with the box's load). The three shards run CONCURRENTLY and each carries a
    // third of the suite, so the gate's e2e wall clock grows by one shard's share.
    trace: isCI ? 'on-first-retry' : 'retain-on-failure',
    // 🛑 A PLAIN VIEWPORT IS LAID OUT AT THE WIDTH IT NAMES. Without this,
    // global.css's `scrollbar-gutter: stable` and headless Chromium's classic
    // scrollbars lay a 1280 viewport out at 1265 and a 375 one at 360, while
    // `documentElement.clientWidth` says the full width. A launch flag, so it
    // reaches every context, `browser.newContext()` in a spec included.
    // scripts/lib/shot-chrome.ts has the why and the shots' twin;
    // tests/unit/shot-chrome.test.ts pins the flag.
    launchOptions: { args: [...E2E_LAUNCH_ARGS] },
  },
  // Auto-start the app locally; skip when testing a remote deployment.
  webServer: remote
    ? undefined
    : [
        {
          // 🛑 THE PRODUCTION BUILD WHENEVER THIS IS A GATE: CI's e2e job and
          // `bun run verify` alike. Both set HARBOUR_E2E_PROD_BUILD, both run
          // `bun run build` before the suite (it is already a verify step), so
          // the preview serves dist/.
          //
          // The dev server also degrades under a long serial run, so this is
          // faster as well as truer.
          //
          // The port is passed rather than left to astro.config so the two
          // servers cannot race to claim the configured default: whichever
          // started first would take it and the other would be left with nothing
          // to bind. On a runner DEV_PORT is unset and this is 4321.
          //
          // 🛑 AND THE PREVIEW IS STARTED BY A SCRIPT RATHER THAN BY `astro
          // preview`, BECAUSE THE CLI ALLOWS ONE PER PROJECT. Astro 7 keeps a
          // per-COMMAND lock (`.astro/dev.json`, `.astro/preview.json`) and
          // refuses a second server of the same kind on ANY port. `astro dev`
          // has `--ignore-lock` for it, which is why the payments server below
          // carries one; `astro preview` has only `--force`, which KILLS the
          // other server, i.e. another shard's.
          //
          // The gate runs three shards in one checkout, so three previews start
          // at once. `scripts/dev/e2e-preview.ts` calls the same `preview()` the
          // CLI calls and writes no lock file: two concurrent CLI previews refuse
          // with "Another astro preview server is already running", two
          // concurrent script ones both serve 200.
          //
          // 🛑 AND IT IS THE COMMAND ON BOTH SIDES. This file is one file, so CI
          // runs it too, which is the point: the gate and the release must
          // serve the same bytes from the same server, the whole reason
          // HARBOUR_E2E_PROD_BUILD exists. `node`, not `bun`, because
          // `bun run preview` hands a node-shebang binary to node and the suite
          // previews under node; changing the runtime under the suite is a
          // separate decision (docs/conventions.md).
          command: PROD_BUILD
            ? `node ${PREVIEW_SCRIPT} --port ${DEV_PORT} --out-dir ${OUT_DIR}`
            : `bun run dev -- --port ${DEV_PORT} --ignore-lock`,
          url: baseURL,
          // 🛑 NEVER REUSE ON A GATE. Playwright returns early when the URL
          // already answers and then never runs the command, so NONE of
          // serverEnv would be applied — see the long note in
          // scripts/dev/verify.ts step 3. Verify already refuses to start while
          // anything is listening on DEV_PORT; this is the same rule stated
          // where Playwright can enforce it, and it means a race the preflight
          // missed fails loudly instead of testing somebody else's server.
          reuseExistingServer: !PROD_BUILD,
          timeout: 120_000,
          env: serverEnv,
        },
        {
          // 🛑 A PREVIEW TOO, ON A GATE. `e2e-preview.ts` does not take the astro
          // preview CLI's one-server-per-project lock, so the same build can be
          // previewed on as many ports as there are shards.
          //
          // And `astro dev` here would not survive a sharded gate. The gate
          // deletes `node_modules/.vite` immediately before the e2e phase, so
          // three `astro dev` would cold-start Vite in one project at the same
          // instant and die five seconds in:
          //
          //   [WebServer] Class extends value undefined is not a constructor or null
          //     at astro/dist/core/app/app.js:2:19
          //     at ModuleRunner.directRequest (vite/dist/node/module-runner.js)
          //
          // A preview has no dependency optimiser and no module runner, so the
          // whole class goes with it, and three fewer Vite processes is a kinder
          // load shape for a machine running several sessions. These specs drive
          // the PRODUCTION build, like every other spec on a gate.
          //
          // `astro dev` stays for the non-gate path (a bare `bunx playwright
          // test` against a tree nobody has built) with `--ignore-lock`,
          // because Astro 7 refuses a SECOND `astro dev` in the same project on
          // any port and a session running one spec by hand usually has its own
          // `bun run dev` holding `.astro/dev.json`.
          command: PROD_BUILD
            ? `node ${PREVIEW_SCRIPT} --port ${PAYMENTS_PORT} --out-dir ${OUT_DIR}`
            : `bun run dev -- --port ${PAYMENTS_PORT} --ignore-lock`,
          url: paymentsURL,
          reuseExistingServer: !PROD_BUILD,
          timeout: 120_000,
          env: {
            ...serverEnv,
            STRIPE_SECRET_KEY: 'sk_test_e2e_never_called',
            // 🛑 AND IT MAY NOT REACH api.stripe.com. The fake key alone is a fact
            // about STRIPE'S authentication, not about this suite: a request that
            // got out would come back 401, but only after a real DNS-resolved,
            // TLS-terminated request to a third party, and it protects nothing on
            // a machine that happens to have a working key in its environment.
            //
            // It is reachable, not theoretical: `src/db/seed.ts` gives
            // `uk-member` a stripePriceId so a priced tier exists for this
            // project at all, and a join POST for it passes every guard in
            // `startJoin` and lands on `checkout.sessions.create`.
            //
            // So the client is pointed at a local stub that refuses everything
            // with Stripe's own error envelope. `getStripe()` reads this
            // (src/services/stripe.ts → parseStripeApiBase), and a malformed
            // value THROWS rather than falling back to api.stripe.com.
            STRIPE_API_BASE: stripeStubUrl(),
          },
        },
        {
          // The stub itself. Third server, and the cheapest of the three: one
          // Bun process, no build, no database.
          command: `bun tests/e2e/_stripe-stub.ts --port ${stripeStubPort()}`,
          // Polled at the CONTROL path, because every other path 400s on
          // purpose and a health check is not the exception this stub makes.
          url: `${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`,
          // Same rule as its neighbours. A reused stub carrying an earlier run's
          // log is harmless — the spec clears the log before it arranges
          // anything, per tests/e2e/CLAUDE.md.
          reuseExistingServer: !PROD_BUILD,
          timeout: 30_000,
          env: serverEnv,
        },
        {
          // Find a therapist's fake geocoder and postcodes.io
          // (tests/e2e/_fat-geo.ts). One Bun process, no build, no database.
          // Polled at its control path, which answers 200 whatever its mode.
          command: `bun tests/e2e/_fat-geo.ts --port ${fatGeoPort()}`,
          url: `${fatGeoUrl()}${FAT_GEO_CONTROL_PATH}`,
          reuseExistingServer: !PROD_BUILD,
          timeout: 30_000,
          env: serverEnv,
        },
      ],
  projects: [
    {
      name: 'chromium',
      // Everything except the payments specs, against the server with Stripe
      // dormant.
      testIgnore: /payments\//,
      use: { ...devices['Desktop Chrome'], deviceScaleFactor: 2 },
    },
    {
      name: 'payments',
      testMatch: /payments\/.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], deviceScaleFactor: 2, baseURL: paymentsURL },
    },
  ],
});
