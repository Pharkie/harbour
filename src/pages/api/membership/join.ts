import type { APIRoute } from "astro";

import { encodeJoinDraft, JOIN_DRAFT_COOKIE, JOIN_DRAFT_MAX_AGE, type JoinDraft } from "../../../lib/join-draft.js";
import { renewedLandingPath, type RenewalScreen } from "../../../lib/membership-renewal.js";
import { isEmailConfigured } from "../../../services/email.js";
import { startJoin } from "../../../services/membership.js";
import { cardsOpenAtLaunch } from "../../../services/stripe-client.js";
import { clientIp, consume } from "../../../services/rate-limit.js";
import { trustedOrigin } from "../../../lib/allowed-hosts.js";

// Membership join. Form POST (works without JS): create the account (if new) +
// a pending membership, then send them to Stripe Checkout. Astro's checkOrigin
// guards the POST against CSRF.
//
// 🛑 NO SESSION UNTIL PAID. Signing a new joiner in before the payment would
// hand out a Set-Cookie only an unknown address gets, telling a stranger which
// addresses the Society has had: an unknown address and an archived one otherwise
// get the same 303 to Checkout. The joiner signs in AFTER paying, with the
// password they chose, from `/sign-in?joined=1` (services/membership.ts builds
// that success URL); a session handed out at the door is a session handed to
// whoever typed the address.
export const prerender = false;

/**
 * Per IP, per hour. The route writes a member, a credential, a `pending`
 * membership and a live Stripe Checkout Session, which a script could otherwise
 * hold open for every address as fast as it could type.
 *
 * Ten is deliberately loose. Joining is a once-a-year act for one person, so the
 * only honest traffic that gets near it is a household or an institution behind
 * one NAT, and even that has to try eleven times in an hour.
 */
const JOIN_LIMIT = 10;
const JOIN_WINDOW = 60 * 60;

