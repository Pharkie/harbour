import { ORG_DOMAIN, ORG_SHORT_NAME } from "./org.js";

/**
 * The link checker's rules, with no I/O in them.
 *
 * ONE definition of "broken" for both jobs that fetch an address: the weekly
 * broken-links report (services/content-links.ts) and the monthly check on
 * listed members' websites (services/website-check.ts). Both fetch through
 * `checkUrl` in services/link-fetch.ts and classify with this file. The member
 * check stores a coarser three-value outcome derived from this one
 * (`websiteOutcome`, lib/website-check.ts), because all it decides is whether
 * to email the member.
 *
 * Client-safe (no db, no env, no fetch): the jobs, the report service and the
 * admin island all need the same labels.
 */

// ── What one link turned out to be ───────────────────────────────────────────

/**
 * The outcome of checking one link.
 *
 * Seven values and not a boolean, because an unreliable link checker is
 * unreliable in a way this union names. A 403 from Cloudflare and a 404
 * from a deleted page are the same "not 200" to a boolean checker and are
 * opposite facts to a person: one needs no action ever, the other needs the
 * sentence rewriting.
 *
 * - `ok` — answered 2xx at the address we asked for, or somewhere that differs
 *   from it only cosmetically (see `movedElsewhere`: `http:` → `https:`, a
 *   `www.` added or dropped, a trailing slash).
 * - `redirected` — answered 2xx somewhere ELSE. 🛑 Not broken, not "needs
 *   attention", and never in the Broken figure. The visitor gets there. It has
 *   its own count and its own filter on the report, carrying the final
 *   address, so the office can update the stored link if it wants to.
 * - `not_found` — 404 or 410. The page is gone. This is the one that needs the
 *   content changing.
 * - `server_error` — 5xx. Their fault, possibly today only.
 * - `timeout` — nothing came back inside `REQUEST_TIMEOUT_MS`.
 * - `bot_protected` — answered and refused US: 401, 403, 429, 451, or a
 *   Cloudflare-style challenge. Evidence the host is UP. 🛑 Never counted as
 *   broken, for the same reason lib/website-check.ts has `blocked`.
 * - `unreachable` — did not answer at all (DNS, connection refused, TLS), or
 *   answered something we cannot place. The honest catch-all.
 * - `unchecked` — found by the scan, not yet fetched. A real state: the
 *   extractor runs over every page in a second and the fetching takes minutes,
 *   so a freshly-discovered link exists before its outcome does.
 */
export type LinkOutcome = "ok" | "redirected" | "not_found" | "server_error" | "timeout" | "bot_protected" | "unreachable" | "unchecked";

/**
 * The word the report shows.
 *
 * 🛑 These are FACTS, not instructions, and there is no helper sentence under
 * them (docs/copy-style.md, "don't make me read"). "Not found" says what
 * happened; what to do about it is the reader's job and they know it better
 * than we do.
 */
export const LINK_OUTCOME_LABELS: Record<LinkOutcome, string> = {
  ok: "OK",
  redirected: "Redirected",
  not_found: "Not found",
  server_error: "Server error",
  timeout: "Timed out",
  bot_protected: "Bot-protected",
  unreachable: "Unreachable",
  unchecked: "Not checked yet",
};

export const linkOutcomeLabel = (o: LinkOutcome): string => LINK_OUTCOME_LABELS[o];

/**
 * Is this outcome a problem?
 *
 * `redirected` is NOT: the visitor arrives. It does not count towards the
 * "broken" figure the Reports index carries — a number headed "broken links"
 * that counts working ones is the kind of figure people stop trusting after
 * the first time they check it. Neither is `bot_protected`, for the reason
 * given on the union.
 */
export const isBroken = (o: LinkOutcome): boolean => o === "not_found" || o === "server_error" || o === "timeout" || o === "unreachable";

/**
 * Does this belong in the default view?
 *
 * Everything that is not plainly fine. An `ok` link is the overwhelming
 * majority — a few hundred of them — and a report that opens on a list of
 * working links buries the six that are not. They stay reachable behind the
 * outcome filter; nothing is hidden, only defaulted away from.
 *
 * 🛑 `redirected` IS NOT IN THE DEFAULT VIEW EITHER. The stored address is
 * stale, but a list headed "Broken links" with working links on it is an
 * unreliable checker. A redirect that lands is a working link; it has its own
 * count and its own filter, and shows the final address there.
 */
