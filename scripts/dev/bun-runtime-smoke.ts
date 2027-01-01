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
 * `CMD [… "bun", "./dist/server/entry.mjs"]`, and this runs that line as it is.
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { freePort } from "../lib/free-port.js";
import { portOwner } from "../lib/port-owner.js";

const ENTRY = "./dist/server/entry.mjs";
/** The image's own start line. */
const [start, ...args] = JSON.parse(readFileSync("Dockerfile", "utf8").match(/^CMD (\[.*\])$/m)![1]!) as [string, ...string[]];
const PATHS = ["/", "/sign-in"];
const BOOT_TIMEOUT_MS = 20_000;

if (!existsSync(ENTRY)) {
  console.error(`\n🛑 ${ENTRY} does not exist. This step runs AFTER \`bun run build\` — check the STEPS order in scripts/dev/verify.ts.\n`);
  process.exit(1);
}

const port = await freePort();

// Two pictures, for the check that a full connection makes the app wait.
const uploads = mkdtempSync(join(tmpdir(), "harbour-smoke-"));
const BIG = 40_000_000;
const pictures = ["00000000-0000-4000-8000-000000000001.png", "00000000-0000-4000-8000-000000000002.png"] as const;
mkdirSync(join(uploads, "campaign-images"));
for (const name of pictures) writeFileSync(join(uploads, "campaign-images", name), new Uint8Array(BIG).fill(7));
process.on("exit", () => rmSync(uploads, { recursive: true, force: true }));

// 🛑 THE RUNTIME IS THE POINT, so name it rather than inferring it. `bun` here,
// with the entrypoint as a plain argument, is byte-for-byte the Dockerfile's CMD.
const server = spawn(start, args, {
  env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), STORAGE_DIR: uploads, R2_ACCOUNT_ID: "", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "" },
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
  console.error(`This is the runtime the Docker image uses (\`Dockerfile\` CMD: ${start} ${args.join(" ")})`);
  console.error(`and the ONLY step in the gate that exercises it — the e2e phase serves the same dist/`);
  console.error(`through \`astro preview\`, which hosts it inside the astro CLI's NODE process.\n`);
  console.error(`Reproduce it by hand:\n`);
  console.error(`  HOST=127.0.0.1 PORT=${port} ${start} ${args.join(" ")}\n`);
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

/** How much of a picture arrives for a visitor who stops reading for two seconds, and what happens then. */
const pausedRead = (name: string, meanwhile: () => void): Promise<number> =>
  new Promise((done, failed) => {
    let got = 0;
    let head = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET /campaign-images/${name} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    socket.once("data", () => {
      socket.pause();
      setTimeout(() => (meanwhile(), socket.resume()), 2000);
    });
    socket.on("data", (chunk: Buffer) => {
      if (head.includes("\r\n\r\n")) got += chunk.length;
      else {
        head += chunk.toString("latin1");
        got = Math.max(0, head.length - head.indexOf("\r\n\r\n") - 4);
      }
    });
    socket.on("error", () => {}); // cut short is an answer here
    socket.on("close", () => (head.includes(" 200 ") && head.toLowerCase().includes(`content-length: ${BIG}`) ? done(got) : failed(new Error(head.slice(0, 300)))));
    setTimeout(() => failed(new Error(`only ${got} bytes in 30 s`)), 30_000).unref();
  });

// 🛑 The app must wait for the visitor (`waitForTheReader` in scripts/lib/wait-for-the-reader.mjs).
// Seen from outside: a file replaced while they read nothing. An app that waited has most of it still to read, finds
// another file there and cuts the answer short; one that did not had read it all.
try {
  const whole = await pausedRead(pictures[0], () => {});
  if (whole !== BIG) fail(`a picture read after a pause came to ${whole} bytes, not ${BIG}.`);
  const cut = await pausedRead(pictures[1], () => writeFileSync(join(uploads, "campaign-images", pictures[1]), new Uint8Array(BIG).fill(8)));
  if (cut >= BIG) fail("the app no longer waits for a visitor who has paused (waitForTheReader in scripts/lib/wait-for-the-reader.mjs).");
  console.log(`  a full connection makes it wait: ${whole} bytes after a pause, ${cut} when the file was replaced`);
} catch (err) {
  fail(`reading a picture with a pause: ${(err as Error).message}`);
}

stop();
console.log(`\nThe production build boots and serves under Bun, which is what the image runs.`);
