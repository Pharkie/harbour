// Astro's `security.allowedDomains`: the hosts whose `Host` header may set
// `request.url` (and whose forwarded headers are read). For any other host Astro
// answers with `localhost:<the built port>` instead.
//
// The site's own hosts, over https. A build made for a local address (a
// developer's machine, CI, an e2e run) also names the loopback hosts, on any
// port over http, so a server on another port than the one it was built with
// keeps its own address. A production image is built with no PUBLIC_BASE_URL
// (.dockerignore leaves .env out) and gets the site's hosts alone.
//
// No imports: astro.config.mjs loads this file.

export function allowedDomains(siteHosts: string[], buildBaseUrl: string | undefined): { hostname: string; protocol: string }[] {
  const site = siteHosts.map((hostname) => ({ hostname, protocol: "https" }));
  const base = buildBaseUrl && URL.canParse(buildBaseUrl) ? new URL(buildBaseUrl).hostname : "";
  if (!(base === "localhost" || base === "127.0.0.1" || base.endsWith(".localhost"))) return site;
  return [...site, ...[...new Set(["localhost", "127.0.0.1", base])].map((hostname) => ({ hostname, protocol: "http" }))];
}
