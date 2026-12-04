import { describe, expect, it } from "vitest";

import {
  blockedTarget,
  classifyLinkStatus,
  classifyThrown,
  isBotChallenge,
  isBroken,
  isSilenced,
  LINK_BLOCK_LABELS,
  LINK_MARKS,
  LINK_OUTCOME_LABELS,
  LINK_SOURCE_LABELS,
  LINK_SOURCES,
  markStillApplies,
  movedElsewhere,
  needsAttention,
  outcomeFromWebsiteCheck,
  type LinkBlockReason,
  type LinkOutcome,
} from "../../src/lib/link-check.js";

// The broken-link report's classifier (docs/reports.md, "Broken links").
//
// Every outcome from a stubbed response, because the whole value of this report
// over a boolean link checker is that it tells 403 from 404 — and a classifier
// that quietly collapsed two of them would look identical from the outside
// until somebody chased a therapist about a working website.

const headers = (h: Record<string, string> = {}) => ({ get: (name: string) => h[name.toLowerCase()] ?? null });

describe("classifyLinkStatus", () => {
  it("calls a plain 2xx ok, and the same 2xx after a hop redirected", () => {
    expect(classifyLinkStatus(200)).toBe("ok");
    expect(classifyLinkStatus(204)).toBe("ok");
    expect(classifyLinkStatus(200, { redirected: true })).toBe("redirected");
  });

  it("separates gone from refused from failing", () => {
    expect(classifyLinkStatus(404)).toBe("not_found");
    expect(classifyLinkStatus(410)).toBe("not_found");
    expect(classifyLinkStatus(500)).toBe("server_error");
    expect(classifyLinkStatus(502)).toBe("server_error");
    expect(classifyLinkStatus(503)).toBe("server_error");
  });

  it("🛑 never calls a refusal broken — 401/403/405/429/451 are a server that answered", () => {
    for (const status of [401, 403, 405, 429, 451]) {
      expect(classifyLinkStatus(status), `HTTP ${status}`).toBe("bot_protected");
      expect(isBroken(classifyLinkStatus(status)), `HTTP ${status} must not count as broken`).toBe(false);
    }
  });

  it("puts anything it cannot place in the honest catch-all", () => {
    expect(classifyLinkStatus(418)).toBe("unreachable");
    expect(classifyLinkStatus(0)).toBe("unreachable");
    expect(classifyLinkStatus(999)).toBe("unreachable");
  });
});

describe("classifyThrown", () => {
  it("tells our own timeout from anything else that threw", () => {
    const timeout = new Error("The operation timed out.");
    timeout.name = "TimeoutError";
    expect(classifyThrown(timeout)).toBe("timeout");

    const aborted = new Error("aborted");
    aborted.name = "AbortError";
    expect(classifyThrown(aborted)).toBe("timeout");

    // DNS, refused connection, bad certificate, a redirect loop past the
    // platform's hop limit — all of them "nothing usable came back".
    expect(classifyThrown(new TypeError("fetch failed"))).toBe("unreachable");
    expect(classifyThrown("something odd")).toBe("unreachable");
  });
});

describe("isBotChallenge", () => {
  it("reads the header on a HEAD, which has no body to read", () => {
    expect(isBotChallenge({ status: 403, headers: headers({ "cf-mitigated": "challenge" }) })).toBe(true);
  });

  it("treats a 503 from Cloudflare's own edge as a refusal, not a broken server", () => {
    expect(isBotChallenge({ status: 503, headers: headers({ server: "cloudflare" }) })).toBe(true);
    // The same 503 from an ordinary server IS a broken server.
    expect(isBotChallenge({ status: 503, headers: headers({ server: "nginx" }) })).toBe(false);
  });

  it("finds the interstitial in a GET's body", () => {
    const body = "<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>";
    expect(isBotChallenge({ status: 503, headers: headers() }, body)).toBe(true);
    expect(isBotChallenge({ status: 200, headers: headers() }, "<html><body>An ordinary page</body></html>")).toBe(false);
  });
});

