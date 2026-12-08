import { baseUrl } from "./env.js";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS } from "./org.js";

// WHICH HOSTS HARBOUR ANSWERS TO, from configuration alone.
//
// A request's `Host` header is whatever its sender wrote. Through the proxy it
// is always one of the site's own, but a caller that reaches the app directly
// (another container on the network) writes it freely, and everything built
// from `url.origin` (an emailed sign-in link, a payment's return address, the
// CSRF comparison) would follow it. So the middleware refuses a host that is
// not on this list, and every link that leaves the site takes its origin from
// `trustedOrigin`, never from the request.
//
// The list: the admin host and the public hosts of the site configuration
// (src/site/config.ts), the host of `PUBLIC_BASE_URL`, and, only where that
// base is itself a local address (a developer's machine, CI, an e2e run), the
// loopback names on any port.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isLoopbackHostname = (hostname: string): boolean => LOOPBACK.has(hostname) || hostname.endsWith(".localhost");

/** Split a Host header into hostname and port ("" when none), lower-cased. */
function splitHost(host: string): { hostname: string; port: string } | null {
  const h = host.trim().toLowerCase();
  if (!h || /[\s/\\@?#]/.test(h)) return null;
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(h);
  return m ? { hostname: m[1]!, port: m[2] ?? "" } : null;
}

/** True when this installation is configured for a local address. */
function configuredLocally(): boolean {
  try {
    return isLoopbackHostname(new URL(baseUrl()).hostname);
  } catch {
    return false;
  }
}

/** The configured base URL's host, port included, lower-cased; "" when unparseable. */
function baseHost(): string {
  try {
    return new URL(baseUrl()).host.toLowerCase();
  } catch {
    return "";
  }
}

/** The site's own hostnames, exactly as a browser sends them (no port). */
export function configuredHosts(): string[] {
  const hosts = new Set<string>([ORG_ADMIN_HOST, ...ORG_PUBLIC_HOSTS].map((h) => h.toLowerCase()));
  try {
    const base = new URL(baseUrl());
    if (!isLoopbackHostname(base.hostname)) hosts.add(base.hostname.toLowerCase());
  } catch {
    /* an unparseable base adds nothing */
  }
  return [...hosts];
}

/** Is `host` (a Host header, port included) one this installation serves? */
export function hostAllowed(host: string | null | undefined): boolean {
  const parts = host ? splitHost(host) : null;
  if (!parts) return false;
  if (isLoopbackHostname(parts.hostname)) return configuredLocally();
  // The configured base, port and all (an installation on a port, or on http).
  if (host && host.trim().toLowerCase() === baseHost()) return true;
  // Any other real host carries no port: the proxy forwards the one the
  // visitor typed (443), which browsers leave off.
  return parts.port === "" && configuredHosts().includes(parts.hostname);
}

/**
 * The origin for a link that leaves the site, from the configured host list.
 * The request's own host picks WHICH configured host (a member on the admin
 * host gets links on it); its text is never copied. A host not on the list
 * gets the base URL.
 */
export function trustedOrigin(url: URL): string {
  const parts = splitHost(url.host);
  if (!parts) return new URL(baseUrl()).origin;
  if (isLoopbackHostname(parts.hostname)) {
    return configuredLocally() ? `${url.protocol}//${parts.hostname}${parts.port ? `:${parts.port}` : ""}` : new URL(baseUrl()).origin;
  }
  // The base's own host answers with the base's scheme and port.
  if (url.host.toLowerCase() === baseHost()) return new URL(baseUrl()).origin;
  const configured = parts.port === "" ? configuredHosts().find((h) => h === parts.hostname) : undefined;
  return configured ? `https://${configured}` : new URL(baseUrl()).origin;
}

/** Paths a caller inside the network may reach by any name: the liveness probe
 *  (the deploy's smoke test and the restore check reach it by container name),
 *  which builds no link and reveals nothing. */
export const HOST_EXEMPT_PATHS: ReadonlySet<string> = new Set(["/api/health"]);
