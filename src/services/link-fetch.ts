import { lookup as dnsLookup } from "node:dns/promises";
import { checkServerIdentity, type PeerCertificate } from "node:tls";

import {
  BODY_SNIPPET_BYTES,
  blockedTarget,
  classifyLinkStatus,
  classifyThrown,
  isBotChallenge,
  isPrivateAddress,
  LINK_CHECK_USER_AGENT,
  MAX_REDIRECT_HOPS,
  movedElsewhere,
  REQUEST_TIMEOUT_MS,
  RETRY_AFTER_MS,
  worthRetrying,
  type LinkBlockReason,
  type LinkOutcome,
} from "../lib/link-check.js";

/**
 * THE ONE LINK CHECKER: the only code that asks a third party's server
 * anything on Harbour's behalf.
 *
 * Two jobs use it: the weekly broken-links report (services/content-links.ts,
 * links a content role wrote) and the monthly member-website check
 * (services/website-check.ts, any member's own "Website" field). Both call
 * `checkUrl`, so both get the same answer about the same address, classified by
 * the same rules (lib/link-check.ts).
 *
 * 🛑 THIS IS THE SSRF BOUNDARY, AND THERE IS ONE OF IT ON PURPOSE. Per request:
 *  - `blockedTarget` (lib/link-check.ts) on the address we are ABOUT to ask,
 *    at the start and again at every hop. A refusal is a decision about the
 *    address and never becomes a request.
 *  - Then the name is looked up, and refused if ANY address it resolves to is
 *    private, loopback, link-local or metadata (`isPrivateAddress`). The
 *    request then goes to the address that was judged, with the name in the
 *    `Host` header and as the TLS server name, so the name is never resolved a
 *    second time and a rebinding answer has nothing to change.
 *  - `redirect: "manual"`, and the hops walked by hand. `redirect: "follow"`
 *    hands the destination to whoever answers: an ordinary public host replying
 *    `302 Location: http://169.254.169.254/` would otherwise be obeyed without
 *    anybody asking us. Five hops at most (`MAX_REDIRECT_HOPS`).
 *  - The ten-second timeout and the honest User-Agent.
 *
 * `fetchImpl` is a parameter so no test ever reaches a real host; the
 * integration suites hand in a fetch that rewrites a public-looking hostname to
 * a helper on 127.0.0.1. Every hop goes through it, including the ones a
 * redirect produced.
 */

/** What a request is sent with. `tls` is Bun's fetch extension: the name to
 *  present and verify the certificate against when the URL carries an address. */
export type FetchInit = RequestInit & {
  tls?: { serverName?: string; checkServerIdentity?: (hostname: string, cert: PeerCertificate) => Error | undefined };
};

/** The fetch this module uses. A parameter on every entry point so no test ever
 *  touches a real host. */
export type FetchLike = (url: string, init: FetchInit) => Promise<Response>;

/** Every address a name resolves to. A parameter for the same reason. */
export type LookupLike = (hostname: string) => Promise<string[]>;