describe("the mark", () => {
  const outcomes = (mark: LinkOutcome, current: LinkOutcome) => ({ mark: "bot_protected" as const, markOutcome: mark, outcome: current });

  it("hides a row while the link is doing what it was doing when it was marked", () => {
    expect(isSilenced(outcomes("bot_protected", "bot_protected"))).toBe(true);
    expect(markStillApplies({ mark: "ignore", markOutcome: "bot_protected" }, "bot_protected")).toBe(true);
  });

  it("🛑 brings the row back the moment the answer changes — a mark is not permanent", () => {
    // Marked as bot-protected in March; the host is shut down in June. If the
    // mark simply hid the row for ever, this 404 would never be seen again.
    expect(isSilenced(outcomes("bot_protected", "not_found"))).toBe(false);
    expect(markStillApplies({ mark: "bot_protected", markOutcome: "bot_protected" }, "not_found")).toBe(false);
  });

  it("an unmarked link is never silenced", () => {
    expect(isSilenced({ mark: null, markOutcome: null, outcome: "not_found" })).toBe(false);
    expect(markStillApplies(null, "not_found")).toBe(false);
  });
});

describe("what the default view shows", () => {
  it("shows everything that is not plainly fine, and hides the working majority", () => {
    expect(needsAttention("ok")).toBe(false);
    expect(needsAttention("unchecked")).toBe(false);
    for (const o of ["not_found", "server_error", "timeout", "bot_protected", "unreachable"] as const) {
      expect(needsAttention(o), o).toBe(true);
    }
  });

  it("🛑 a redirect that lands is a working link — its own filter, not the default view", () => {
    // Not in the default view: the stored address may be stale, but a list
    // headed "Broken links" with working links on it misleads the office.
    expect(needsAttention("redirected")).toBe(false);
  });

  it("counts as broken only what somebody has to fix — a redirect gets the visitor there", () => {
    expect(isBroken("redirected")).toBe(false);
    expect(isBroken("bot_protected")).toBe(false);
    expect(isBroken("not_found")).toBe(true);
    expect(isBroken("timeout")).toBe(true);
  });
});

describe("movedElsewhere — which redirects are moves", () => {
  // 🛑 A redirect from http to https alone does not count as broken. Three
  // kinds of redirect are canonicalisation, not a move, and the link is `ok`:
  // the scheme, `www.`, a trailing slash.

  it("http → https alone is not a move", () => {
    expect(movedElsewhere("http://example.org/about", "https://example.org/about")).toBe(false);
  });

  it("www. added or dropped is not a move", () => {
    expect(movedElsewhere("https://example.org/about", "https://www.example.org/about")).toBe(false);
    expect(movedElsewhere("https://www.example.org/about", "https://example.org/about")).toBe(false);
  });

  it("a trailing slash is not a move", () => {
    expect(movedElsewhere("https://example.org/about", "https://example.org/about/")).toBe(false);
    expect(movedElsewhere("https://example.org/", "https://example.org")).toBe(false);
  });

  it("all three at once is still one canonicalisation", () => {
    expect(movedElsewhere("http://example.org/about", "https://www.example.org/about/")).toBe(false);
  });

  it("a different path, host or query IS a move, whatever else changed with it", () => {
    expect(movedElsewhere("https://example.org/about", "https://example.org/about-us")).toBe(true);
    expect(movedElsewhere("https://example.org/about", "https://elsewhere.example.org/about")).toBe(true);
    expect(movedElsewhere("https://example.org/about", "https://example.org/about?v=2")).toBe(true);
    // `www.` is the only host prefix folded away — a subdomain move is a move.
    expect(movedElsewhere("https://example.org/", "https://shop.example.org/")).toBe(true);
    // The commonest real move: scheme AND path, which is not "just https".
    expect(movedElsewhere("http://example.org/a", "https://example.org/b")).toBe(true);
  });

  it("ignores a fragment, which never reaches the server", () => {
    expect(movedElsewhere("https://example.org/about#team", "https://example.org/about")).toBe(false);
  });
});

describe("reading the monthly member-website run back", () => {
  it("recovers the detail the coarser check stored a status code for", () => {
    // 🛑 The member check records `broken` for both of these. The status code is
    // what lets this report say which — and "Not found" and "Unreachable" are
    // two different letters to write.
    expect(outcomeFromWebsiteCheck({ outcome: "broken", statusCode: 404 })).toBe("not_found");
    expect(outcomeFromWebsiteCheck({ outcome: "broken", statusCode: 500 })).toBe("server_error");
    expect(outcomeFromWebsiteCheck({ outcome: "broken", statusCode: null })).toBe("unreachable");
    expect(outcomeFromWebsiteCheck({ outcome: "blocked", statusCode: 403 })).toBe("bot_protected");
    expect(outcomeFromWebsiteCheck({ outcome: "ok", statusCode: 200 })).toBe("ok");
  });

  it("🛑 keeps the member check's `blocked` as bot-protected whatever the status was", () => {
    // A Cloudflare challenge is stored as `blocked` with its 503. Pushed
    // through the status classifier it would come back "Server error".
    expect(outcomeFromWebsiteCheck({ outcome: "blocked", statusCode: 503 })).toBe("bot_protected");
    expect(outcomeFromWebsiteCheck({ outcome: "blocked", statusCode: null })).toBe("bot_protected");
    expect(isBroken(outcomeFromWebsiteCheck({ outcome: "blocked", statusCode: 503 }))).toBe(false);
  });
});