export const needsAttention = (o: LinkOutcome): boolean => o !== "ok" && o !== "unchecked" && o !== "redirected";

// ── Did a redirect actually go anywhere? ─────────────────────────────────────

/**
 * Did the response come from somewhere materially different?
 *
 * 🛑 THREE KINDS OF REDIRECT ARE NOT MOVES, AND CLASSIFY AS `ok`:
 *
 *  - the SCHEME only — `http:` → `https:`. Near every host does this now, and
 *    a report listing every insecure link on the site as needing attention is
 *    a report the office learns to skim;
 *  - `www.` added or dropped — the same host, canonicalised;
 *  - a trailing slash — near every server adds one to a directory, and
 *    reporting `…/about` → `…/about/` is a row whose fix is to type the same
 *    address again.
 *
 * Any combination of the three is still cosmetic: `http://example.org/about`
 * landing on `https://www.example.org/about/` is one canonicalisation, not
 * three moves. Anything else — a different host, a different path, a query
 * that changed — is a move, and the visitor arriving somewhere else is what
 * `redirected` reports, with the address it arrived at.
 *
 * Pure and here rather than in the service, because it is the rule and not the
 * I/O, and because the unit suite is where "http → https is not a move" gets
 * pinned in one line.
 */
export function movedElsewhere(asked: string, landed: string): boolean {
  const canonical = (u: string): string => {
    try {
      const parsed = new URL(u);
      parsed.hash = "";
      // The three cosmetic differences, folded away before comparing.
      parsed.protocol = "https:";
      parsed.hostname = parsed.hostname.replace(/^www\./i, "");
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
      return parsed.toString();
    } catch {
      return u;
    }
  };
  return canonical(asked) !== canonical(landed);
}

// ── HTTP → outcome ───────────────────────────────────────────────────────────

/**
 * A status code, and whether the response came back from somewhere else.
 *
 * 401, 403, 405, 429 and 451 are a server that answered and declined to serve
 * US: evidence the host is up, so `bot_protected` and never broken. A 405 only
 * reaches here from the GET (a HEAD that is not a plain success is asked again
 * with GET), and a GET refused as "method not allowed" is a firewall's answer,
 * not a missing page. 451 is "unavailable for legal reasons": declined all the
 * same, and nothing to fix.
 */
export function classifyLinkStatus(status: number, opts: { redirected?: boolean } = {}): LinkOutcome {
  if (status >= 200 && status < 300) return opts.redirected ? "redirected" : "ok";
  if (status === 404 || status === 410) return "not_found";
  if (status === 401 || status === 403 || status === 405 || status === 429 || status === 451) return "bot_protected";
  if (status >= 500 && status < 600) return "server_error";
  return "unreachable";
}

/**
 * Cloudflare and friends, from the response rather than the status.
 *
 * 🛑 THE ONE THAT MAKES LINK CHECKERS UNTRUSTWORTHY. A challenge page is a
 * 503 — indistinguishable by status from a genuinely broken server — and
 * reporting a busy, healthy site as down is exactly the false positive that
 * makes the office stop reading the report. The signatures are the ones the
 * vendors document: Cloudflare stamps `cf-mitigated: challenge` on a managed
 * challenge and serves a body whose title is "Just a moment…"; the older
 * interstitial carries `cf-browser-verification` in its markup.
 *
 * Headers first, body second: a HEAD gets the header and no body at all, so a
 * body-only test would miss every challenge on the cheap request.
 */
const CHALLENGE_BODY_SIGNATURES = ["cf-browser-verification", "cf_chl_opt", "just a moment", "checking your browser", "attention required! | cloudflare", "enable javascript and cookies to continue"];

export function isBotChallenge(res: { status: number; headers: { get(name: string): string | null } }, body?: string): boolean {
  if (res.headers.get("cf-mitigated")) return true;
  // A 503 from Cloudflare's edge with no origin behind it is the challenge or
  // the "web server is down" page; both mean "we could not ask the site", not
  // "the site is broken".
  const server = (res.headers.get("server") ?? "").toLowerCase();
  if (res.status === 503 && server.includes("cloudflare")) return true;
  if (!body) return false;
  const lower = body.slice(0, 4000).toLowerCase();
  return CHALLENGE_BODY_SIGNATURES.some((sig) => lower.includes(sig));
}

