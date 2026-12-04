import { blockedTarget } from "./link-check.js";

// Tidy-ups for free-text member fields that show in the directory, so casing and
// multi-value entries stay consistent however they were typed or imported.

/** Title-case a name that's clearly mis-cased — ALL CAPS ("GIANFRANCO") or all
 *  lower ("buffardi"). A deliberately mixed-case name (McDonald, van der Berg,
 *  O'Brien) is left untouched. Caps after a space, hyphen, or apostrophe. */
export function titleCaseName(name: string): string {
  const t = name.trim();
  if (!t) return t;
  const hasUpper = /\p{Lu}/u.test(t);
  const hasLower = /\p{Ll}/u.test(t);
  if (hasUpper && hasLower) return t; // intentional mixed case — don't touch
  if (!hasUpper && !hasLower) return t; // no letters
  return t.toLowerCase().replace(/(^|[\s’'-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/** Full name tidy: title-case the casing (titleCaseName) AND fix the common
 *  prefix-spacing slips — "O Connor" → "O'Connor", "Mc Donald" → "McDonald",
 *  "Mac Leod" → "MacLeod" — where a capitalised name follows. */
export function tidyName(name: string): string {
  return titleCaseName(name)
    .replace(/\bO (?=\p{Lu})/gu, "O'")
    .replace(/\bMc (?=\p{Lu})/gu, "Mc")
    .replace(/\bMac (?=\p{Lu})/gu, "Mac");
}

/** Tidy a "City, Country" location: title-case each comma part, but keep a 2–3
 *  letter ALL-CAPS token as a country code (UK, USA, IT). */
const LOCATION_SMALL_WORDS = new Set(["on", "upon", "nr", "by", "of", "the", "and"]);
const UK_POSTCODE = /^[A-Za-z]{1,2}\d[A-Za-z\d]?(\s*\d[A-Za-z]{2})?$/;

export function tidyLocation(loc: string): string {
  const t = loc.trim();
  if (!t) return t;
  const parts = t.split(",").map((p) => p.trim()).filter(Boolean);
  // Title-case a segment, then lower the join-words wherever they sit, space- or
  // hyphen-joined ("Henley On Thames" / "Henley-On-Thames" → "…on…").
  const cased = (p: string) =>
    titleCaseName(p).replace(/\p{L}+/gu, (w, offset: number) => (offset > 0 && LOCATION_SMALL_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : w));
  return parts
    .map((p, i) => {
      // The last segment of a multi-part location is the country: a 2–3 letter
      // token is a code (UK/IT/USA), upper-cased.
      if (i === parts.length - 1 && parts.length >= 2 && /^[A-Za-z]{2,3}$/.test(p)) return p.toUpperCase();
      // A postcode (always has a digit) upper-cases whole (EH99 1sp → EH99 1SP).
      if (/\d/.test(p) && UK_POSTCODE.test(p)) return p.toUpperCase();
      // A lone 2-letter ALL-CAPS token is an ambiguous code (CA/SG) — leave it.
      if (parts.length === 1 && /^[A-Z]{2}$/.test(p)) return p;
      return cased(p);
    })
    .join(", ");
}

export const MAX_WEBSITES = 3;

const withScheme = (s: string) => (/^https?:\/\//i.test(s) ? s : `https://${s}`);
const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Normalise free-text website(s) into up to MAX_WEBSITES absolute-https URLs,
 *  newline-separated for storage. Handles members who jammed several into one
 *  field with ";", spaces, commas, or "%20". Empty → null. */
export function normaliseWebsites(raw: string): string | null {
  const parts = safeDecode(raw)
    .split(/[\s;,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(withScheme);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of parts) {
    const k = u.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(u);
    }
    if (out.length >= MAX_WEBSITES) break;
  }
  return out.length ? out.join("\n") : null;
}

/**
 * What is wrong with one website entry.
 *
 * - `malformed` — it is not a web address at all. "wwwexample", "example,com",
 *   a host with no dot in it.
 * - `not_public` — it parses perfectly and is somewhere nobody outside this
 *   machine could reach.
 */
export type WebsiteProblem = "malformed" | "not_public";

/**
 * Every website entry that cannot be stored, and why — after the same split and
 * https-prefixing the normaliser applies.
 *
 * The first test is deliberately basic: it parses as a URL and its host has a
 * dot. That catches the typo at the moment of typing, which is the job; proving
 * the site is UP is the monthly reachability check (services/website-check.ts).
 *
 * 🛑 THE SECOND TEST IS THE SSRF GATE, AND IT IS THE SAME ONE THE FETCHER USES.
 * `blockedTarget` (lib/link-check.ts) decides where Harbour is willing to send a
 * request. `http://169.254.169.254/latest/meta-data/`,
 * `http://metadata.google.internal/`, `http://127.0.0.10:4321/admin` and
 * `http://192.168.1.10:5432/` are each a well-formed address with a dotted host
 * and a two-letter last label; fetched from inside the box, on the private
 * Docker network, with the outcome shown back on the member's own profile, any
 * one is a status oracle over the private network, operable by any member.
 *
 * 🛑 ONE PREDICATE, NOT A SECOND SPELLING OF IT. The fetcher refuses these
 * addresses too, so a save-time copy that drifted would let something through
 * that then reported "not answering" for ever — a member staring at a refusal
 * nobody could explain. Importing the fetcher's own question is what keeps the
 * two answers the same. It also means an unusual PORT is refused at save
 * (`https://example.org:8443/`): the checker would decline it every month, and
 * storing an address we have already decided never to fetch is worse than
 * saying so now.
 */
export function websiteProblems(raw: string): { url: string; problem: WebsiteProblem }[] {
  const out: { url: string; problem: WebsiteProblem }[] = [];
  for (const u of safeDecode(raw)
    .split(/[\s;,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(withScheme)) {
    let host: string;
    try {
      host = new URL(u).hostname;
    } catch {
      out.push({ url: u, problem: "malformed" });
      continue;
    }
    if (!(host.includes(".") && !host.startsWith(".") && !host.endsWith(".") && host.split(".").at(-1)!.length >= 2)) {
      out.push({ url: u, problem: "malformed" });
      continue;
    }
    if (blockedTarget(u)) out.push({ url: u, problem: "not_public" });
  }
  return out;
}

/** The entries that cannot be stored, whatever is wrong with them. Kept because
 *  "is any of this unusable?" is the question most callers actually have. */
export function invalidWebsites(raw: string): string[] {
  return websiteProblems(raw).map((p) => p.url);
}

/** Split a stored (newline-separated) website value back into a list for display
 *  and for the per-URL profile inputs. */
export function websiteList(stored: string): string[] {
  return stored.split(/\n+/).map((s) => s.trim()).filter(Boolean);
}