export const POST: APIRoute = async ({ request, clientAddress, url, locals, redirect, cookies }) => {
  const form = await request.formData();
  const tierSlug = String(form.get("tierSlug") ?? "");
  // 🛑 A RENEWAL GOES BACK WHERE IT WAS PRESSED: "Renew now" posts here from the
  // account card and the welcome and renew card steps, and a refusal must not
  // land an overdue member in the join funnel.
  //
  // A CLOSED SET of three words rather than a path from the form: a path here
  // is an open redirect with extra steps.
  const from = String(form.get("from") ?? "");
  const renewal: RenewalScreen | null = from === "welcome-card" || from === "renew-card" || from === "account" ? from : null;
  const back = `/join?tier=${encodeURIComponent(tierSlug)}`;
  // Before launch "Renew now" is not drawn (`cardsOpenAtLaunch`): a renewal
  // posted anyway goes back to the screen it came from, before Stripe is asked.
  // A new join is not a renewal and is left alone.
  if (renewal && cardsOpenAtLaunch()) {
    return redirect(renewal === "account" ? "/account" : renewal === "renew-card" ? "/renew/step/card" : "/welcome/step/card", 303);
  }

  // 🛑 A REFUSAL HANDS THE ANSWERS BACK: every `${back}&error=` below is a 303
  // to the form, and the draft rides a one-shot cookie rather than the query
  // string so the joiner need not retype it (see src/lib/join-draft.ts for why,
  // and for why the password is not in it).
  const draft: JoinDraft = {
    firstName: String(form.get("firstName") ?? ""),
    lastName: String(form.get("lastName") ?? ""),
    email: String(form.get("email") ?? ""),
    marketingOptIn: form.get("marketingOptIn") != null,
    course: String(form.get("course") ?? ""),
    institution: String(form.get("institution") ?? ""),
    registryEmail: String(form.get("registryEmail") ?? ""),
  };
  /** Land back on the join form with what they typed still in it. */
  const backToForm = (query: string): Response => {
    cookies.set(JOIN_DRAFT_COOKIE, encodeJoinDraft(draft), {
      httpOnly: true,
      sameSite: "lax",
      path: "/join",
      maxAge: JOIN_DRAFT_MAX_AGE,
      secure: url.protocol === "https:",
    });
    return redirect(`${back}${query}`, 303);
  };

  // Keyed on the address pressing the button, never on the email in the form:
  // a per-address counter would answer "has anybody tried this one before?",
  // which is the question startJoin goes to some trouble not to answer.
  // consume() returns TRUE for allowed.
  if (!(await consume(`join:${clientIp(request, clientAddress)}`, JOIN_LIMIT, JOIN_WINDOW))) {
    return backToForm("&error=rate");
  }

  const result = await startJoin(
    locals.actor,
    {
      tierSlug,
      firstName: String(form.get("firstName") ?? ""),
      lastName: String(form.get("lastName") ?? ""),
      email: String(form.get("email") ?? ""),
      password: String(form.get("password") ?? ""),
      marketingOptIn: form.get("marketingOptIn") != null,
      ...(renewal ? { returnTo: renewal } : {}),
      // The three answers the membership secretary judges. Ignored on every join
      // that is not an application for a free first year — `startJoin` decides
      // which this is, not the form.
      course: String(form.get("course") ?? ""),
      institution: String(form.get("institution") ?? ""),
      registryEmail: String(form.get("registryEmail") ?? ""),
    },
    { baseUrl: trustedOrigin(url) },
  );

  if (!result.ok) {
    // Every refusal of a RENEWAL is answered on the renewal's own screen, never
    // in the join funnel.
    if (renewal) {
      // 🛑 `already_member` IS A RENEWAL THAT HAS LANDED, NOT A FAILURE: "Renew
      // now" pressed in a tab left open after the renewal was paid in another.
      // They are a paid-up member, so they land where that payment sent them.
      if (result.reason === "already_member") return redirect(renewedLandingPath(renewal), 303);
      // Two flashes:
      //  - `payments_not_live`, the tier carries no Stripe Price (decision 9):
      //    `no-price`, which only a payments-off beta or dev reaches, and which
      //    the screens leave unsaid.
      //  - Everything else (`payment_unavailable`, and the race `bad_tier` a
      //    stale tab can produce): nothing was taken and trying again is right.
      const flash = result.reason === "payments_not_live" ? "no-price" : "renewal-error";
      if (renewal === "account") return redirect(`/account?billing=${flash}`, 303);
      return redirect(`${renewal === "renew-card" ? "/renew" : "/welcome"}/step/card?cards=${flash}`, 303);
    }
    if (result.reason === "bad_tier") return redirect("/membership?error=tier", 303);
    // A join nothing can pay for goes back to /membership, which says the payment
    // could not be started and gives the office address.
    if (result.reason === "payments_not_live") return redirect("/membership?error=payments_not_live", 303);
    // 🛑 `payment_unavailable` GOES BACK TO /join, NOT /membership. This is a
    // live Stripe refusing, so the person needs the form they just filled in
    // and a sentence saying to try again, with their email still free to use.
    return backToForm(`&error=${result.reason}`);
  }

  // 🛑 THE LINK TRAVELS IN THE URL ONLY WHILE SENDING IS UNCONFIGURED, because
  // the page it lands on has to print it (under "Couldn't send the email."): a
  // public applicant has no office to fetch it from, and a page claiming a link
  // is in their inbox when nothing was sent would be false.
  //
  // The cost: the token reaches this browser's history and the box's access
  // log. It does NOT reach a third party (`Referrer-Policy:
  // strict-origin-when-cross-origin`, src/middleware.ts), and what it opens is a
  // `pending` application that gives nothing until a person approves it. The
  // branch clears itself once SES is configured.
  if (result.applied && result.verifyPath && !isEmailConfigured()) {
    return redirect(`${result.landing}?verify=${encodeURIComponent(result.verifyPath)}`, 303);
  }

  // One outcome for every address that gets this far: a 303, and no Set-Cookie.
  return redirect(result.landing, 303);
};
