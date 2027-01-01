// @ts-check
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { URL, fileURLToPath } from "node:url";

import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";

import { describeHolder, portHolders, unaskedLine } from "./scripts/lib/port-holder.mjs";
import { composeSite } from "./scripts/lib/compose-site.mjs";
import sitePublic from "./src/integrations/site-public.mjs";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS, UMAMI } from "./src/lib/org.ts";
import { allowedDomains } from "./src/lib/allowed-domains.ts";

// The Society's own files (logo, photos, documents, brand fonts) live in the
// overlay, site/sea/public/, and are copied into public/site/ here, before dev,
// build or check reads public/ (docs/open-source-split.md, phase 3).
composeSite();

// Where node_modules ACTUALLY lives, following symlinks and walking up.
//
// In a git worktree whose dependencies resolve to the main checkout, OUTSIDE
// Vite's root, Vite's server.fs guard 403s /@fs/…/node_modules/@astrojs/react/
// dist/client.js: the admin island never hydrates and /admin renders blank with
// nothing useful in the server log, which looks exactly like a broken build.
//
// Walks up rather than requiring a local symlink, so a fresh worktree works
// with no setup step. Dev server only: `fs.allow` does nothing in a build.
const projectRoot = dirname(fileURLToPath(import.meta.url));
const realNodeModules = (() => {
  let dir = projectRoot;
  for (let up = 0; up < 6; up++) {
    const candidate = join(dir, "node_modules");
    if (existsSync(join(candidate, "astro"))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
})();

// The dev-server port for THIS checkout.
//
// 🛑 One port per checkout. playwright.config.ts sets `reuseExistingServer`, so
// a second session's e2e run on a shared port does not fail with "port in
// use": it ATTACHES to the first session's dev server and runs against that
// session's database and uploads. See allocatePort in
// scripts/dev/worktree-db.ts.
//
// `bun run db:worktree` writes DEV_PORT into a linked worktree's .env and leaves
// the primary checkout without one, so the primary stays on 4321, which is what
// every doc points at and what CI sets PUBLIC_BASE_URL to. Read from the FILE as
// well as from the environment: this config is loaded before anything guarantees
// .env has been read into process.env, and a port that silently falls back to
// 4321 would attach to another session's server.
const setting = (/** @type {string} */ name) => {
  // globalThis.process, not bare `process`: eslint gives node globals to
  // **/*.{ts,tsx} only (eslint.config.js), and this file is .mjs.
  const fromEnv = globalThis.process?.env?.[name];
  if (fromEnv) return fromEnv;
  try {
    const line = readFileSync(join(projectRoot, ".env"), "utf8")
      .split("\n")
      .find((l) => new RegExp(`^\\s*${name}\\s*=`).test(l));
    return line?.slice(line.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2") || undefined;
  } catch {
    return undefined;
  }
};
const devPort = (() => {
  const port = Number(setting("DEV_PORT"));
  return Number.isInteger(port) && port > 0 ? port : undefined;
})();

// 🛑 THE DEV SERVER TAKES ITS PORT OR NONE (`strictPort`, below). Vite's
// default, given a taken port, is to log "Port N is in use, trying another
// one..." and bind the next free one: this checkout's payments e2e port
// (DEV_PORT+1), or another checkout's. Whatever held the real port goes on
// answering there, so `dev:ready` and every shoot talk to it, with no error.
// Strict, the server stops instead, and this plugin names what holds the port
// (scripts/lib/port-holder.mjs). `astro preview` and the built server already
// bind exactly their port or fail (@astrojs/node's preview.js and
// standalone.js have no fallback), so there is no preview setting to make.
const nameThePortHolder = {
  name: "harbour:name-the-port-holder",
  /** @param {import("vite").ViteDevServer} server */
  configureServer(server) {
    const port = server.config.server.port;
    const http = /** @type {import("node:events").EventEmitter | null} */ (server.httpServer);
    http?.on("error", (/** @type {NodeJS.ErrnoException} */ err) => {
      if (err.code !== "EADDRINUSE" || !port) return;
      const found = portHolders(port);
      const holder = "holders" in found ? found.holders[0] : undefined;
      server.config.logger.error(
        `${"unasked" in found ? unaskedLine(port, found.unasked) : describeHolder(port, holder)}.\n` +
          `This dev server takes port ${port} or none, so it is not starting. If that is this checkout's own server, use it;\n` +
          `otherwise stop it by PID${holder ? ` (lsof -a -d cwd -p ${holder.pid} first)` : ""}, or ask whoever owns it.\n`,
      );
    });
  },
};

// Astro sends an answer's pieces as fast as they can be read. These make it send the
// next when the visitor's connection has room, and end an answer that fails part way
// without adding words to it: in the last bytes of a file they could pass for the rest.
//
// An Astro that words this differently fails the build. Drop all this once Astro's
// writeResponse waits for `drain` itself and ends a failed answer without a word:
// take it out, build, and scripts/dev/bun-runtime-smoke.ts says whether it waits.
// Nobody had reported it to Astro when this was written (January 2027).
/** @type {[string, string][]} */
const WAITS = [
  [
    "destination.write(result.value);",
    `if (!destination.write(result.value)) await new Promise((resolve) => {
				const go = () => { destination.off("drain", go); destination.off("close", go); resolve(); };
				destination.on("drain", go);
				destination.on("close", go);
				if (destination.destroyed) go();
			});`,
  ],
  [
    `destination.write("Internal server error", () => {
			err instanceof Error ? destination.destroy(err) : destination.destroy();
		});`,
    "err instanceof Error ? destination.destroy(err) : destination.destroy();",
  ],
];
/** @type {import("vite").Plugin} */
const waitForTheReader = {
  name: "harbour:wait-for-the-reader",
  transform(code, id) {
    if (!/[/]astro[/]dist[/]core[/]app[/]node[.]js/.test(id)) return;
    return WAITS.reduce((text, [from, to]) => {
      if (text.split(from).length !== 2) throw new Error(`${id} no longer has: ${from}`);
      return text.replace(from, () => to);
    }, code);
  },
};

// Single app (D1/D4):
//  - Astro MPA pages for the public site + journal (fast, SEO, zero-JS default);
//  - React islands for interactivity where needed;
//  - a client-only React SPA for the /admin member-CRM (one island, full app).
// Runtime is Bun (D2) via the Node adapter; Bun is Node-compatible.
export default defineConfig({
  output: "server",
  trailingSlash: "never",
  // Only set in a linked worktree; the primary keeps Astro's default 4321.
  ...(devPort ? { server: { port: devPort } } : {}),
  adapter: node({ mode: "standalone" }),
  integrations: [react(), sitePublic()],
  // 🛑 NO DEV TOOLBAR UNDER PLAYWRIGHT. CI serves the production build, which
  // has no toolbar, so a local spec run under one works around an overlay no
  // runner has: it swallows clicks and paints over full-page screenshots.
  //
  // Set by playwright.config.ts's serverEnv, so it reaches a server PLAYWRIGHT
  // starts and nothing else. A plain `bun run dev` keeps its toolbar: the
  // screenshot scripts drive one of those and keep their own CSS mitigation
  // (docs/conventions.md).
  //
  // `!` rather than a string: `enabled` is a strict `boolean` in Astro's config
  // type, and "" or "0" would both be truthy.
  devToolbar: { enabled: !globalThis.process?.env?.HARBOUR_NO_DEV_TOOLBAR },
  // Astro's own session store, declined. @astrojs/node wires up a filesystem
  // driver by default, but Harbour never touches `Astro.session`: auth is our own
  // cookie + `sessions` table (services/auth.ts, SESSION_COOKIE). Left on, it
  // bakes an ABSOLUTE build-machine path into dist/server/entry.mjs
  // (…/node_modules/.astro/sessions) and gives the container a write path
  // nothing reads. `false` also drops the session runtime from the SSR bundle.
  session: false,
  // No syntax highlighter, because there is no Markdown: zero .md/.mdx files and
  // no content collections. Astro 7 warns at build time that Shiki's inline
  // styles are incompatible with CSP, which is true and would matter — the whole
  // point of security.csp below is that no inline style or script goes unhashed.
  // Turning it off answers the warning honestly rather than muting it.
  markdown: { syntaxHighlight: false },
  // Behind Caddy (TLS terminated at the proxy, plain HTTP to this process), trust
  // its X-Forwarded-Proto/Host for these hosts so Astro builds an https origin.
  // Without this the default CSRF origin-check 403s every form POST (sign-in,
  // join…) and the session cookie never gets `Secure`. Hosts are added in src/site/config.ts.
  security: {
    // Every host the site configuration names (lib/org.ts): the admin's and the
    // public site's, the bare domain included from cut-over
    // (deploy/harbour-public.caddy.staged).
    // A locally built server also names loopback (src/lib/allowed-domains.ts).
    allowedDomains: allowedDomains([ORG_ADMIN_HOST, ...ORG_PUBLIC_HOSTS], setting("PUBLIC_BASE_URL")),
    // The built-in origin check 403s any form-like POST (incl. text/plain) whose
    // Origin doesn't match — which also blocks the SES→SNS webhook (server-to-
    // server, no Origin). We enforce the same CSRF check in src/middleware.ts
    // instead, exempting that one webhook path.
    checkOrigin: false,
    // Content-Security-Policy. Astro hashes every script it controls (bundled page
    // scripts + the React island hydration) and emits a strict `script-src` — the
    // XSS-hardening goal (no 'unsafe-inline' for scripts; the only inline <script>s,
    // the greeting + facet IIFEs, are plain <script> so Astro hashes them too).
    // frame-ancestors / base-uri / form-action / object-src + style-src-attr stay
    // on the response *header* (those are ignored in a <meta> CSP) — merged in
    // src/middleware.ts.
    csp: {
      // script-src keeps Astro's per-build hashes (bundled page scripts + island
      // hydration) and 'self' (the same-origin /_astro/ module files), PLUS the
      // self-hosted Umami origin from the site configuration (lib/org.ts UMAMI; none
      // when it is null) — its tracking script.js loads cross-origin, so
      // without this the strict script-src would block it. The cookieless beacon
      // Umami POSTs back rides connect-src, which is unconstrained (no
      // connect-src/default-src set). See src/components/site/Analytics.astro.
      scriptDirective: {
        resources: ["'self'", "https://challenges.cloudflare.com", ...(UMAMI ? [new URL(UMAMI.umamiScriptUrl).origin] : [])],
      },
      // style-src keeps Astro's per-build hashes for our scoped <style> blocks,
      // plus 'self'. There is no external stylesheet: the fonts are our own
      // files in public/fonts. Inline `style=` attributes ride
      // `style-src-attr 'unsafe-inline'` (added in the middleware merge).
      styleDirective: {
        resources: ["'self'"],
      },
    },
  },
  vite: {
    // 🛑 NO `@ts-expect-error` HERE while the types unify. @tailwindcss/vite's
    // Plugin type can resolve to a different copy of vite than Astro's, and an
    // unused directive is itself ts(2578), which fails the build like a real
    // error. A duplicate vite is not on its own enough to need it: the trigger is
    // ts(2345) on this line; put it back then.
    plugins: [tailwindcss(), nameThePortHolder, waitForTheReader],
    // ── THE STALE-DEP TRAP, AND WHY THIS LIST IS THE FIX ────────────────────
    //
    // Vite pre-bundles dependencies and stamps every module URL it serves with a
    // `browserHash`. Re-optimising mints a NEW browserHash, so every URL an open
    // tab is already holding stops resolving: the page 504s "Outdated Optimize
    // Dep", or hydration dies part-way with something like "jsxDEV is not a
    // function". The page looks blank and the server looks fine.
    //
    // Re-optimisation happens when Vite meets a dependency it has not
    // pre-bundled, i.e. MID-SESSION, on the first page that needs it. So the
    // cure is to declare everything the islands import, React's own entry
    // points included, and have it all optimised once at startup before any tab
    // exists to be invalidated.
    //
    // `scripts/dev/vite-cache-guard.ts` runs on every `bun run dev`: it PRINTS
    // anything Vite optimised that is missing from this list, and it clears the
    // cache outright when the dependency set has changed, at startup, when there
    // is no open tab to invalidate. So forgetting the list is noisy, not silent.
    //
    // Tiptap earns its place twice over: it is LAZILY imported (PageEditor
    // loads it on demand), so without a declaration it is first met when
    // somebody opens a page editor, which is the worst possible moment.
    optimizeDeps: {
      include: [
        "leaflet",
        "leaflet.markercluster",
        // The vector basemap: the GL renderer and the Leaflet bridge that mounts
        // it. Both are imported by DirectoryExplore, which is lazy behind a
        // Suspense boundary in the admin — so undeclared they would be met on the
        // first click of the People map, mid-session, which is the worst moment.
        "maplibre-gl",
        "@maplibre/maplibre-gl-leaflet",
        "react-router-dom",
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@astrojs/react/client.js",
        "@tanstack/react-virtual",
        "@tiptap/react",
        "@tiptap/starter-kit",
        "@tiptap/extension-link",
        "@tiptap/extension-table",
        // The page editor's own nodes (admin/page-nodes.tsx) import these
        // directly. Undeclared, they are optimised on first use and every open
        // tab goes blank mid-session.
        "@tiptap/core",
        "@tiptap/pm/model",
        "@tiptap/pm/state",
        // The slash menu's suggestion plugin. Undeclared, the first admin page to
        // open the page editor re-optimises mid-session.
        "@tiptap/suggestion",
      ],
    },
    server: {
      // See the note above nameThePortHolder.
      strictPort: true,
      // See the note above realNodeModules. Only widened when the dependencies
      // resolve outside the project root, i.e. in a worktree; a normal checkout
      // adds nothing.
      ...(realNodeModules && !realNodeModules.startsWith(projectRoot)
        ? { fs: { allow: [projectRoot, realNodeModules] } }
        : {}),
    },
  },
});
