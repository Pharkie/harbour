import type { APIRoute } from "astro";

import { safeNextPath } from "../../../../lib/safe-redirect.js";
import { SESSION_COOKIE, createSession } from "../../../../services/auth.js";
import { claimCheckoutSession } from "../../../../services/stripe.js";

// Stripe Checkout success redirect for journal purchases. Verifies the session
// server-side (paid ✓), settles the contribution (idempotent with the webhook),
// and — on the FIRST claim only, and only when this payment made the buyer's
// account — signs the browser in so they read what they just bought
// immediately. An account that already existed is never signed in from here
// (see `claimCheckoutSession`). Replays/shared URLs settle nothing and sign
// nobody in.
export const prerender = false;

export const GET: APIRoute = async ({ url, cookies, locals, redirect }) => {
  const back = safeNextPath(url.searchParams.get("back")) ?? "/journal";
  const sessionId = url.searchParams.get("session_id") ?? "";
  const claim = await claimCheckoutSession(sessionId);
  if (!claim.ok) return redirect(back, 303);

  if (claim.signInAs && !locals.member) {
    const { token, expiresAt } = await createSession(claim.signInAs);
    cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      expires: expiresAt,
      secure: url.protocol === "https:",
    });
  } else if (!locals.member && claim.memberId) {
    // An account that already existed: the purchase is recorded against it, and
    // they sign in the ordinary way to read it. Sent back to the page they
    // bought from, or it would still show the paywall and offer to sell them
    // the article again.
    return redirect(`/sign-in?next=${encodeURIComponent(`${back}?purchased=1`)}`, 303);
  }
  return redirect(`${back}?purchased=1`, 303);
};