const systemLookup: LookupLike = async (hostname) => (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

/** The name to look up, or null for an address literal (`blockedTarget` has
 *  already judged those). A trailing dot is the same name. */
function nameToResolve(url: string): string | null {
  const host = new URL(url).hostname;
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return host.replace(/\.+$/, "");
}

/**
 * The request for `url`, sent to `address` rather than to whatever the name
 * resolves to next time. IPv4 is preferred when the name has both: the box
 * always reaches it, and a site with a broken AAAA record still works for a
 * browser, which falls back.
 */
function pinned(url: string, name: string, addresses: string[]): { url: string; host: string; tls: FetchInit["tls"] } {
  const address = addresses.find((a) => !a.includes(":")) ?? addresses[0]!;
  const u = new URL(url);
  const host = u.host;
  u.hostname = address.includes(":") ? `[${address}]` : address;
  const tls = u.protocol === "https:" ? { serverName: name, checkServerIdentity: (_: string, cert: PeerCertificate) => checkServerIdentity(name, cert) } : undefined;
  return { url: u.toString(), host, tls };
}

/** What walking one address came to. */
export type FetchWithinPolicyResult =
  /** Refused by the address policy before any request, or after too many hops. */
  | { kind: "refused"; reason: LinkBlockReason }
  /** The platform threw: DNS, connection refused, TLS, our own timeout. */
  | { kind: "threw"; error: unknown }
  /** A response that is not a redirect we could follow — a 2xx, a 4xx, a 5xx,
   *  or a 3xx with no usable `Location`. `landed` is the address that answered:
   *  the one we approved and asked, never `res.url`. */
  | { kind: "answered"; res: Response; landed: string };

/** A 3xx we are expected to follow ourselves. 304 and 305 are absent
 *  deliberately: neither is a move, and following a `Location` on them is how
 *  a checker invents one. */
export const isRedirectStatus = (status: number): boolean => status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/** A `Location` against the address it came from. Relative locations are legal
 *  and common; a `Location` we cannot resolve is not a hop, it is a dead end. */
function resolveLocation(location: string, base: string): string | null {
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

/**
 * Ask one address, within the policy, following redirects by hand.
 *
 * `headers` are added to the request on every hop; the User-Agent is always
 * set and cannot be overridden by the caller.
 */
export async function fetchWithinPolicy(
  url: string,
  opts: { method: "HEAD" | "GET"; fetchImpl?: FetchLike; lookup?: LookupLike; headers?: Record<string, string> },
): Promise<FetchWithinPolicyResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The platform fetch resolves through the system, so the system resolver is
  // what gets asked. A fetch handed in by a test decides for itself where each
  // request goes; it brings its own `lookup` or none.
  const lookup = opts.lookup ?? (fetchImpl === fetch ? systemLookup : null);
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const blocked = blockedTarget(current);
    if (blocked) return { kind: "refused", reason: blocked };
    if (hop > MAX_REDIRECT_HOPS) return { kind: "refused", reason: "too_many_hops" };

    let target = current;
    let tls: FetchInit["tls"];
    const headers: Record<string, string> = { ...(opts.headers ?? {}), "user-agent": LINK_CHECK_USER_AGENT };

    const name = lookup ? nameToResolve(current) : null;
    if (lookup && name) {
      let addresses: string[];
      try {
        addresses = await lookup(name);
      } catch (error) {
        return { kind: "threw", error };
      }
      if (addresses.length === 0) return { kind: "threw", error: new Error(`${name} has no address`) };
      if (addresses.some(isPrivateAddress)) return { kind: "refused", reason: "private_address" };
      const pin = pinned(current, name, addresses);
      target = pin.url;
      headers.host = pin.host;
      tls = pin.tls;
    }

    // 🛑 `keepalive: false`: a fresh connection for every request. Bun pools
    // connections by address, so a request pinned to an address would otherwise
    // reuse a connection made for another name on it, or one whose certificate
    // just failed `checkServerIdentity`, and a site with the wrong certificate
    // would read as working.
    let res: Response;
    try {
      res = await fetchImpl(target, { method: opts.method, redirect: "manual", keepalive: false, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers, ...(tls ? { tls } : {}) });
    } catch (error) {
      return { kind: "threw", error };
    }

    if (isRedirectStatus(res.status)) {
      const location = res.headers.get("location");
      const next = location ? resolveLocation(location, current) : null;
      // A 3xx with nowhere to go is an answer, not a hop; the caller classifies
      // the status it carries.
      if (next === null) return { kind: "answered", res, landed: current };
      current = next;
      continue;
    }

    return { kind: "answered", res, landed: current };
  }
}

// ── Checking one link ────────────────────────────────────────────────────────

/** What one check found. */
export type LinkCheckResult = {
  outcome: LinkOutcome;
  statusCode: number | null;
  /** Where a `redirected` link landed; null otherwise. */
  redirectTarget: string | null;
  /** Set when we declined to ask at all. `outcome` is `unreachable`; this says why. */
  blockReason: LinkBlockReason | null;
};