/**
 * A thrown fetch, classified.
 *
 * Our own `AbortSignal.timeout` raises `TimeoutError`; an aborted request
 * raises `AbortError`. Everything else — DNS, ECONNREFUSED, a bad certificate,
 * a redirect loop past the platform's own hop limit — is `unreachable`, which
 * is the honest word for "nothing usable came back and we cannot say why".
 */
export function classifyThrown(err: unknown): LinkOutcome {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return "unreachable";
}

/**
 * Is this answer worth asking again before it is believed?
 *
 * A 5xx, a timeout, or nothing at all (DNS, connection refused, TLS) can be a
 * bad minute rather than a broken link: a host restarting, a CDN blip. So the
 * checker asks once more after `RETRY_AFTER_MS` and the second answer stands.
 * A 404, a refusal aimed at us, or an address the policy refused is the same
 * answer the second time, so those are not asked again.
 */
export const worthRetrying = (result: { outcome: LinkOutcome; statusCode: number | null; blockReason: LinkBlockReason | null }): boolean =>
  result.blockReason == null && (result.outcome === "server_error" || result.outcome === "timeout" || (result.outcome === "unreachable" && result.statusCode == null));

/** The pause before that second request. */
export const RETRY_AFTER_MS = 10_000;

// ── Politeness ───────────────────────────────────────────────────────────────

/** How long one request may take before it counts as no answer. A slower page
 *  than that is a broken link to a visitor whatever the server thinks. */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The gap between two requests to the SAME host.
 *
 * A rate limit, NOT the member check's per-run cap — and the difference is the
 * population. That check has one address per member across hundreds of hosts,
 * so capping at five per host costs nothing and the skipped ones lead next
 * month's queue. This one can legitimately have forty links to
 * `gov.uk` on one policy page, and capping would leave thirty-five of them
 * permanently unchecked while the report claimed to have scanned everything.
 * So every link is checked and the host is asked politely: one a second.
 */
export const HOST_GAP_MS = 1_000;

/** How many checks are in flight at once, across all hosts, in either job. */
export const MAX_CONCURRENT = 4;

/**
 * Who we say we are.
 *
 * Named honestly, with an address a sysadmin can write to. A checker that
 * disguised itself as Chrome would be asking to be treated as one, and a host
 * that would rather we did not do this deserves something to block.
 */
export const LINK_CHECK_USER_AGENT = `${ORG_SHORT_NAME}-Harbour-LinkCheck/1.0 (+https://${ORG_DOMAIN})`;

/**
 * How many redirects one address may take us through.
 *
 * Five, which is what curl settles on and comfortably more than the two or
 * three a real move needs (`http:` → `https:` → `www.` → the page). The cap is
 * not politeness: with `redirect: "manual"` every hop is a fresh decision about
 * where we are willing to send a request, so an unbounded chain is an unbounded
 * number of chances to be walked somewhere.
 */
export const MAX_REDIRECT_HOPS = 5;

/**
 * How much of a GET body is read before the connection is dropped.
 *
 * 🛑 THE ONLY THING THE BODY IS FOR IS `isBotChallenge`, which reads the first
 * 4 000 characters and nothing else. Reading the rest is pure cost, and on a
 * link to a video or a scanned PDF it is a catastrophic one: a 150 MB body
 * buffered whole took the dev server from 124 MB to 553 MB of RSS, four of them
 * run concurrently, and the box has about 1.2 GB free. A Sunday scan over an
 * event page linking a conference recording would have taken Harbour down.
 */
export const BODY_SNIPPET_BYTES = 4096;

// ── Where we are willing to send a request ───────────────────────────────────

/**
 * Why an address was refused without being fetched.
 *
 * 🛑 THIS IS AN SSRF GATE, AND THE ATTACKER IS SOMEONE WITH A CONTENT ROLE.
 * Anyone who can write a page, an event or a journal article can put an
 * arbitrary address in front of a fetcher that runs INSIDE the box, on the
 * private Docker network, with no proxy in the way — and then read the outcome,
 * the status code and the redirect target off an admin screen. A planted link
 * made the real worker fetch `localhost:<port>/api/reports/broken-links` and
 * store `…/sign-in?next=%2Fadmin` as the redirect target, which is the report
 * telling a website editor what an authenticated admin route does. The same
 * link reaches `harbour-db:5432`, `harbour-pipeline:8099` and
 * `169.254.169.254`.
 *
 * So the policy is refuse-by-shape, applied to the address we are ABOUT to ask
 * — at the start and again at every redirect. A public host that answers 302
 * with `Location: http://169.254.169.254/` is the whole reason the redirect is
 * followed by hand rather than by the platform.
 *
 * This module judges the address as written and stays pure. What a NAME
 * resolves to is judged by the fetcher (services/link-fetch.ts), which looks
 * the name up before every hop, refuses it if any address it gets back is one
 * `isPrivateAddress` refuses, and then connects to the address it judged. The
 * request never resolves the name a second time, so a domain whose owner
 * answers differently the second time (DNS rebinding) has nothing to rebind.
 */
