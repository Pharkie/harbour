import type { APIRoute } from "astro";

import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { completeWizard, wizardCompleteness } from "../../../services/member-wizard.js";

/**
 * Finishing.
 *
 * 🛑 Which record is finished depends on the mode. The cut-over writes
 * `member_onboarding.completed_at`: one row, one journey, ever. The annual
 * round writes `member_renewal_checks` for the cycle the member is in, which is
 * the row the office reads to see who has confirmed this year and the row a
 * reminder must check before writing to anybody. `completeWizard` picks.
 *
 * There is no "Not now" here: `StepDone` renders one button, "Submit", and the
 * cut-over is a tunnel. `member_onboarding.dismissed_at` is read by the funnel
 * (services/required-actions.ts) and written by nothing (`dismissOnboarding` has
 * no caller).
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect, locals }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  if (!locals.member) return redirect(`/sign-in?next=${wizardStepHref(mode, "done")}`, 303);

  // 🛑 The completeness check runs on the press. `StepDone` draws the Submit even
  // while gaps are open, and any page is a snapshot: an answer can be undone in
  // another tab, by a "Remove" on the last address, or by walking back and
  // clearing a field. Recording a confirmation over that would switch the renewal
  // banner off for a year on a journey the member did not finish, and nothing
  // downstream can undo it.
  //
  // It redirects rather than 400s: the member did nothing wrong, and the finish
  // step renders the same gaps as links to the steps that fix them.
  const { complete } = await wizardCompleteness(locals.actor, mode);
  if (!complete) return redirect(`${wizardStepHref(mode, "done")}?error=incomplete`, 303);

  // One press. Record it and come back to the finish step to say so: the heading,
  // the rail label and the tick all change on this response. A stale tab pressing
  // Submit twice lands on the confirmation; `completeWizard` coalesces, so the
  // recorded moment cannot move.
  //
  // The return cookie is not cleared here: the page this redirects to draws the
  // way back and reads it on every render. It expires two hours after the walk
  // began and is cleared on sign-out (see REQUIRED_ACTION_NEXT_COOKIE).
  await completeWizard(locals.member.id, mode);
  return redirect(wizardStepHref(mode, "done"), 303);
};
