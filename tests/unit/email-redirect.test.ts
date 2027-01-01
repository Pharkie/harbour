import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { applyEmailRedirect, parseRedirectList, redirectBodyLine, redirectStamp, redirectSubjectPrefix, redirectTargets, redirectWarning, type RedirectableMessage } from "../../src/lib/email-redirect";

/**
 * EMAIL_REDIRECT_TO — the rewrite, in full.
 *
 * The whole of it is pure except `redirectTargets()`, so every case here is a
 * function call with plain data. 🛑 NOTHING IN THIS FILE TOUCHES SES: the
 * module holds no client and no fetch, which is checked structurally at the
 * bottom rather than promised in a comment.
 */

const message = (over: Partial<RedirectableMessage> = {}): RedirectableMessage => ({
  to: ["paula@example.org"],
  subject: "Please check your Society details are up to date",
  text: "Dear Paula,\n\nPlease check your details.",
  html: "<!doctype html>\n<html lang=\"en\"><head><title>x</title></head>\n<body style=\"margin:0;\"><p>Dear Paula,</p></body></html>",
  ...over,
});

const TESTERS = ["alan@example.org", "erin@example.org"];

describe("parseRedirectList", () => {
  it("takes a comma-separated list, trimmed and lower-cased", () => {
    expect(parseRedirectList(" Alan@Example.org , erin@example.org ")).toEqual(["alan@example.org", "erin@example.org"]);
  });

  it("accepts the other two ways a person pastes a list", () => {
    expect(parseRedirectList("alan@example.org; erin@example.org")).toEqual(["alan@example.org", "erin@example.org"]);
    expect(parseRedirectList("alan@example.org erin@example.org")).toEqual(["alan@example.org", "erin@example.org"]);
  });

  it("dedupes", () => {
    expect(parseRedirectList("alan@example.org,ALAN@example.org")).toEqual(["alan@example.org"]);
  });

  it("drops what is not an address rather than handing it to SES", () => {
    // SES rejects the whole message on one bad destination, so a typo in the
    // variable would take the good addresses down with it — and the fault would
    // read as "the redirect doesn't work" rather than "that isn't an address".
    expect(parseRedirectList("alan@example.org, not-an-email, a@b")).toEqual(["alan@example.org"]);
  });

  it("is empty for unset, empty and whitespace", () => {
    for (const raw of [undefined, null, "", "   ", ","]) expect(parseRedirectList(raw)).toEqual([]);
  });
});