export type LinkBlockReason = "private_address" | "local_name" | "unusual_port" | "unsupported_scheme" | "too_many_hops";

/** The words the report puts beside "Unreachable". Facts, like the outcomes —
 *  what was refused, not a lecture about why (docs/copy-style.md). */
export const LINK_BLOCK_LABELS: Record<LinkBlockReason, string> = {
  private_address: "Private address",
  local_name: "Local name",
  unusual_port: "Unusual port",
  unsupported_scheme: "Not a web address",
  too_many_hops: "Too many redirects",
};

export const linkBlockLabel = (r: LinkBlockReason): string => LINK_BLOCK_LABELS[r];

/**
 * IPv4 ranges nothing on the public internet lives in.
 *
 * Loopback and RFC1918 are the obvious ones; the rest are the ones an
 * allow-list built from memory leaves out. `169.254/16` is link-local and holds
 * every cloud metadata service; `100.64/10` is carrier-grade NAT, which is what
 * a Tailscale or a container overlay hands out; `0/8` reaches the local host on
 * Linux; `192.0.0/24`, `198.18/15`, multicast and the reserved top of the space
 * are addresses a fetch has no business being pointed at either.
 */
const BLOCKED_V4: readonly [number, number][] = [
  [0x00000000, 8], // 0.0.0.0/8 — "this host", and a synonym for localhost on Linux
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 — carrier-grade NAT, container overlays
  [0x7f000000, 8], // 127/8 — loopback
  [0xa9fe0000, 16], // 169.254/16 — link-local, and every cloud metadata endpoint
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24 — IETF protocol assignments
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15 — benchmarking
  [0xe0000000, 4], // 224/4 — multicast
  [0xf0000000, 4], // 240/4 — reserved, including 255.255.255.255
];

/** A dotted quad as a number, or null if it is not one. WHATWG URL parsing has
 *  already turned `2130706433`, `0x7f000001` and `127.1` into `127.0.0.1`, so
 *  by the time a hostname reaches here the exotic spellings are gone. */
