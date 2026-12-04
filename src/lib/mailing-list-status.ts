/**
 * What a mailing-list sign-up form says after /api/subscribe sends the reader
 * back with a flag. Shared by the sign-up band on every page and the
 * `mailing-list` embed, so the two never word the same answer differently.
 *
 * Pure and client-safe.
 */

/** The same sentence whether a link was sent or the address was already on
 *  the list: anything else would tell a stranger who is on it. */
export const SIGNUP_THANKS =
  "Thank you. Please check your email for a link to confirm. If you’re already on the list, there’s nothing more to do.";

const ERRORS: Record<string, string> = {
  invalid_email: "That email address doesn’t look right. Please check it and try again.",
  name_required: "Please give your first and last name.",
  rate: "Too many tries. Please try again later.",
};

export type SignupStatus = { subscribed: boolean; error: string | null };

export function signupStatus(params: URLSearchParams): SignupStatus {
  if (params.get("subscribed") === "1") return { subscribed: true, error: null };
  const reason = params.get("subscribe");
  return { subscribed: false, error: reason ? (ERRORS[reason] ?? null) : null };
}
