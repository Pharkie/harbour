/**
 * A member's name: one field, with the first/last pair kept as a derived mirror
 * (design §75, §82).
 *
 * `first_name` / `last_name` assumes a shape of person: it fails mononyms,
 * family-name-first orders, multiple family names, and anyone whose everyday
 * name is not their legal one.
 *
 * Two fields, doing two different jobs:
 *
 *   name        what the Society CALLS them: letters, email, the directory.
 *               One field, written however the name actually works.
 *   legal name  used ONLY where a form requires it: Gift Aid, HMRC, UKCP.
 *               Private, always. Null when it is the same, which is most people.
 *
 * 🛑 CHANGING ONE NEVER CHANGES THE OTHER: a member who changes their name gets
 * the Society's whole surface to follow without disturbing what is filed with
 * HMRC.
 *
 * 🛑 The label is "Name", not "Full name": "Full name / Name on record" does
 * not say which is which.
 *
 * Client-safe: no db, no env, no service imports, because both the SSR public
 * site and the admin React island read names and `src/admin/data.ts` cannot
 * import `src/services/**`.
 */

/** The shape any caller needs to resolve a name, during the transition. */
export type NameParts = {
  fullName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
};

/**
 * The name to show. THE ONLY WAY TO READ A MEMBER'S NAME.
 *
 * `full_name` is the truth; the pair is a derived mirror kept in step on write
 * until every read has moved over and it is dropped. Falling back here rather
 * than at each call site lets that migration go one file at a time, and is why
 * a nullable `full_name` never renders a blank.
 */
export function nameOf(m: NameParts): string {
  const full = (m.fullName ?? "").trim();
  if (full) return full;
  return [m.firstName ?? "", m.lastName ?? ""].map((p) => p.trim()).filter(Boolean).join(" ");
}

/**
 * The titles a typed name can open with. Harbour holds no title or honorific
 * column, so a title is kept where the name is kept (`full_name`, and the
 * billing on an event) and never becomes anybody's first name: "Dr Ada
 * Nkemelu" is "Dear Ada," and AN, not "Dear Dr," and DA. Lower case, without
 * the full stop some people write after one. The migration
 * 20260928T160810_guest_speaker_people applies the same list in SQL.
 */
export const NAME_TITLES: readonly string[] = ["dr", "prof", "professor", "mr", "mrs", "ms", "miss", "mx", "revd", "rev"];

/**
 * The name without one leading title, for deriving a first name or initials.
 * Only when something is left: a name that is only "Dr" stays as it is.
 */
export function withoutTitle(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const space = trimmed.indexOf(" ");
  if (space < 0) return trimmed;
  const head = trimmed.slice(0, space).replace(/\.$/, "").toLowerCase();
  return NAME_TITLES.includes(head) ? trimmed.slice(space + 1) : trimmed;
}

/**
 * Split a name into the dying pair, for writing the mirror ONLY.
 *
 * 🛑 NEVER USE THIS TO DISPLAY A NAME, and never add a caller that shows either
 * half to anybody. Splitting on the last space is wrong for "Ursula K. Le Guin",
 * for a family-name-first order, and for every mononym. It keeps the legacy
 * columns populated for code that has not moved yet, and goes with them.
 *
 * A mononym gives `last: ""`. A leading title is left out of the pair
 * (`withoutTitle`): the first name is what a letter opens "Dear" with.
 */
export function splitLegacyName(name: string): { firstName: string; lastName: string } {
  const parts = withoutTitle(name).split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "", lastName: "" };
  if (parts.length === 1) return { firstName: parts[0]!, lastName: "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1]! };
}

/**
 * Is the legal name a real, different fact — or just a copy of the name?
 *
 * The record shows Legal name ONLY when it differs (§82), and the account form
 * offers it behind a disclosure for the same reason: a distinction that applies
 * to a minority is a disclosure, not a field. Compared case- and
 * whitespace-insensitively so "JANE SMITH " does not read as a second name.
 */
export function hasDistinctLegalName(m: NameParts & { legalName?: string | null }): boolean {
  const legal = (m.legalName ?? "").trim();
  if (!legal) return false;
  return legal.toLowerCase() !== nameOf(m).trim().toLowerCase();
}

/**
 * The name that goes on a CPD certificate (§76).
 *
 * A certificate is EVIDENCE AT RE-REGISTRATION, so the name has to match what
 * the regulator holds rather than the name the member goes by. Falls back to
 * the ordinary name when there is no separate legal one, which is most members.
 *
 * 🛑 Where the two names differ, the copy must say WHICH ONE PRINTS BEFORE the
 * certificate is issued: a member finding their old name on a PDF already sent
 * is the harm the two-field split exists to prevent.
 */
export function certificateName(m: NameParts & { legalName?: string | null }): string {
  const legal = (m.legalName ?? "").trim();
  return legal || nameOf(m);
}