function ipv4ToInt(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

const inRange = (ip: number, [base, bits]: [number, number]): boolean => bits === 0 || ip >>> (32 - bits) === base >>> (32 - bits);

/**
 * An IPv6 literal that is not on the public internet.
 *
 * `::1` is loopback, `fc00::/7` is the unique-local range, `fe80::/10` is
 * link-local, `::` is unspecified.
 *
 * 🛑 TWO EMBEDDINGS CARRY AN IPv4 ADDRESS, NOT ONE, and both are unwrapped and
 * judged as the address they carry — otherwise each is a one-line bypass of
 * every range above:
 *
 *  - IPv4-MAPPED, `::ffff:a.b.c.d`, which WHATWG stores as `[::ffff:7f00:1]`;
 *  - IPv4-COMPATIBLE, `::a.b.c.d` — the deprecated RFC 4291 §2.5.5.1 form,
 *    stored as `[::7f00:1]`. `http://[::7f00:1]/` is 127.0.0.1 and
 *    `http://[::a9fe:a9fe]/` is the cloud metadata endpoint.
 *
 * Anything else beginning `::` is refused outright. `::/8` is reserved by IANA
 * — nothing on the public internet is reachable there — so a literal in that
 * space that is neither embedding is an address we cannot place and have no
 * business asking.
 */
function blockedIpv6(host: string): boolean {
  const inner = host.slice(1, -1).toLowerCase();
  if (inner === "::1" || inner === "::") return true;
  if (inner.startsWith("::")) {
    // `::ffff:7f00:1` (mapped) and `::7f00:1` (compatible) differ only by the
    // optional `ffff:`; in both the low 32 bits are the IPv4 address.
    const embedded = /^::(?:ffff:)?(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/.exec(inner);
    if (!embedded) return true;
    const high = embedded[1] ? parseInt(embedded[1], 16) : 0;
    const ip = (high * 0x10000 + parseInt(embedded[2]!, 16)) >>> 0;
    return BLOCKED_V4.some((r) => inRange(ip, r));
  }
  const head = parseInt(inner.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return true;
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 — unique local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 — link local
  return false;
}

/**
 * Is an address that DNS returned one nothing on the public internet lives at?
 * The same ranges `blockedTarget` applies to an address as written: a dotted
 * quad, or IPv6 in any spelling a resolver gives (`::ffff:127.0.0.1` included).
 * An address that will not parse is refused.
 */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(":")) {
    try {
      return blockedIpv6(new URL(`http://[${ip}]/`).hostname);
    } catch {
      return true;
    }
  }
  const v4 = ipv4ToInt(ip);
  return v4 === null || BLOCKED_V4.some((r) => inRange(v4, r));
}

/**
 * Would we ask this address at all?
 *
 * `null` means yes. Pure and total: an address we cannot parse is refused as
 * `unsupported_scheme`, because a fetcher should not be guessing.
 */
export function blockedTarget(url: string): LinkBlockReason | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "unsupported_scheme";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "unsupported_scheme";

  // THE HOST IS JUDGED BEFORE THE PORT, and the order is the message. Both
  // refuse `http://127.0.0.1:4400/admin`, but "Private address" tells the
  // reader what is wrong with the link and "Unusual port" sends them looking
  // for a typo in a number.
  const host = u.hostname.toLowerCase();
  if (host === "") return "unsupported_scheme";
  const nameRefusal = refusedHost(host);
  if (nameRefusal) return nameRefusal;

  // A port is a strong signal on its own: the Society's content links to web pages,
  // and the things worth reaching on this box — Postgres on 5432, the journal
  // pipeline on 8099, a dev server on 4400 — are all somewhere else. WHATWG has
  // already dropped `:80` from an http URL and `:443` from an https one, so
  // anything still here was written deliberately.
  if (u.port !== "" && !(u.protocol === "http:" && u.port === "80") && !(u.protocol === "https:" && u.port === "443")) return "unusual_port";
  return null;
}

/** The host half of the policy, on an already-lowercased hostname. */
function refusedHost(rawHost: string): LinkBlockReason | null {
  if (rawHost.startsWith("[")) return blockedIpv6(rawHost) ? "private_address" : null;

  // 🛑 A TRAILING DOT IS THE SAME NAME, AND THE RESOLVER KNOWS IT. `localhost.`
  // is the fully-qualified spelling of `localhost` and resolves to ::1;
  // `harbour-db.` reaches the container. Unstripped, both walk straight past
  // every rule below — `endsWith(".local")` does not match `printer.local.`,
  // and a name ending in a dot always "includes" one, so the
  // bare-container-label rule never fires either. Stripped rather than
  // refused, because the root dot is legal and `example.org.` is an ordinary
  // public address that must go on working. Every dot, so `harbour-db..` cannot
  // buy a second pass.
  const host = rawHost.replace(/\.+$/, "");
  // Nothing but dots is not a name.
  if (host === "") return "local_name";

  const v4 = ipv4ToInt(host);
  if (v4 !== null) return BLOCKED_V4.some((r) => inRange(v4, r)) ? "private_address" : null;

  // A NAME, not an address. `localhost` and the mDNS suffixes are obvious; the
  // one that matters here is a bare label with no dot in it, because that is
  // exactly what a Docker service is called — `harbour-db`, `harbour-pipeline`,
  // `wp-db`. Nothing on the public internet is reachable by a single label, so
  // refusing them costs nothing real.
  if (host === "localhost" || host.endsWith(".localhost")) return "local_name";
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return "local_name";
  if (!host.includes(".")) return "local_name";
  return null;
}

// ── The office's mark ────────────────────────────────────────────────────────

/**
 * What the office concluded about a link the checker flagged.
 *
 * A link checker is never wholly reliable, so a person can mark a link it
 * flagged.
 *
 * So these are not a second copy of `LinkOutcome` — they are a PERSON's verdict
 * on the machine's, and all three mean the same thing operationally: stop
 * showing me this row. They differ in why, which is what makes the list
 * readable a year later.
 *
 * - `unreachable` — we looked; it really is dead and the words stay as they are.
 * - `bot_protected` — the site is fine, it just refuses checkers.
 * - `ignore` — anything else. Fine, leave it.
 */
