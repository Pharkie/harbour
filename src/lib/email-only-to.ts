import { isEmailAddress } from "./email-address.js";
import { env } from "./env.js";
import { redirectStamp, redirectTargets } from "./email-redirect.js";

/**
 * EMAIL_ONLY_TO=staff: a message goes out only to people who hold a staff role
 * in Harbour. Every other recipient is not sent, and the send is recorded as
 * not received, so the real one still goes once the mode is cleared.
 *
 * EMAIL_ONLY_TO=<address>,<address>: the same, but only to the addresses
 * listed (case and surrounding space ignored). For a beta where someone holding
 * a staff role must still receive nothing.
 *
 * ── WHAT IT IS FOR ──────────────────────────────────────────────────────────
 * The committee beta. Testers hold staff roles, so their sign-in links,
 * welcome, password resets and their own member emails reach their own inboxes;
 * nobody outside the committee receives anything. EMAIL_REDIRECT_TO sends
 * EVERYTHING to a list of addresses instead, which on a database of real
 * members is dozens of messages a day into one inbox.
 *
 * ── WHO COUNTS AS STAFF ─────────────────────────────────────────────────────
 * Read from the roles table at send time (`staffAddressesAmong`,
 * services/staff-roles.ts): the sign-in address of a person with a
 * `member_roles` row whose record is neither deleted nor archived. There is no
 * address list to keep: grant a role and that person's mail flows, take it away
 * and it stops.
 *
 * ── WHERE IT IS APPLIED ─────────────────────────────────────────────────────
 * In `sendSes()` (services/ses.ts), beside the redirect and for the same
 * reason: the campaign drain calls `sendSes` directly, so a filter above it
 * would leave the bulk send pointed at every member. A message with no staff
 * recipient makes no SES call and returns success with `withheld: true`; the
 * caller logs it as usual and the log row carries `STAFF_ONLY_STAMP`.
 *
 * ── ONE MODE AT A TIME ──────────────────────────────────────────────────────
 * Set together with EMAIL_REDIRECT_TO, or to anything but `staff` or a list of
 * addresses, and sending is refused (`emailModeRefusal`): `isSendingEnabled()` reads false, the app
 * logs it at startup and `email:check` STOPs. Neither reading of the pair is
 * safe to guess.
 *
 * 🛑 Pure except the env readers. No client, no fetch, no database.
 */

export type OnlyTo = "staff" | "list" | "unknown";

/** The addresses of a list value, lower-cased and deduped, or null when any
 *  part is not an address (then the value is `unknown`, which refuses). */
export function parseOnlyToList(
  raw: string | undefined | null,
): string[] | null {
  const parts = (raw ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0 || !parts.every(isEmailAddress)) return null;
  return [...new Set(parts)];
}

/** `staff`, in any case and with any surrounding space, or a comma-separated
 *  list of email addresses. Anything else that is not empty is `unknown`,
 *  which refuses sending. */
export function parseOnlyTo(raw: string | undefined | null): OnlyTo | null {
  const v = raw?.trim().toLowerCase();
  if (!v) return null;
  if (v === "staff") return "staff";
  return parseOnlyToList(v) ? "list" : "unknown";
}

/** EMAIL_ONLY_TO as read now. Empty is unset (the compose file's `${VAR:-}`). */
export const onlyTo = (): OnlyTo | null => parseOnlyTo(env("EMAIL_ONLY_TO"));

/** True while only staff receive email. */
export const isStaffOnly = (): boolean => onlyTo() === "staff";

/** The listed addresses while only they receive email, else `[]`. */
export const onlyToAddresses = (): string[] =>
  onlyTo() === "list" ? (parseOnlyToList(env("EMAIL_ONLY_TO")) ?? []) : [];

/**
 * Why sending is refused, or null when the mode is coherent. Pure: the two
 * values are parameters so `email:check` asks the same question of what it
 * read.
 */
export function modeRefusalOf(onlyToRaw: string | undefined | null, redirect: readonly string[]): string | null {
  const mode = parseOnlyTo(onlyToRaw);
  if (mode === "unknown")
    return `EMAIL_ONLY_TO is set to "${onlyToRaw?.trim()}". Harbour knows "staff" or a comma-separated list of email addresses, so nothing is sent until it is corrected or cleared.`;
  if (mode !== null && redirect.length > 0)
    return "EMAIL_ONLY_TO and EMAIL_REDIRECT_TO are both set, so nothing is sent until one of them is cleared.";
  return null;
}