describe("applyEmailRedirect", () => {
  it("returns the message untouched when nothing is set", () => {
    const msg = message();
    expect(applyEmailRedirect(msg, [])).toBe(msg);
  });

  // A tester's mail app would show the button, and its press is the real
  // member's opt-out.
  it("drops the unsubscribe headers' address, so a tester cannot opt the member out", () => {
    const out = applyEmailRedirect(message({ listUnsubscribe: "https://example.org/unsubscribe?m=1&t=2" }), TESTERS);
    expect(out).not.toHaveProperty("listUnsubscribe");
  });

  it("replaces the recipients with the targets", () => {
    expect(applyEmailRedirect(message(), TESTERS).to).toEqual(TESTERS);
  });

  it("sends ONE message, not one per original recipient", () => {
    // Three people were addressed; the rewrite is still a single message, and
    // its To is the tester list rather than three copies of anything.
    const out = applyEmailRedirect(message({ to: ["a@example.org", "b@example.org", "c@example.org"] }), ["alan@example.org"]);
    expect(out.to).toEqual(["alan@example.org"]);
  });

  it("prefixes the subject with the intended recipient", () => {
    expect(applyEmailRedirect(message(), TESTERS).subject).toBe("[→ paula@example.org] Please check your Society details are up to date");
  });

  it("names up to three intended recipients in the subject and counts the rest", () => {
    expect(redirectSubjectPrefix(["a@example.org", "b@example.org"])).toBe("[→ a@example.org, b@example.org]");
    expect(redirectSubjectPrefix(["a@example.org", "b@example.org", "c@example.org"])).toBe("[→ a@example.org, b@example.org, c@example.org]");
    expect(redirectSubjectPrefix(["a@example.org", "b@example.org", "c@example.org", "d@example.org", "e@example.org"])).toBe("[→ a@example.org, b@example.org, c@example.org +2 more]");
  });

  it("puts a line at the top of the text body saying where it would have gone", () => {
    const out = applyEmailRedirect(message(), TESTERS);
    expect(out.text.startsWith("[Redirected] Harbour addressed this to paula@example.org.")).toBe(true);
    expect(out.text).toContain("alan@example.org, erin@example.org");
    // The original survives, whole and after it.
    expect(out.text).toContain("Dear Paula,\n\nPlease check your details.");
  });

  it("puts the same line inside the html <body>, not before the doctype", () => {
    const out = applyEmailRedirect(message(), TESTERS);
    const html = out.html!;
    expect(html.startsWith("<!doctype html>")).toBe(true);
    const banner = html.indexOf("[Redirected]");
    expect(banner).toBeGreaterThan(html.indexOf("<body"));
    expect(banner).toBeLessThan(html.indexOf("<p>Dear Paula,</p>"));
    // Text and html say the SAME thing — one function builds both.
    expect(html).toContain("paula@example.org");
  });

  it("falls back to prepending when the html has no <body> to sit inside", () => {
    const out = applyEmailRedirect(message({ html: "<p>bare fragment</p>" }), TESTERS);
    expect(out.html!.startsWith("<div")).toBe(true);
    expect(out.html).toContain("<p>bare fragment</p>");
  });

  it("leaves a text-only message text-only", () => {
    const out = applyEmailRedirect(message({ html: undefined }), TESTERS);
    expect(out.html).toBeUndefined();
  });

  it("escapes the intended address in the html banner", () => {
    // Nothing in the send path can put a '<' in an address — normaliseRecipients
    // sees to that — but a banner built by string concatenation is one caller
    // away from being the place it matters.
    const out = applyEmailRedirect(message({ to: ['"><script>@example.org'] }), TESTERS);
    expect(out.html).not.toContain("<script>");
    expect(out.html).toContain("&lt;script&gt;");
  });

  it("redirects Cc and Bcc too, and empties them", () => {
    // 🛑 Neither field exists in the send path — SesMessage carries `to` alone.
    // This is here so that adding one cannot add a recipient the redirect does
    // not cover: the rewrite is total over the Destination sendSes builds, and
    // this is what keeps it total.
    const out = applyEmailRedirect(message({ to: ["paula@example.org"], cc: ["chair@example.org"], bcc: ["office@example.org"] }), TESTERS);
    expect(out.to).toEqual(TESTERS);
    expect(out.cc).toBeUndefined();
    expect(out.bcc).toBeUndefined();
    // All three are named, so a tester can see who was Cc'd — the thing a Cc
    // silently loses.
    expect(out.subject).toBe("[→ paula@example.org, chair@example.org, office@example.org] Please check your Society details are up to date");
    expect(out.text).toContain("chair@example.org");
    expect(out.text).toContain("office@example.org");
  });

  it("dedupes an address that appears in both To and Cc", () => {
    const out = applyEmailRedirect(message({ to: ["paula@example.org"], cc: ["paula@example.org"] }), TESTERS);
    expect(out.subject).toBe("[→ paula@example.org] Please check your Society details are up to date");
  });

  it("does not mutate the message it was given", () => {
    const msg = message();
    applyEmailRedirect(msg, TESTERS);
    expect(msg.to).toEqual(["paula@example.org"]);
    expect(msg.subject).toBe("Please check your Society details are up to date");
    expect(msg.text.startsWith("Dear Paula,")).toBe(true);
  });

  it("keeps every other field, including the ones the transport needs", () => {
    const out = applyEmailRedirect({ ...message(), from: "Society <noreply@example.org>", replyTo: "office@example.org" }, TESTERS);
    expect(out.from).toBe("Society <noreply@example.org>");
    expect(out.replyTo).toBe("office@example.org");
  });

  it("says so honestly when the message had no recipients at all", () => {
    const out = applyEmailRedirect(message({ to: [] }), TESTERS);
    expect(out.subject).toBe("[→ no recipients] Please check your Society details are up to date");
    expect(out.text).toContain("nobody");
  });
});