export type LinkMark = "unreachable" | "bot_protected" | "ignore";

export const LINK_MARKS: readonly LinkMark[] = ["unreachable", "bot_protected", "ignore"] as const;
export const isLinkMark = (s: string): s is LinkMark => (LINK_MARKS as readonly string[]).includes(s);

/** The three marks as the office reads them. */
export const LINK_MARK_LABELS: Record<LinkMark, string> = {
  unreachable: "Unreachable",
  bot_protected: "Bot-protected",
  ignore: "Fine, ignore",
};

export const linkMarkLabel = (m: LinkMark): string => LINK_MARK_LABELS[m];

/**
 * A mark applies only while the link is doing what it was doing when somebody
 * marked it.
 *
 * 🛑 THE MARK IS NOT PERMANENT AND MUST NOT BE. A link marked "Bot-protected"
 * in March, whose host is then shut down, is a 404 nobody will ever see again
 * if the mark simply hides the row for ever — and a report you can silence
 * permanently is a report that quietly stops covering the site. So the mark
 * records the outcome it was made AGAINST, and the row comes back the moment
 * the answer changes.
 *
 * Compared on the OUTCOME and not the status code, deliberately: a protected
 * host flapping between 403 and 429 is one situation, and resurfacing the row
 * every time it changes its mind would be the same noise wearing a fresh label.
 */
export function markStillApplies(mark: { mark: LinkMark; markOutcome: LinkOutcome } | null, current: LinkOutcome): boolean {
  return mark != null && mark.markOutcome === current;
}

/** Is this row hidden from the default view? */
export const isSilenced = (link: { mark: LinkMark | null; markOutcome: LinkOutcome | null; outcome: LinkOutcome }): boolean =>
  link.mark != null && link.markOutcome === link.outcome;

// ── Where a link was found ───────────────────────────────────────────────────

/**
 * The kinds of content the scan reads.
 *
 * A closed union, so a new source is a compile error at every switch that
 * labels one rather than a row headed with a raw column value. Here in
 * client-safe lib/ and not beside the table it is a column of, because the
 * admin island renders the label on every row and cannot import a module that
 * pulls in Drizzle — the same reason `SitePageContent` lives in
 * lib/site-blocks.ts.
 *
 * `member` is the odd one out: those rows are not scanned at all. They are read
 * across from the monthly `member_website_checks` run — see
 * `outcomeFromWebsiteCheck` below.
 */
export const LINK_SOURCES = ["page", "article", "event", "venue", "recording", "system_email", "campaign_template", "nav", "member"] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];

export const LINK_SOURCE_LABELS: Record<LinkSource, string> = {
  page: "Page",
  article: "Article",
  event: "Event",
  venue: "Venue",
  recording: "Recording",
  system_email: "System email",
  campaign_template: "Email template",
  nav: "Navigation",
  member: "Member website",
};

// ── Reading the member-website check back ────────────────────────────────────

/**
 * One `member_website_checks` row, in this report's vocabulary.
 *
 * 🛑 THE MEMBER WEBSITES ARE NOT RE-FETCHED. They are checked on
 * the 2nd of every month by services/website-check.ts, which also decides
 * whether to email the therapist about it; a second job fetching the same
 * addresses on a different schedule would double the traffic those hosts see
 * from us and could tell the office one thing while the member's own profile
 * said another.
 *
 * The stored row keeps `status_code`, which is what makes the translation
 * possible at all: `broken` alone would have to become the vaguest value here,
 * but `broken` + 404 is `not_found` and `broken` + null is `unreachable`, which
 * is the same distinction this report exists to draw.
 *
 * `blocked` is `bot_protected` whatever the status says: a Cloudflare challenge
 * is `blocked` with a 503 on it, and the checker's verdict (made with the
 * headers and body in hand) is the one that stands.
 */
export function outcomeFromWebsiteCheck(row: { outcome: string; statusCode: number | null }): LinkOutcome {
  if (row.outcome === "ok") return "ok";
  if (row.outcome === "blocked") return "bot_protected";
  if (row.statusCode == null) return "unreachable";
  return classifyLinkStatus(row.statusCode);
}

