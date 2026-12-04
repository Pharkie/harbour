// Serves `public/site/` at the site root: `public/site/brand/x.svg` answers at
// `/brand/x.svg`, exactly as if it sat in `public/` itself.
//
// `public/site/` is the extension point a deployment's own files go in (its
// logo, photos, documents, brand fonts), written by that deployment's compose
// step and never committed here (docs/open-source-split.md). A file there wins
// over a file of the same name in `public/`, which holds the neutral defaults
// (the Harbour favicon, a bare robots.txt).
//
//   - dev: a middleware ahead of Vite's own public-file handler;
//   - build: after Astro has copied `public/` into the client output, the
//     `site/` folder is lifted to the root and removed, so the Node adapter
//     serves the files at their root URLs with no extra code at runtime.
//
// Server code that reads one of these files from disk resolves it through
// src/services/site-files.ts, which looks in the same two places in the same order.
import { cpSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

/**
 * 🛑 THE GATED BRAND FILES ARE NOT STATIC. A static file is served ahead of the
 * middleware, so the Signed-in only gate could not stand in front of it, and
 * the brand mark is not to be seen signed out before launch. They
 * are left out here, in dev and in the build, and answered by routes instead
 * (src/pages/brand/[file].ts and siblings). The same list as
 * `GATED_BRAND_FILES` in src/lib/site-offline.ts; tests/unit/site-offline.test.ts
 * pins the two equal.
 */
export const GATED_BRAND_FILES = /** @type {string[]} */ (
  JSON.parse(readFileSync(new URL("../site/brand.json", import.meta.url), "utf8")).gatedFiles
);

const TYPES = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".css": "text/css",
};

/** @returns {import("astro").AstroIntegration} */
export default function sitePublic() {
  /** @type {URL | undefined} */
  let clientDir;
  return {
    name: "harbour:site-public",
    hooks: {
      "astro:config:setup": ({ config, updateConfig }) => {
        const siteDir = join(fileURLToPath(config.publicDir), "site");
        updateConfig({
          vite: {
            plugins: [
              {
                name: "harbour:site-public-dev",
                /** @param {import("vite").ViteDevServer} server */
                configureServer(server) {
                  server.middlewares.use((req, res, next) => {
                    if ((req.method !== "GET" && req.method !== "HEAD") || !req.url) return next();
                    let path;
                    try {
                      path = decodeURIComponent(new globalThis.URL(req.url, "http://x").pathname);
                    } catch {
                      return next();
                    }
                    if (GATED_BRAND_FILES.includes(path)) return next();
                    const file = normalize(join(siteDir, path));
                    if (!file.startsWith(siteDir + sep) || !existsSync(file)) return next();
                    const st = statSync(file);
                    if (!st.isFile()) return next();
                    const type = TYPES[/** @type {keyof typeof TYPES} */ (extname(file).toLowerCase())];
                    if (type) res.setHeader("Content-Type", type);
                    res.setHeader("Content-Length", String(st.size));
                    res.setHeader("Cache-Control", "no-cache");
                    if (req.method === "HEAD") return res.end();
                    res.end(readFileSync(file));
                  });
                },
              },
            ],
          },
        });
      },
      "astro:config:done": ({ config }) => {
        clientDir = config.build.client;
      },
      "astro:build:done": () => {
        if (!clientDir) return;
        const root = fileURLToPath(clientDir);
        const site = join(root, "site");
        if (!existsSync(site)) return;
        cpSync(site, root, { recursive: true, force: true });
        rmSync(site, { recursive: true, force: true });
        // The brand files are answered by routes, behind the middleware.
        for (const p of GATED_BRAND_FILES) rmSync(join(root, p), { force: true });
      },
    },
  };
}
