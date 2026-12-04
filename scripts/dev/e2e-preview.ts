/**
 * `astro preview`, MINUS THE ONE-SERVER LOCK. Run under node, by
 * playwright.config.ts's `webServer`, on both the gate and the release.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * 🛑 `astro preview` REFUSES A SECOND PREVIEW IN THE SAME PROJECT, ON ANY PORT.
 * With two `bun run preview` on 14901 and 14902:
 *
 *   Another astro preview server is already running.
 *     URL:  http://localhost:14901
 *     PID:  27107
 *
 * `node_modules/astro/dist/cli/preview/index.js` calls
 * `checkExistingServer(root, "preview")` before it starts anything and throws
 * when a live lock is found at `.astro/preview.json`. `astro dev` has
 * `--ignore-lock` for exactly this — which is why the payments server in
 * playwright.config.ts already carries it — and `astro preview` has no such
 * flag: only `--force`, which KILLS the other server, i.e. the other shard's.
 *
 * Sharding the gate's e2e phase means three previewed production builds in one
 * checkout at once, so the lock had to go. It is a feature of the CLI WRAPPER,
 * not of the server: the CLI parses flags, takes the lock, and calls
 * `preview(inlineConfig)` from `astro/dist/core/preview/index.js`. This calls
 * the same function with the same two settings the flags would have produced,
 * and writes no lock file.
 *
 * ── AND IT IS THE COMMAND ON BOTH SIDES, DELIBERATELY ───────────────────────
 * playwright.config.ts is one file, so CI runs this too. That is the point: the
 * gate and the release must serve the same bytes from the same server, which is
 * the whole reason HARBOUR_E2E_PROD_BUILD exists (scripts/lib/gate-env.ts). A
 * runner would be happy with the CLI (it runs one shard per machine and has no
 * lock to collide with), but two commands for one job is how the gate and the
 * release come to serve different things.
 *
 * ── NODE, NOT BUN, AND THAT IS NOT AN OVERSIGHT ─────────────────────────────
 * `bun run preview` hands `node_modules/.bin/astro` — a node shebang — to node,
 * so the suite previews under node (`lsof` on the e2e port reports `node`,
 * written up in docs/conventions.md). Starting this with `bun` would quietly
 * change the runtime
 * under the whole suite, which is a separate decision with its own risks — the
 * Stripe webhook that threw only under Bun is the family. `bun scripts/dev/
 * bun-runtime-smoke.ts` is where the gate covers the runtime the image uses.
 *
 * Node 23.6+ runs a `.ts` entrypoint by stripping the types, so this file needs
 * no build step. Keep every annotation in it ERASABLE — no `enum`, no
 * `namespace`, no parameter properties — or node will refuse it.
 */
import type { Server } from "node:http";

import { preview } from "astro";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

const port = Number(flag("port"));
if (!port) {
  console.error("scripts/dev/e2e-preview.ts: --port <n> is required — the caller owns the port, not astro.config.mjs.");
  process.exit(1);
}

// 🛑 WHICH BUILD, BECAUSE A SHARDED GATE HAS MORE THAN ONE. `PUBLIC_BASE_URL` is
// baked into the client bundle, so a build belongs to the port it was built for
// — see shardOutDir() in scripts/lib/e2e-shards.ts. Defaults to `dist`, which is what CI, shard 1 and a by-hand
// preview all want.
const outDir = flag("out-dir") ?? "dist";

// `root` explicitly: the CLI resolves it from `--root` or the cwd, and a server
// that inferred a different root from the one the build wrote into would fail
// with "does not exist. Did you run astro build?" rather than saying so.
const server = await preview({ root: process.cwd(), outDir, server: { port } });

// 🛑 NO IDLE TIMEOUT ON A KEPT-ALIVE CONNECTION, BECAUSE THE SUITE'S API CLIENT
// CANNOT SEE ONE.
//
// Node's server closes an idle keep-alive socket 6 s after its last response:
// the 5 s it advertises (`Keep-Alive: timeout=5`) plus the 1 s buffer Node 24
// adds (HTTP_SERVER_KEEP_ALIVE_TIMEOUT_BUFFER in lib/_http_server.js). Node's
// client agent lowers its OWN timeout to that hint, but only a timeout it
// already has, and Playwright's `page.request` rides one module-level agent
// created with `{ keepAlive: true }` and no timeout. So it keeps the socket, and
// a `page.request` fired about six seconds after that worker's previous one
// writes onto a socket the server is closing: `read ECONNRESET`.
//
// A spec whose first line after sign-in is `page.request.get`, behind about
// 5.5 s of tests in the shard that make no API call, fires at that boundary.
// With Playwright's own client against a plain Node server, requests reset at
// 5,990–6,005 ms of idle and at no other gap.
//
// Zero turns the idle close off, so there is no boundary to land on. The
// sockets close when the worker or the browser context lets them go.
const httpServer = (server as unknown as { server?: Server }).server;
if (!httpServer || typeof httpServer.keepAliveTimeout !== "number") {
  console.error(
    "scripts/dev/e2e-preview.ts: @astrojs/node's preview no longer returns its http.Server as `.server`, " +
      "so keepAliveTimeout cannot be switched off. Read the note above that line before removing it.",
  );
  process.exit(1);
}
httpServer.keepAliveTimeout = 0;

// 🛑 STOP THE SERVER ON A SIGNAL, WHICH THE CLI GETS FOR FREE AND THIS DOES NOT.
// Playwright terminates a `webServer` by signalling it, and a preview that
// ignores that leaves a listener on the shard's port — which the NEXT gate then
// refuses to start over, naming a port nobody can account for. Not registered
// for SIGKILL, which cannot be caught by anything.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void server.stop().finally(() => process.exit(0));
  });
}
