/**
 * THE RENEWAL NOTICE: what a signed-in member whose renewal is due is told, on
 * the banner across every page and at the top of the renewal journey's first
 * screen. A nudge, never a redirect: the member reaches every page
 * with it showing, and `/renew` is one press away.
 *
 * Client-safe. `services/required-actions.ts` (`renewalNoticeFor`) decides the
 * kind and the date; the middleware hands the answer to the layouts through
 * `Astro.locals.renewalNotice`, so the database is asked once per request.
 *
 * Each kind is a branch of `renewalIsDue`, and each line says what that member's
 * reminder email says (lib/system-email-templates.ts), so the banner and the
 * email agree.
 */

export type RenewalNoticeKind =
  /** Nothing will collect the renewal: they renew it themselves. */
  | "manual"
  /** A subscription will take the payment on the date. */
  | "auto"
  /** A granted free year is ending and nothing will collect the next one. */
  | "free-year"
  /** The date has passed and they are inside the grace before the lapse. */
  | "overdue"
  /** Nothing to pay: the yearly check of their details. */
  | "life";

export type RenewalNotice = {
  kind: RenewalNoticeKind;
  /** "1 December". Null only for a life member, who has no renewal date. */
  date: string | null;
  /** Overdue only: the day the daily lapse job ends the membership, the renewal
   *  date plus the grace (services/lapse-memberships.ts). */
  endsOn?: string;
};

export type RenewalNoticeCopy = {
  /** The banner's line and the journey's opening sentence. */
  line: string;
  /** The journey's second sentence: why to act. */
  why: string;
  /** The banner's button. */
  action: string;
};

const CARRIES_ON = "Renew now so your membership carries on without a break.";

export function renewalNoticeCopy(n: RenewalNotice): RenewalNoticeCopy {
  const date = n.date ?? "";
  switch (n.kind) {
    case "manual":
      return { line: `Your membership is due for renewal on ${date}.`, why: CARRIES_ON, action: "Renew" };
    case "free-year":
      return { line: `Your free year of membership ends on ${date}.`, why: CARRIES_ON, action: "Renew" };
    case "overdue":
      return {
        line: `Your membership ends on ${n.endsOn ?? ""} unless you renew.`,
        why: `Your renewal was due on ${date}.`,
        action: "Renew",
      };
    case "auto":
      return {
        line: `Your membership renews on ${date}.`,
        why: "We’ll take the payment from your saved card. Please check we still hold the right details for you.",
        action: "Check details",
      };
    case "life":
      return {
        line: "It’s time for your yearly check.",
        why: "Your membership is for life, so there’s nothing to pay. Please check we still hold the right details for you.",
        action: "Check details",
      };
  }
}

/** Where the banner's button goes: the journey's own front door. */
export const RENEWAL_NOTICE_HREF = "/renew";

/**
 * The session cookie the banner's close button writes. No `max-age`, so it ends
 * with the browser session, and sign-out clears it (api/auth/logout.ts), so the
 * banner is back at the next sign-in.
 */
export const RENEWAL_BANNER_HIDDEN_COOKIE = "harbour_renewal_banner_hidden";
