import { MEMBERS_ONLY_REASON } from "./members-only.js";

// What to SAY and WHERE TO SEND somebody a members-only thing has just refused.
//
// 🛑 `/sign-in` IS THE WRONG DESTINATION FOR SOMEBODY ALREADY SIGNED IN:
// `sign-in.astro` bounces a signed-in visitor to `/account` and drops `next`,
// so a former member who clicked a members-only PDF would land on their own
// account page with no explanation. So the destination is a FUNCTION OF WHO IS
// ASKING, and it lives here, next to the words, client-safe, importable by an
// Astro page and a React island alike. A members-only refusal must not build
// its own sign-in link (tests/unit/member-gate.test.ts enforces it).
//
// The membership test itself is services/membership-check.ts, server-side
// because it is a database question. This file is what happens after it says no.
//
// `reason` rides on the sign-in URL so the page somebody LANDS on can explain
// why they are there; the e2e specs assert the exact URLs.

// 🛑 EVERY FUNCTION HERE TAKES `signedIn` AND NOTHING ELSE, deliberately.
//
// The obvious signature is `{ signedIn, isMember }`, and it is wrong: these are
// only ever called once a gate has ALREADY refused, so `isMember` is false by
// construction. A parameter that can only hold one value is not a parameter —
// it is a place for a future caller to pass the wrong thing and be believed.

/**
 * Where a refused reader should be sent.
 *
 * Signed out → sign in, and come back to what they wanted. Signed in → the
 * membership page: signing in is not their problem, and `/sign-in` would bounce
 * them straight to `/account` having dropped `next`.
 */
export function memberGateHref(signedIn: boolean, returnTo: string): string {
  if (signedIn) return `/membership?reason=${MEMBERS_ONLY_REASON}`;
  return `/sign-in?next=${encodeURIComponent(returnTo)}&reason=${MEMBERS_ONLY_REASON}`;
}

/**
 * The one line that explains the refusal.
 *
 * Names the actual state rather than the fix: "Please sign in", said to
 * somebody already signed in, reads as a broken site rather than a fact about
 * their membership.
 */
export function memberGateMessage(signedIn: boolean): string {
  return signedIn ? "This is for members. Your membership has ended." : "This is for members. Sign in to continue.";
}

/** The label on the way out of that message. */
export function memberGateAction(signedIn: boolean): string {
  return signedIn ? "Renew membership" : "Sign in";
}