describe("the environment-reading half", () => {
  const withVar = <T,>(value: string | undefined, fn: () => T): T => {
    const before = process.env.EMAIL_REDIRECT_TO;
    try {
      if (value === undefined) delete process.env.EMAIL_REDIRECT_TO;
      else process.env.EMAIL_REDIRECT_TO = value;
      return fn();
    } finally {
      if (before === undefined) delete process.env.EMAIL_REDIRECT_TO;
      else process.env.EMAIL_REDIRECT_TO = before;
    }
  };

  it("reads the variable at CALL time, so a restart is not needed to test it", () => {
    expect(withVar(undefined, redirectTargets)).toEqual([]);
    expect(withVar("alan@example.org", redirectTargets)).toEqual(["alan@example.org"]);
  });

  it("treats an empty variable as unset — the compose file's `${VAR:-}` case", () => {
    // Every optional variable in deploy/docker-compose.yml arrives PRESENT AND
    // EMPTY on a box that has not been switched on. src/lib/env.ts reads that as
    // unset, and a redirect to "" would be a redirect to nobody.
    expect(withVar("", redirectTargets)).toEqual([]);
    expect(withVar("", redirectStamp)).toBeNull();
  });

  it("stamps the database row with the addresses, or null", () => {
    expect(withVar(undefined, redirectStamp)).toBeNull();
    expect(withVar("alan@example.org, erin@example.org", redirectStamp)).toBe("alan@example.org, erin@example.org");
  });
});

describe("the warning names the consequence, not the setting", () => {
  it("says members receive nothing", () => {
    const line = redirectWarning(TESTERS);
    expect(line).toContain("alan@example.org, erin@example.org");
    expect(line).toContain("members receive nothing");
  });

  it("the body line names both ends", () => {
    const line = redirectBodyLine(["paula@example.org"], TESTERS);
    expect(line).toContain("paula@example.org");
    expect(line).toContain("alan@example.org");
    expect(line).toContain("received nothing");
  });
});

// ── The structural half ──────────────────────────────────────────────────────

/**
 * 🛑 THE GUARD THAT MAKES THE REDIRECT A CHOKEPOINT RATHER THAN A CONVENTION.
 *
 * `tests/unit/email-chokepoint.test.ts` already fixes WHO may call `sendSes`.
 * This fixes what `sendSes` does with what it is given: every field of the SES
 * request has to be read off the REDIRECTED message. The failure it exists to
 * catch is a future edit that reaches back past `out` for one field — the
 * Destination most of all — which would send to the real recipient while every
 * test above still passed.
 */
describe("the transport cannot route around the redirect", () => {
  const ROOT = join(import.meta.dirname, "../..");
  const ses = readFileSync(join(ROOT, "src/services/ses.ts"), "utf8");
  const body = /const body = \{[\s\S]*?\n {4}\};/.exec(ses)?.[0];

  it("builds the SES request from the redirected message and nothing else", () => {
    expect(body, "the `const body = {…}` literal in src/services/ses.ts could not be found — this guard has gone stale, fix the regex rather than deleting it").toBeTruthy();
    expect(body).toContain("Destination: { ToAddresses: out.to }");
    // `msg.` anywhere inside that literal is a field taken from BEFORE the
    // rewrite. There is no legitimate use for one.
    expect(body).not.toMatch(/\bmsg\./);
  });

  it("applies the redirect before it builds anything", () => {
    const applied = ses.indexOf("applyEmailRedirect(");
    expect(applied).toBeGreaterThan(-1);
    expect(applied).toBeLessThan(ses.indexOf("const body = {"));
  });

  it("leaves services/ses.ts as the only file that posts to SES at all", () => {
    // The allowlist next door (email-chokepoint.test.ts) fixes who may call
    // `sendSes`. This fixes the other bypass, the one an allowlist cannot see: a
    // file that skips the function and talks to the endpoint itself. One SES
    // caller is what makes "the redirect is applied at the transport" a complete
    // statement rather than a claim about one file.
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = join(dir, e.name);
        return e.isDirectory() ? walk(p) : /\.(ts|tsx|astro)$/.test(e.name) ? [p] : [];
      });
    const offenders = walk(join(ROOT, "src"))
      .filter((p) => /email\.\$\{?[A-Z_]*\}?[a-z0-9.-]*amazonaws\.com|\/v2\/email\/outbound-emails/.test(readFileSync(p, "utf8")))
      .map((p) => p.slice(ROOT.length + 1));
    expect(offenders).toEqual(["src/services/ses.ts"]);
  });

  it("holds no client and no fetch in the pure module", () => {
    const src = readFileSync(join(ROOT, "src/lib/email-redirect.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const forbidden of ["fetch(", "AwsClient", "postgres("]) expect(code).not.toContain(forbidden);
  });
});