describe("the catalogue is complete", () => {
  // Every outcome is a key, or the Record type refuses it; this holds each to a word.
  it("every outcome has a label", () => {
    for (const [o, label] of Object.entries(LINK_OUTCOME_LABELS)) expect(label, o).toBeTruthy();
  });
  it("the marks are exactly unreachable, bot_protected and ignore", () => {
    expect(LINK_MARKS).toEqual(["unreachable", "bot_protected", "ignore"]);
  });
  it("every source has a label, so no row is ever headed with a column value", () => {
    for (const s of LINK_SOURCES) expect(LINK_SOURCE_LABELS[s], s).toBeTruthy();
  });
});

describe("blockedTarget — the addresses the checker will not ask", () => {
  // 🛑 THE SSRF GATE. Anyone with a content-writing role can put an address in
  // front of a fetcher that runs INSIDE the box, on the private Docker network,
  // and then read the outcome, the status and the redirect target off an admin
  // screen. A planted link could make the real worker fetch
  // `localhost:4400/api/reports/broken-links` and store the sign-in redirect it
  // was given. Every shape below is one an editor could type into a page.

  const refuses = (url: string, reason: LinkBlockReason) => expect(blockedTarget(url), url).toBe(reason);
  const allows = (url: string) => expect(blockedTarget(url), url).toBeNull();

  it("refuses loopback, however it is spelled", () => {
    // WHATWG URL parsing has already folded the exotic spellings — `2130706433`,
    // `0x7f000001`, `127.1` all arrive as 127.0.0.1 — but the test states them
    // because an allow-list written from memory is exactly what misses them.
    for (const u of ["http://127.0.0.1/", "http://127.0.0.1:80/", "http://2130706433/", "http://0x7f000001/", "http://127.1/", "http://127.9.9.9/"]) {
      refuses(u, "private_address");
    }
    refuses("http://[::1]/", "private_address");
    // IPv4-mapped IPv6 is the one-line bypass of everything above if it is not
    // unwrapped: WHATWG stores `::ffff:127.0.0.1` as `[::ffff:7f00:1]`.
    refuses("http://[::ffff:127.0.0.1]/", "private_address");
    refuses("http://[::ffff:169.254.169.254]/", "private_address");
  });

  it("🛑 the exotic spellings are WHATWG's problem, and this pins that it solves them", () => {
    // The rule that makes lib/link-check.ts able to be PURE: by the time a
    // hostname reaches `blockedTarget`, `new URL()` has already folded octal,
    // hex, decimal, short-form, percent-encoding and IDNA into one canonical
    // spelling. Stated as tests because that is a claim about the platform, not
    // about this file — and if a runtime ever stopped normalising one of them,
    // the gate should say so here rather than in a fetch nobody sees.
    refuses("http://0177.0.0.1/", "private_address"); // octal
    refuses("http://017700000001/", "private_address"); // one long octal
    refuses("http://0x7f.1/", "private_address"); // hex + short form
    refuses("http://127.0.0.1%2e/", "private_address"); // a percent-encoded trailing dot
    refuses("http://localhost%2e/", "local_name"); // …on a name too
    refuses("http://①②⑦.0.0.1/", "private_address"); // circled digits → 127.0.0.1
    refuses("http://ⓛocalhost/", "local_name"); // circled 'l' → localhost
  });

  it("refuses the private and reserved IPv4 ranges, including the ones people forget", () => {
    refuses("http://10.0.0.5/", "private_address");
    refuses("http://172.16.4.1/", "private_address");
    refuses("http://192.168.1.1/", "private_address");
    // Link-local — and every cloud metadata endpoint lives at this one address.
    refuses("http://169.254.169.254/latest/meta-data/", "private_address");
    refuses("http://0.0.0.0/", "private_address"); // "this host" on Linux
    refuses("http://100.64.0.1/", "private_address"); // CGNAT / container overlays
    refuses("http://198.18.0.1/", "private_address");
    refuses("http://255.255.255.255/", "private_address");
    // 172.32 is NOT in 172.16/12 — the range is twelve bits, not "172.16 to
    // 172.32", and a hand-written /16 check gets this wrong in both directions.
    allows("http://172.32.0.1/");
    allows("http://11.0.0.1/");
  });

  it("🛑 refuses a TRAILING-DOT name, which is the same name to a resolver", () => {
    // 🛑 A TRAILING DOT. `endsWith(".local")` does not match `printer.local.`, and
    // a name ending in a dot always "includes" one, so the bare-container-label
    // rule would never fire either. `localhost.` resolves to ::1 and `harbour-db.`
    // reaches the container, so without stripping the dot `blockedTarget` would
    // answer "yes, ask it" about the two addresses it exists to refuse.
    refuses("http://localhost./", "local_name");
    refuses("http://harbour-db./", "local_name");
    refuses("http://printer.local./", "local_name");
    refuses("http://metadata.google.internal./", "local_name");
    // Every trailing dot, so a second one cannot buy a second pass.
    refuses("http://harbour-db../", "local_name");
    // 🛑 AND THE ROOT DOT IS LEGAL ON A REAL ADDRESS. `example.org.` is the
    // fully-qualified spelling of an ordinary public host and must go on
    // working — the rule strips the dot, it does not refuse it.
    allows("http://example.org./");
  });

  it("🛑 refuses IPv4-COMPATIBLE IPv6, not just IPv4-mapped", () => {
    // The deprecated RFC 4291 §2.5.5.1 form `::a.b.c.d`, which WHATWG stores as
    // `[::7f00:1]`. Unwrapping only `::ffff:…` would let this spelling of
    // loopback — and of the cloud metadata endpoint — through.
    refuses("http://[::7f00:1]/", "private_address"); // ::127.0.0.1
    refuses("http://[::a9fe:a9fe]/", "private_address"); // ::169.254.169.254
    refuses("http://[::ac10:401]/", "private_address"); // ::172.16.4.1
    // Anything else beginning `::` is in IANA-reserved space and is refused
    // outright rather than guessed at.
    refuses("http://[::1:2:3]/", "private_address");
    // A PUBLIC address in the mapped form is still allowed — the rule unwraps
    // and judges the IPv4 it carries, it does not refuse the notation.
    allows("http://[::ffff:5db8:d822]/"); // ::ffff:93.184.216.34
  });

  it("refuses IPv6 unique-local and link-local", () => {
    refuses("http://[fd00::1]/", "private_address");
    refuses("http://[fc00::1]/", "private_address");
    refuses("http://[fe80::1]/", "private_address");
    allows("http://[2606:4700::1111]/");
  });

  it("🛑 refuses a bare container name, which is what the box's own services answer to", () => {
    // `harbour-db`, `harbour-pipeline`, `wp-db`. Nothing on the public internet
    // is reachable by a single label, so there is no cost to refusing them.
    refuses("http://harbour-db/", "local_name");
    refuses("http://localhost/", "local_name");
    refuses("http://LOCALHOST/", "local_name");
    refuses("http://printer.local/", "local_name");
    refuses("http://metadata.internal/", "local_name");
  });

  it("refuses a port that is not a web port, whatever the host", () => {
    // Postgres on 5432, the journal pipeline on 8099, a dev server on 4400 —
    // the interesting things on this box are all somewhere other than :443.
    // 🛑 The HOST is judged first, so `harbour-db:5432` comes back
    // `local_name`: both refuse it, and "Private address"/"Local name" tells a
    // reader what is wrong where "Unusual port" sends them hunting a typo.
    refuses("http://harbour-db:5432/", "local_name");
    refuses("http://127.0.0.1:4400/admin", "private_address");
    refuses("https://example.org:8099/health", "unusual_port");
    // The defaults are not a port anyone typed: WHATWG drops them on parse.
    allows("http://example.org:80/");
    allows("https://example.org:443/");
  });

  it("refuses anything that is not http(s), including what will not parse", () => {
    refuses("file:///etc/passwd", "unsupported_scheme");
    refuses("gopher://example.org/", "unsupported_scheme");
    refuses("not a url at all", "unsupported_scheme");
  });

  it("allows an ordinary public address, which is nearly everything on the site", () => {
    for (const u of ["https://ukcp.org.uk/register", "http://example.org/a?b=c", "https://sub.domain.example.co.uk/x#y", "https://93.184.216.34/"]) allows(u);
  });

  it("every reason has a word the report can print", () => {
    for (const r of Object.keys(LINK_BLOCK_LABELS) as LinkBlockReason[]) expect(LINK_BLOCK_LABELS[r], r).toBeTruthy();
  });
});
