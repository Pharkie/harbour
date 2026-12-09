import { ORG_PASSWORD_WORDS } from "./org.js";

/**
 * What makes a password acceptable, in one place.
 *
 * A length floor PLUS a blocklist of the most-breached passwords, and **no
 * composition rules**: "one capital, one number, one symbol" produces
 * `Password1!` and a sticky note, and NCSC guidance advises against it. Length
 * and a blocklist remove the passwords attackers try first.
 *
 * 🛑 Platform-wide on purpose. Every path that sets a password goes through
 * `validateNewPassword` in services/account.ts, which calls this: the welcome
 * flow, the reset link, a member changing their own, and joining.
 *
 * Client-safe: no db, no env, no service imports, so the sign-up and account
 * forms can say the rule before the server has to refuse it.
 */

export const MIN_PASSWORD_LENGTH = 8;

/**
 * The passwords attackers try first.
 *
 * Deliberately SHORT and curated rather than a downloaded corpus of a million.
 * A long list is a large file to ship, to review and to keep, and the value is
 * overwhelmingly in the head of the distribution — these are the ones that appear
 * at the top of every breach-frequency analysis. It is compared after lower-casing
 * and trimming, so `Password` and ` 12345678 ` are caught too.
 *
 * The last few are ours: a member choosing a password on this site is more
 * likely than the general population to reach for the Society's own words.
 */
const WORST: readonly string[] = [
  "123456", "123456789", "12345678", "1234567890", "12345",
  "qwerty", "qwertyuiop", "password", "password1", "password123",
  "111111", "1234567", "abc123", "iloveyou", "monkey", "dragon",
  "sunshine", "princess", "football", "letmein", "welcome", "welcome1",
  "admin", "admin123", "login", "passw0rd", "starwars", "whatever",
  "trustno1", "superman", "baseball", "shadow", "master", "michael",
  "qazwsx", "zxcvbnm", "asdfghjkl", "000000", "654321", "666666",
  // Site-specific. Somebody setting a password on the organisation's site
  // reaches for its words, and an attacker who has read the home page knows
  // that. The organisation's own words are in its site configuration.
  ...ORG_PASSWORD_WORDS, "harbour", "harbour1",
  "therapy", "therapist", "psychotherapy", "society",
];

const BLOCKED = new Set(WORST);

/** "breached" is found by `services/breached-passwords.ts` (it needs the
 *  network), so `passwordProblem` below never returns it; the message and the
 *  range matching live here so the rules stay in one place. */
export type PasswordProblem = "short" | "common" | "breached";

/**
 * What is wrong with this password, or null if nothing is.
 *
 * Returns the reason rather than a boolean so the page can say which rule was
 * broken. "Please choose something longer" and "that one is too easily guessed"
 * are different instructions, and a single "weak password" leaves somebody
 * adding an exclamation mark to `password`.
 */
export function passwordProblem(password: unknown): PasswordProblem | null {
  if (typeof password !== "string") return "short";
  if (password.length < MIN_PASSWORD_LENGTH) return "short";
  if (BLOCKED.has(password.trim().toLowerCase())) return "common";
  return null;
}

/**
 * The rule, in the label rather than under the field: docs/copy-style.md
 * allows a hard limit the field enforces, written into the label, and no advice.
 *
 * Appended rather than spelt out at each site, so the screens that set a
 * password cannot disagree about the number, which is why
 * `MIN_PASSWORD_LENGTH` lives here.
 */
export const PASSWORD_LABEL_SUFFIX = ` · at least ${MIN_PASSWORD_LENGTH} characters`;

/**
 * Does Have I Been Pwned's range answer list this hash? `body` is the range
 * response for the first five hex characters of the SHA-1 (`SUFFIX:COUNT` per
 * line); `suffix` is the remaining 35, upper case. A count of 0 is padding
 * (`Add-Padding: true`), not a breach.
 */
export function rangeHasSuffix(body: string, suffix: string): boolean {
  for (const line of body.split(/\r?\n/)) {
    const [found, count] = line.trim().split(":");
    if (found === suffix && Number(count) > 0) return true;
  }
  return false;
}

export const PASSWORD_MESSAGES: Record<PasswordProblem, string> = {
  short: `Please choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`,
  common: "That password is one of the most commonly used ones, so it is the first thing anybody guesses. Please choose another.",
  breached: "That password has appeared in a data breach. Please choose another.",
};
