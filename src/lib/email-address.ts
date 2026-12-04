/**
 * One rule for "is this a plausible email address".
 *
 * Client-safe (`src/lib/`) because a form validates before it submits and the
 * service validates again on the way in, so both halves need the same copy —
 * the shared-vocabulary rule in docs/conventions.md.
 *
 * 🛑 THE GATE THAT SENDS USES THIS RULE TOO. `services/email.ts`, the
 * chokepoint every transactional send passes through, may never be looser than
 * the forms in front of it: a lax gate behind strict checks stays safe only
 * while every future caller remembers to validate first.
 *
 * 🛑 Tightening a SEND path can strand stored data: measure every address held
 * on production against a new rule before changing it.
 *
 * Deliberately loose beyond the dot: something@something.something. Real
 * validation is the mail server's job — this catches a typo before it costs a
 * send, and an address a human typed into a form is the thing worth catching.
 */
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Trim and lower-case, then test. Callers on both sides must normalise the same
 *  way before asking, or a leading space makes a form and a service disagree. */
export function isEmailAddress(raw: string): boolean {
  return EMAIL_RE.test(raw.trim().toLowerCase());
}
