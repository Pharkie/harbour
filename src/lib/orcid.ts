// ORCID iD handling, shared by the public site, the admin island and the
// Crossref deposit. Pure — no DB, no env, no service imports (see CLAUDE.md).

/** Just the 16-character iD, as an author would write it on a manuscript. */
const BARE_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[X0-9]$/;

/**
 * ORCID's check digit — ISO 7064 MOD 11-2 over the first 15 digits.
 *
 * Crossref validates this on deposit ("checksum validation is performed upon
 * deposit via a system check"), so a mistyped iD is accepted by the pattern and
 * then rejected by the batch. Checking it when the iD is entered turns that into
 * an immediate, fixable error.
 */
export function hasValidChecksum(bare: string): boolean {
  const digits = bare.replace(/-/g, "");
  if (digits.length !== 16) return false;
  let total = 0;
  for (const ch of digits.slice(0, 15)) {
    const d = Number(ch);
    if (Number.isNaN(d)) return false;
    total = (total + d) * 2;
  }
  const remainder = total % 11;
  const result = (12 - remainder) % 11;
  return (result === 10 ? "X" : String(result)) === digits[15];
}

/**
 * Canonicalise an iD to the form Crossref accepts, or null if it isn't one.
 *
 * Accepts what people actually paste: a bare iD, an http or https URL, with or
 * without a trailing slash, and `orcid.org/...` with no scheme. Returns the
 * https URL form, which is what the deposit and the article page both want.
 */
export function normaliseOrcid(input: string | null | undefined): string | null {
  const value = bareForm(input);
  if (!BARE_RE.test(value) || !hasValidChecksum(value)) return null;
  return `https://orcid.org/${value}`;
}

/** What was typed, stripped to where the 16 characters should be. */
function bareForm(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .trim()
    .replace(/\/+$/, "")
    .replace(/^https?:\/\//i, "")
    .replace(/^orcid\.org\//i, "")
    .toUpperCase()
    .replace(/–|—/g, "-"); // en/em dash → hyphen
}

/**
 * Why a typed iD will not be saved, for the editor who typed it; null when it
 * is an iD, or nothing was typed (which clears it). Every place an iD is
 * entered refuses with this, so the author record never holds one the Crossref
 * deposit would then drop.
 *
 * `whose` names the author where the screen holds several.
 */
export function orcidError(input: string | null | undefined, whose?: string): string | null {
  if (!input?.trim() || normaliseOrcid(input)) return null;
  if (BARE_RE.test(bareForm(input))) {
    return `${whose ? `The ORCID iD for ${whose}` : "That ORCID iD"} has a mistyped character. Check it against the author’s ORCID record.`;
  }
  return `${whose ? `The ORCID iD for ${whose} isn’t in the right form.` : "That isn’t an ORCID iD."} One looks like 0000-0002-1825-0097.`;
}

/** The bare iD for display ("0000-0002-1825-0097"), or null. */
export function displayOrcid(value: string | null | undefined): string | null {
  const norm = normaliseOrcid(value);
  return norm ? norm.slice("https://orcid.org/".length) : null;
}
