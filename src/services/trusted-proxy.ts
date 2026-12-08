import { lookup } from "node:dns/promises";

import { env } from "../lib/env.js";

// WHO MAY TELL US A VISITOR'S ADDRESS.
//
// Behind the proxy the visitor is the last `X-Forwarded-For` entry, because
// the proxy appends the socket peer it saw. A caller that reaches the app
// directly (another container on the network) writes that header itself, so
// the entry is only believed when the connection came from the proxy. The
// proxy's addresses are looked up by name (`TRUSTED_PROXY_HOSTS`, default
// `caddy`, its service name on the shared network), because a container's
// address changes with every recreate.
//
// Until that lookup has answered (the first moments after a start, a machine
// with no such name: a developer's, CI) the answer is `null` and the header
// is read as before. A name that resolves narrows the trust; one that does
// not leaves it as it was, so a wrong name never puts every visitor behind
// one address.

let known: Set<string> | null = null;
let started = false;

/** `::ffff:198.51.100.4` and `198.51.100.4` are one address. */
export const normaliseAddress = (a: string): string => a.trim().toLowerCase().replace(/^::ffff:/, "");

/** The proxy's addresses, or null when they are not known. */
export const trustedProxyAddresses = (): ReadonlySet<string> | null => known;

/** For tests, and for the refresh below. */
export function setTrustedProxyAddresses(addresses: readonly string[] | null): void {
  known = addresses && addresses.length > 0 ? new Set(addresses.map(normaliseAddress)) : null;
}

/** Is `peer`, the connection's own address, one that may set the forwarded address? True when the proxy's addresses are not known. */
export function peerMaySetForwardedFor(peer: string | undefined): boolean {
  if (!known) return true;
  return peer !== undefined && known.has(normaliseAddress(peer));
}

export async function refreshTrustedProxies(resolve: (name: string) => Promise<{ address: string }[]> = (n) => lookup(n, { all: true })): Promise<void> {
  const names = (env("TRUSTED_PROXY_HOSTS") ?? "caddy").split(",").map((n) => n.trim()).filter(Boolean);
  const found: string[] = [];
  for (const name of names) {
    try {
      found.push(...(await resolve(name)).map((r) => r.address));
    } catch {
      /* no such name here */
    }
  }
  setTrustedProxyAddresses(found);
}

/** Keep the proxy's addresses current, once per process. Production only. */
export function startTrustedProxyWatch(): void {
  if (started) return;
  started = true;
  void refreshTrustedProxies();
  setInterval(() => void refreshTrustedProxies(), 60_000).unref();
}