/** The refusal for this process's environment, or null. */
export const emailModeRefusal = (): string | null => modeRefusalOf(env("EMAIL_ONLY_TO"), redirectTargets());

/**
 * What `redirected_to` holds on a row written while only staff receive email.
 *
 * 🛑 IT MEANS "WRITTEN IN STAFF-ONLY MODE", NOT "NOT RECEIVED". The column
 * default that writes it (db/schema/communications.ts) cannot see the row's
 * member, so every row written in the mode carries it. A reader resolves it by
 * asking whether the member holds a staff role: staff received theirs, nobody
 * else did. `alreadySent` (services/renewal-reminders.ts) and the person
 * record's history (services/members-history.ts) are the two readers.
 */
export const STAFF_ONLY_STAMP = "staff only";

/**
 * The stamp's prefix on a row written while only listed addresses receive
 * email: `only to: a@example.org, b@example.org`. The list rides on the row because the
 * mode is cleared at cut-over, and a reader then still has to know who was on
 * it. Resolved like the staff stamp: the member received theirs when their
 * sign-in address is on it (`reachedMember`). Not an address, so it never reads
 * as a redirect.
 */
export const ONLY_TO_PREFIX = "only to: ";

/** The addresses on a list-mode stamp, or null for any other stamp. */
export const onlyToStampAddresses = (stamp: string | null): string[] | null =>
  stamp?.startsWith(ONLY_TO_PREFIX)
    ? stamp.slice(ONLY_TO_PREFIX.length).split(", ")
    : null;

/** True for a stamp whose reading depends on who the member is: staff-only,
 *  or listed addresses. A redirected row reached nobody either way. */
export const isOnlyToStamp = (stamp: string | null): boolean =>
  stamp === STAFF_ONLY_STAMP || onlyToStampAddresses(stamp) !== null;

/**
 * The stamp for a row written now: the redirect's addresses, the staff-only
 * marker, the listed addresses, or null when mail goes to its real recipients.
 * The column default on `member_communications.redirected_to` and the campaign
 * drain's claim.
 */
export const deliveryStamp = (): string | null => {
  const listed = onlyToAddresses();
  return (
    redirectStamp() ??
    (isStaffOnly()
      ? STAFF_ONLY_STAMP
      : listed.length > 0
        ? `${ONLY_TO_PREFIX}${listed.join(", ")}`
        : null)
  );
};

/** True while mail is not going to its real recipients, by redirect, staff-only
 *  or a list. `alreadySent` counts every logged row then: sending again would
 *  reach only the same inbox, or nobody. */
export const isDiverting = (): boolean =>
  redirectTargets().length > 0 || isStaffOnly() || onlyToAddresses().length > 0;

/**
 * Whether a logged email reached its member: an unstamped row did, a
 * staff-only row did when the member holds a staff role (`staffNow`), a
 * list-mode row did when the member's sign-in address (`email`) is on it, and
 * a redirected row did not. The one reading of the stamp, shared by
 * `alreadySent` and the person record's history.
 */
export const reachedMember = (
  redirectedTo: string | null,
  staffNow: boolean,
  email?: string | null,
): boolean => {
  if (redirectedTo === null) return true;
  if (redirectedTo === STAFF_ONLY_STAMP) return staffNow;
  const listed = onlyToStampAddresses(redirectedTo);
  return (
    listed !== null && !!email && listed.includes(email.trim().toLowerCase())
  );
};

/** The person record's note on a staff-only row that did not reach them. */
export const STAFF_ONLY_NOTE = "not sent: only staff receive email";

/** The person record's note on a list-mode row that did not reach them. */
export const ONLY_TO_NOTE = "not sent: only listed testers receive email";

/** The one loud line, for the startup log and `email:check`. It names the
 *  consequence, like the redirect's. */
export const STAFF_ONLY_WARNING = "EMAIL_ONLY_TO=staff: staff receive their own email; nobody else receives anything.";

/** The loud line for list mode. Names the addresses when there are few, and
 *  otherwise only how many, so a log never carries a long list. */
export const onlyToWarning = (listed: readonly string[]): string =>
  `EMAIL_ONLY_TO lists ${listed.length} ${listed.length === 1 ? "address" : "addresses"}${listed.length <= 3 ? ` (${listed.join(", ")})` : ""}: only ${listed.length === 1 ? "it receives" : "they receive"} email; nobody else receives anything.`;
