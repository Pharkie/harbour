import { shortDate } from "./format.js";
import { isBroken, type LinkOutcome } from "./link-check.js";

/**
 * The monthly reachability check on a listed member's website address — the
 * rules, with no I/O in them.
 *
 * Save-time validation (`invalidWebsites`, lib/membertext.ts) already catches
 * "wwwexample" and "example,com" at the moment of typing. It cannot catch the
 * address that was right in 2019 and stopped resolving in 2024, which is the
 * one a person looking for a therapist actually clicks. That is this.
 *
 * Client-safe (no DB, no env, no fetch), because three places need the same
 * answers: the job that does the fetching (services/website-check.ts), the
 * admin record, and the member's own profile page. What counts as broken is not
 * decided here: it is lib/link-check.ts's rule, shared with the broken-links
 * report.
 */

/**
 * What one check concluded.
 *
 * 🛑 `blocked` IS NOT A FAILURE, AND IT IS THE WHOLE REASON THIS IS THREE
 * VALUES RATHER THAN A BOOLEAN. A great many perfectly working sites sit
 * behind Cloudflare or similar and answer a scripted request with 403 while
 * serving every real visitor normally. A 401/403/429 is a server that ANSWERED
 * and declined to serve US specifically — evidence the host is up, not that
 * the member's site is broken. Emailing a therapist to say their working
 * website is down is a worse outcome than never noticing a dead one: it costs
 * them a wasted half-hour and costs the Society the credibility of the next
 * notice it sends.
 */
export type WebsiteOutcome = "ok" | "broken" | "blocked";

/**
 * The checker's outcome (lib/link-check.ts) in this job's three values.
 * Broken is `isBroken`, the one definition both jobs use; a refusal aimed at
 * us is `blocked`; everything else answered, a redirect that lands included.
 */
export function websiteOutcome(outcome: LinkOutcome): WebsiteOutcome {
  if (isBroken(outcome)) return "broken";
  return outcome === "bot_protected" ? "blocked" : "ok";
}

/**
 * How many CONSECUTIVE monthly runs an address must come back `broken` before
 * the member hears about it. Two: one failure is a blip — a certificate
 * renewing, a host rebooting, our own network — and a month is long enough
 * that two in a row is a real outage rather than a bad five minutes.
 */
export const FAILURES_BEFORE_EMAIL = 2;

/** The most requests one run will make to a single host. Several members can
 *  share a directory-builder host, and a monthly sweep is no reason to look
 *  like a scraper to it. Addresses over the cap are skipped, not failed — the
 *  job orders by least-recently-checked, so they lead next month's queue. */
export const MAX_PER_HOST = 5;

/** The host of a URL, lowercased, or "" when it will not parse (the job never
 *  fetches one of those — an unparseable URL cannot have got past save-time
 *  validation, and if one did it is broken by definition). */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Has this address earned an email? Broken for at least `FAILURES_BEFORE_EMAIL`
 * runs in a row, and not already reported for this episode.
 *
 * `notifiedAt` is what makes it ONE email rather than one every month for ever:
 * it is stamped when the notice goes out and cleared the moment the address
 * answers again, so a site that breaks, is fixed, and breaks again next year
 * gets a second notice while a site left broken gets only the first.
 */
export function shouldNotify(check: { outcome: WebsiteOutcome; consecutiveFailures: number; notifiedAt: Date | null }): boolean {
  return check.outcome === "broken" && check.consecutiveFailures >= FAILURES_BEFORE_EMAIL && check.notifiedAt == null;
}

/** The consecutive-failure count after an outcome. Anything that is not a
 *  failure clears the run — including `blocked`, which is not evidence of a
 *  problem and must not accumulate towards an email. */
export function nextFailureCount(previous: number, outcome: WebsiteOutcome): number {
  return outcome === "broken" ? previous + 1 : 0;
}

/**
 * The one line the admin record and the member's own profile show under the
 * website field: "Checked 14 Jul 2026 · OK".
 *
 * One formatter for both screens on purpose. They are the same fact shown to
 * two audiences, and the member's version saying something subtly different
 * from the staff version is how a support email starts.
 *
 * The wording for a failure is "not answering", not "broken" or "dead": it is
 * what we actually observed, it is true of a site that is merely down today,
 * and it does not accuse the member of anything. `blocked` reads as checked
 * and fine, because that is what it is — the distinction matters to the job,
 * not to a reader.
 */
export function websiteCheckLine(check: { lastCheckedAt: Date; outcome: WebsiteOutcome }): string {
  const state = check.outcome === "broken" ? "not answering" : "OK";
  return `Checked ${shortDate(check.lastCheckedAt)} · ${state}`;
}

/** The shape both UI surfaces receive per address. Dates cross as ISO strings —
 *  the admin island gets JSON, so a `Date` would arrive as a string anyway and
 *  the two screens would format it two different ways. */
export type WebsiteCheckView = { url: string; outcome: WebsiteOutcome; lastCheckedAt: string };

/** `websiteCheckLine` for a view that has crossed the wire. */
export const websiteCheckLineFor = (v: WebsiteCheckView): string =>
  websiteCheckLine({ lastCheckedAt: new Date(v.lastCheckedAt), outcome: v.outcome });
