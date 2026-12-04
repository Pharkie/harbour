/** Where a sign-in may send you afterwards.
 *
 * WHY THIS IS NOT A STRING TEST: the obvious version — starts with "/", does not
 * start with "//" — reads as airtight and is not. Browsers parse a URL with the
 * WHATWG rules, which fold a backslash into a forward slash for http(s). So
 * "/\evil.com" is same-origin to `startsWith` and off-origin to every browser:
 *
 *   new URL("/\\evil.com", "https://example.test").href  →  "https://evil.com/"
 *
 * So the check asks the parser instead of guessing at it: resolve the candidate
 * against a throwaway origin and require that the origin survived. Whatever the
 * parser does with backslashes, tabs, newlines or anything added later, this
 * tracks it — because it is the same algorithm the browser will run on the
 * Location header.
 */

/** A base no real host can collide with — `.invalid` is reserved (RFC 2606). */
const PROBE_ORIGIN = "https://harbour.invalid";

/**
 * Returns a normalised same-origin path, or null if the value is missing,
 * relative, or resolves anywhere other than this origin.
 *
 * 🛑 THE ONE CHECK. A hand-written "starts with / and not //" lets
 * "/\evil.example" through; `tests/unit/safe-redirect.test.ts` fails on a new
 * copy. A caller wanting a yes/no rather than a path uses `isSameSitePath`.
 */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  // Must be site-root-relative. A bare "evil.com" would resolve relative to the
  // current page and is never something we want to honour.
  if (!value.startsWith("/")) return null;
  // A backslash, raw or percent-encoded. The parser below already folds a raw
  // one in the path into "/", which is how "/\evil.com" leaves; an encoded
  // one survives it as a same-origin path, but it is one careless decode away
  // from the same thing. No Harbour address contains either, so neither is
  // trusted rather than reasoned about.
  if (value.includes("\\") || /%5c/i.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PROBE_ORIGIN) return null;

  return `${url.pathname}${url.search}${url.hash}`;
}

/** Whether an address stays on this site: the yes/no form of `safeNextPath`. */
export const isSameSitePath = (value: unknown): boolean => safeNextPath(value) !== null;
