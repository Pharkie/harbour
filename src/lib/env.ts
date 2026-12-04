// The one env reader the services share. Reads across the Bun/Node runtime
// (process.env) and the Astro/Vite runtime where .env is loaded onto
// import.meta.env.
//
// BOTH sources are guarded, because neither is always there.
//
// `process` is undefined in the client bundle (e.g. email-templates.ts → the
// admin campaign preview), where only PUBLIC_* vars exist, on import.meta.env.
//
// And `import.meta.env` is undefined when a plain Bun/Node process imports this
// module outside Vite/Astro, which the Playwright specs do: they reach
// lib/org.ts, and org.ts reads an env var at module load.
//
// 🛑 AND AN EMPTY STRING IS "UNSET", because that is what a compose file means
// by it. `deploy/docker-compose.yml` has no `env_file`: every optional variable
// is passed as `${VAR:-}`, which on a box that has not been switched on arrives
// as a variable that is PRESENT and EMPTY. Returning `""` from here would make
// every `env("X") ?? "default"` in the codebase resolve to `""` rather than to
// its default — `AWS_REGION` becoming `https://email..amazonaws.com`,
// `EMAIL_FROM` an empty From header, `PUBLIC_BASE_URL` making every link in
// every email relative, `OIDC_ISSUER` an empty issuer.
//
// `Boolean(x)` and `x === "true"` callers are unaffected — empty is falsy for
// them. This only changes what a `??` default does, and there it is the answer
// the compose file meant.

import { basemapStyles, type BasemapStyles } from "./basemap.js";
import { siteConfig } from "../site/config.js";

export function env(name: string): string | undefined {
  const fromProcess = typeof process !== "undefined" ? process.env[name] : undefined;
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess;
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const fromMeta = metaEnv?.[name];
  return fromMeta === "" ? undefined : fromMeta;
}

/** Absolute base URL for links in emails, feeds and Crossref resources.
 *  One fallback for every service. */
// Dev falls back to THIS worktree's own server, not the beta: the beta sits
// behind basic auth, so an email preview's logo <img> pointed there gets a 401
// and renders broken in every dev preview.
export const baseUrl = (): string =>
  env("PUBLIC_BASE_URL") ??
  (typeof import.meta !== "undefined" && import.meta.env?.DEV
    ? `http://localhost:${env("DEV_PORT") ?? "4321"}`
    : `https://${publicHost()}`);

/** The first public host, as `org.ts` derives ORG_PUBLIC_HOSTS[0]. Read from the
 *  site configuration directly: `org.ts` imports this module, so importing it
 *  back would be a cycle. */
const publicHost = (): string => {
  const sub = siteConfig.hosts.publicSubdomains[0] ?? null;
  return sub === null ? siteConfig.org.domain : `${sub}.${siteConfig.org.domain}`;
};

/**
 * The basemap the maps draw: OpenFreeMap, or CARTO when
 * `PUBLIC_CARTO_BASEMAP_KEY` is set (src/lib/basemap.ts). `BASEMAP_STYLE_URL`
 * replaces both with one local style, and only the e2e suite sets it.
 *
 * Here rather than inline in the two pages that mount a map, so the variable
 * NAMES have one home. Two pages spelling them out separately is one typo away
 * from a map that works in the admin and not in public, and an env-var typo
 * fails the way they always do: silently, and only where the variable is set.
 *
 * Callers must be server-side (an Astro page), because the map islands are
 * `client:only` and a client-bundle read would inline at image build time. See
 * the `basemap` prop on DirectoryExplore for why that breaks.
 */
export const basemap = (): BasemapStyles => basemapStyles(env("PUBLIC_CARTO_BASEMAP_KEY"), env("BASEMAP_STYLE_URL"));