/**
 * At most `BODY_SNIPPET_BYTES` of a body, then the connection is dropped.
 *
 * 🛑 `await res.text()` BUFFERS THE WHOLE THING, and the whole thing is not
 * ours to choose: a link to a 150 MB conference recording, whose host refuses
 * HEAD, would arrive whole into a process with about 1.2 GB of box to live in,
 * four at once.
 *
 * The `Range` header asks for the first 4 KB and plenty of servers honour it,
 * but a server that ignores it must not be able to hurt us either — so the
 * stream is cancelled after 4 KB whatever the response says. And a body that
 * stalls is NOT a verdict: the status line has already arrived by the time we
 * get here, so a slow-but-answering host is classified by what it said, not by
 * how long it took to stop talking.
 */
async function firstBytes(res: Response): Promise<string> {
  // A stubbed Response in a test may have `text()` and no stream; real `fetch`
  // always has one.
  const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body;
  if (!stream || typeof stream.getReader !== "function") return res.text().catch(() => "");

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < BODY_SNIPPET_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Stalled, aborted by our own timeout, or the connection died. Whatever we
    // have is enough to look for a challenge signature in.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(joined.subarray(0, BODY_SNIPPET_BYTES));
}

/** One pass: HEAD first, then GET when the HEAD is not a plain success. */
async function checkOnce(url: string, fetchImpl: FetchLike | undefined, lookup: LookupLike | undefined): Promise<LinkCheckResult> {
  const attempt = async (method: "HEAD" | "GET", withRange: boolean): Promise<LinkCheckResult> => {
    const walked = await fetchWithinPolicy(url, {
      method,
      fetchImpl,
      lookup,
      headers: { accept: "*/*", ...(withRange ? { range: `bytes=0-${BODY_SNIPPET_BYTES - 1}` } : {}) },
    });
    if (walked.kind === "refused") return { outcome: "unreachable", statusCode: null, redirectTarget: null, blockReason: walked.reason };
    if (walked.kind === "threw") return { outcome: classifyThrown(walked.error), statusCode: null, redirectTarget: null, blockReason: null };

    const { res, landed } = walked;
    // `answered` on a redirect status is a 3xx with no usable Location: it goes
    // nowhere, and `classifyLinkStatus` calls that `unreachable`.
    if (isRedirectStatus(res.status)) return { outcome: classifyLinkStatus(res.status), statusCode: res.status, redirectTarget: null, blockReason: null };

    const body = method === "GET" ? await firstBytes(res) : undefined;
    if (isBotChallenge(res, body)) return { outcome: "bot_protected", statusCode: res.status, redirectTarget: null, blockReason: null };
    // Where we landed is `landed`, the address we approved and asked, not
    // `res.url`, which describes the fetcher's addressing (an IP, or a test's
    // rewritten host). `movedElsewhere` decides whether the hops amounted to a
    // move; a chain that ends on a 4xx/5xx is classified by that status.
    const outcome = classifyLinkStatus(res.status, { redirected: movedElsewhere(url, landed) });
    return { outcome, statusCode: res.status, redirectTarget: outcome === "redirected" ? landed : null, blockReason: null };
  };

  const head = await attempt("HEAD", false);
  if (head.outcome === "ok" || head.outcome === "redirected") return head;
  // A refusal is a decision about the address: the GET would be the same
  // request to the same place.
  if (head.blockReason) return head;

  // Plenty of stacks answer 405 or 500 to a HEAD while serving the GET
  // perfectly, and only the GET has a body to find a challenge page in. The
  // GET decides.
  const get = await attempt("GET", true);
  // 416 is the one answer the Range header can manufacture on its own (an
  // empty resource, or a server that rejects ranges): ask again without it.
  if (get.statusCode === 416) return attempt("GET", false);
  return get;
}

/**
 * Check one link: what both jobs call.
 *
 * An answer that may be a bad minute (a 5xx, a timeout, no answer at all:
 * `worthRetrying`) is asked again after `RETRY_AFTER_MS`, and the second answer
 * stands. A Cloudflare challenge is `bot_protected` on the first pass and never
 * reaches the retry.
 */
export async function checkUrl(
  url: string,
  opts: { fetchImpl?: FetchLike; lookup?: LookupLike; sleep?: (ms: number) => Promise<void> } = {},
): Promise<LinkCheckResult> {
  const first = await checkOnce(url, opts.fetchImpl, opts.lookup);
  if (!worthRetrying(first)) return first;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  await sleep(RETRY_AFTER_MS);
  return checkOnce(url, opts.fetchImpl, opts.lookup);
}
