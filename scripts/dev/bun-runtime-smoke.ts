#!/usr/bin/env bun
/**
 * START THE BUILT APP THE WAY PRODUCTION STARTS IT, ONCE, AND ASK IT FOR TWO PAGES.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * 🛑 WITHOUT THIS NEITHER THE GATE NOR CI RUNS THE BUILT APP UNDER BUN, the
 * runtime production uses. `playwright.config.ts` previews the build under
 * `node` (scripts/dev/e2e-preview.ts calls the same `preview()` as `astro
 * preview`, which does `await import(serverEntrypoint)` in-process), so the
 * port's owner is `node`, not `bun`. `Dockerfile:139` is
 * `CMD ["bun", "./dist/server/entry.mjs"]`.
 *
 * That gap is not theoretical. Node inherits an assigned `process.env` and Bun
 * does not, and that class of runtime disagreement passes every test that does
 * not run the runtime. A module reading `process.env` at load, a Node-only API,
 * a stream shape: the first anyone would hear of it is the container refusing
 * to serve after a deploy.
 *
 * So: ~2 seconds, after the build, on a port nothing else claims. It is a SMOKE
 * test and it is meant to stay one — it proves the entrypoint boots under Bun
 * and answers, which is the claim nothing else in the gate makes. The e2e suite
 * remains what tests the product.
 *
 * ── WHY AN OS-ASSIGNED PORT ─────────────────────────────────────────────────
 * Nothing outside this script needs to find the server, so the OS picks a free
 * port (scripts/lib/free-port.ts) rather than this deriving one from DEV_PORT.
 * The ports beside DEV_PORT belong to other checkouts: `scripts/dev/worktree-db.ts`
 * hands out DEV_PORT and DEV_PORT+1 in pairs, so +2 is the next checkout's dev
 * server. Bound there, the smoke is a foreign holder to that checkout's
 * `dev:ready` (HELD), and with that server up it reads the neighbour's 200 as
 * its own. It also refuses if the listener is not the process it started.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import { freePort } from "../lib/free-port.js";
import { portOwner } from "../lib/port-owner.js";

const ENTRY = "./dist/server/entry.mjs";
const PATHS = ["/", "/sign-in"];
const BOOT_TIMEOUT_MS = 20_000;

if (!existsSync(ENTRY)) {
  console.error(`\n🛑 ${ENTRY} does not exist. This step runs AFTER \`bun run build\` — check the STEPS order in scripts/dev/verify.ts.\n`);
  process.exit(1);
}

const port = await freePort();

// 🛑 THE RUNTIME IS THE POINT, so name it rather than inferring it. `bun` here,
// with the entrypoint as a plain argument, is byte-for-byte the Dockerfile's CMD.
const server = spawn("bun", [ENTRY], {
  env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
server.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
server.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));

/** Did it die before it served anything? A crash at import time is the failure
 *  this exists to catch, and it looks like a connection refused unless we watch. */
type Exit = { code: number | null; signal: string | null };
let exited: Exit | null = null;
server.on("exit", (code, signal) => (exited = { code, signal }));
// Read through a function: TypeScript's control-flow analysis narrows `exited`
// to `null` at every use, because the only assignment it can see is in a
// callback it cannot prove has run.
const diedAlready = (): Exit | null => exited;

const stop = () => {
  try {
    server.kill("SIGKILL");
  } catch {
    // Already gone; nothing to do.
  }
};

const fail = (why: string): never => {
  stop();
  console.error(`\n${"═".repeat(62)}`);
  console.error(`  The production build does not run under Bun.`);
  console.error(`${"═".repeat(62)}\n`);
  console.error(`  ${why}\n`);
  console.error(`This is the runtime the Docker image uses (\`Dockerfile\` CMD: bun ./dist/server/entry.mjs)`);
  console.error(`and the ONLY step in the gate that exercises it — the e2e phase serves the same dist/`);
  console.error(`through \`astro preview\`, which hosts it inside the astro CLI's NODE process.\n`);
  console.error(`Reproduce it by hand:\n`);
  console.error(`  HOST=127.0.0.1 PORT=${port} bun ${ENTRY}\n`);
  if (log.trim()) console.error(`The server said:\n${log.trim().split("\n").slice(-30).join("\n")}\n`);
  process.exit(1);
};

const deadline = Date.now() + BOOT_TIMEOUT_MS;
let answered = false;
while (Date.now() < deadline) {
  const dead = diedAlready();
  if (dead) fail(`the server exited (code ${dead.code}, signal ${dead.signal}) before it answered.`);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    if (response.ok || response.status === 302 || response.status === 303) {
      answered = true;
      break;
    }
  } catch {
    await new Promise((r) => setTimeout(r, 250));
  }
}
if (!answered) fail(`nothing answered on 127.0.0.1:${port} within ${BOOT_TIMEOUT_MS / 1000}s.`);

// 🛑 CHECK THE RUNTIME IS THE ONE WE ASKED FOR, rather than trusting the word
// `bun` in the argv above. `bun run` silently hands a node-shebang binary to
// node, which is the whole reason `astro preview` was never Bun, so a smoke test
// that assumed its own command would be the exact failure it exists to catch.
// lsof on the Mac, /proc on Linux (the CI image has no lsof). An owner it
// cannot read FAILS the step: this check once passed in silence on GitHub.
const owner = portOwner(port);
if (!owner) fail(`could not read which process is listening on ${port}, so the runtime is unproven.`);
if (owner!.pid !== server.pid) {
  fail(`the process listening on ${port} is ${owner!.command} (pid ${owner!.pid}), not the one this started (pid ${server.pid}).`);
}
if (!/bun/.test(owner!.command)) fail(`the process listening on ${port} is ${owner!.command}, not bun.`);
console.log(`  pid ${owner!.pid} listening on ${port} is ${owner!.command}`);

for (const path of PATHS) {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    fail(`GET ${path} threw: ${(err as Error).message}`);
  }
  if (response!.status >= 500) fail(`GET ${path} answered ${response!.status}.`);
  const body = await response!.text();
  // A 500 page can still be 200 from a framework that catches its own errors, so
  // read the body rather than only the status.
  if (/Internal server error|500: Internal/i.test(body)) fail(`GET ${path} answered ${response!.status} with an error page.`);
  console.log(`  bun ${ENTRY}  GET ${path} → ${response!.status}`);
}

stop();
console.log(`\nThe production build boots and serves under Bun, which is what the image runs.`);
