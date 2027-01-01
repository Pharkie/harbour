/**
 * How long a reset link lives, and the words for saying so.
 *
 * The words below are DERIVED from the milliseconds rather than written beside
 * them, so a page can never state a lifetime the token does not have.
 *
 * Client-safe, so the admin island can use it (it cannot import
 * `src/services/**`, src/admin/CLAUDE.md): the send confirmation on the member
 * record states the same lifetime the member reads on the page the link opens.
 *
 * 🛑 One home. The service imports these to mint tokens; nobody restates them.
 */

/**
 * `welcome` is ninety days because it is the cut-over link, sent once to every
 * member when the move is announced, and someone who does their admin monthly
 * is a normal member rather than an edge case. `set-password` is the
 * guest-purchase link, and `restore` the same for a buyer whose record is
 * archived: using it also brings the record back. `reset` is the ordinary forgotten-password hour, and is
 * also what staff issue from a member record.
 */
export const TOKEN_TTL_BY_PURPOSE = {
  reset: 60 * 60 * 1000,
  "set-password": 7 * 24 * 60 * 60 * 1000,
  welcome: 90 * 24 * 60 * 60 * 1000,
  restore: 7 * 24 * 60 * 60 * 1000,
  /**
   * The free-first-year join's "confirm your email address" link. Seven days,
   * matching `set-password`: long enough that somebody who joined on a Friday
   * evening is not shut out by Monday, short enough that the application does not
   * sit unconfirmed for a term. The membership behind it is `pending` and gives
   * nothing until the office approves it, so the lifetime is about convenience,
   * not risk.
   */
  verify: 7 * 24 * 60 * 60 * 1000,
  /**
   * "Confirm your email address", to the address staff have just put on a
   * record. It proves the address and nothing else: it neither signs anybody in
   * nor sets a password. Seven days, as `verify`.
   */
  "confirm-address": 7 * 24 * 60 * 60 * 1000,
} as const;

export type TokenPurpose = keyof typeof TOKEN_TTL_BY_PURPOSE;

/**
 * The link that confirms a member's new sign-in email (services/email-change.ts).
 * Seven days, as `verify`: the same act of proving an address. Not a purpose
 * above, because it is not a password link and lives in its own table.
 */
export const EMAIL_CHANGE_TTL_MS = TOKEN_TTL_BY_PURPOSE.verify;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Spelled out because these appear mid-sentence in member-facing prose, where
 *  "7 days" reads as machine output. Anything not in the table falls back to
 *  digits rather than to a wrong word. */
const SPELLED: Record<number, string> = {
  1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven",
  14: "fourteen", 21: "twenty-one", 28: "twenty-eight", 30: "thirty", 60: "sixty", 90: "ninety",
};

/** "one hour", "seven days", "ninety days" — the duration alone, for dropping
 *  into a sentence. */
export function linkLifetime(purpose: TokenPurpose): string {
  const ms = TOKEN_TTL_BY_PURPOSE[purpose];
  const [n, unit] = ms % DAY === 0 ? [ms / DAY, "day"] : ms % HOUR === 0 ? [ms / HOUR, "hour"] : [Math.round(ms / 60_000), "minute"];
  return `${SPELLED[n] ?? n} ${unit}${n === 1 ? "" : "s"}`;
}

/** What staff and members are told, in the one place that decides it.
 *
 *  `reset` is phrased "after they're sent" because that is when its hour starts
 *  and staff issuing one need to know the clock is already running; the other
 *  two are long enough that the start point is not the reader's problem. */
export const LINK_LIFETIME_SENTENCE: Record<TokenPurpose, string> = {
  reset: `Reset links expire ${linkLifetime("reset")} after they're sent.`,
  "set-password": `This link works for ${linkLifetime("set-password")}.`,
  welcome: `This link works for ${linkLifetime("welcome")}.`,
  verify: `This link works for ${linkLifetime("verify")}.`,
  restore: `This link works for ${linkLifetime("restore")}.`,
  "confirm-address": `This link works for ${linkLifetime("confirm-address")}.`,
};
