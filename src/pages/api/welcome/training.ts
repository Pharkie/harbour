import type { APIRoute } from "astro";

import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { safeNextPath } from "../../../lib/safe-redirect.js";
import { answerStudentCheck, applyStudentTierMove, getStudentCheck } from "../../../services/membership.js";
import { nextWizardHref, setWizardStep } from "../../../services/member-wizard.js";

/**
 * The wizard's "are you still in training?" step, also mounted by
 * `/account/student-status`.
 *
 * 🛑 It answers and then applies: `applyStudentTierMove` moves a member who has
 * finished onto the tier they chose, so the renewal charges the new rate in the
 * member's own journey.
 *
 * 🛑 And it does so before the payment step, which is why this step leads it
 * (`orderedSteps`). The next screen states what the member is about to pay and
 * reads the tier off the membership row, so the row must have moved by then or
 * the confirmation quotes last year's rate and the charge disagrees with it.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  const here = wizardStepHref(mode, "training");

  // 🛑 The screen the answer was given on, when it is not a wizard step.
  // `/account/student-status` mounts `StepTraining`, and without `return_to` this
  // route's redirect would carry its reader into the annual round, onto the
  // payment step. With the field set, the answer still saves and still moves
  // their tier; only where they land changes.
  //
  // `safeNextPath` because it arrives in a form body: site-root-relative or
  // nothing, so a hand-made form cannot use this route as an open redirect.
  const returnTo = safeNextPath(form.get("return_to"));
  // Where the member is, for both the refusals below and the finish. Inside the
  // wizard this is the step they are standing on.
  const back = returnTo ?? here;
  const refuse = (reason: string): string => `${back}${back.includes("?") ? "&" : "?"}error=${reason}`;

  if (!locals.actor?.id) return redirect(`/sign-in?next=${encodeURIComponent(back)}`, 303);

  const answer = String(form.get("still_training") ?? "");
  const nextTierSlug = String(form.get("next_tier") ?? "") || undefined;

  // 🛑 Neither answer is not an answer. The radio carries `required`, so a browser
  // cannot post this, but a bodyless POST would otherwise reach
  // `stillTraining: answer === "yes"`, which is false for the empty string, and
  // move (and charge) somebody's tier on a question they never answered.
  if (answer !== "yes" && answer !== "no") return redirect(refuse("no-answer"), 303);

  try {
    await answerStudentCheck(locals.actor, { stillTraining: answer === "yes", nextTierSlug });
  } catch (e) {
    // The one recoverable mistake: saying "finished" without picking a tier.
    // Same reason string as the account page's own route, so one error surface
    // serves both screens.
    const noTierPicked = e instanceof Error && /which membership/i.test(e.message);
    // 🛑 "PLEASE CHOOSE WHICH MEMBERSHIP" IS A LIE WHEN THERE IS NOTHING TO
    // CHOOSE. `getStudentCheck().options` is the list the step renders, and it
    // can be empty — every follow-on tier archived, or none configured — in
    // which case the member is told to pick from a set of nothing and the step
    // becomes a wall. The refusal is the same refusal; what differs is whether
    // the reader can act on it, so it gets its own code and its own sentence.
    const reason = noTierPicked ? ((await getStudentCheck(locals.actor)).options.length > 0 ? "pick-tier" : "no-tier") : "error";
    return redirect(refuse(reason), 303);
  }

  // Only a "finished" moves anything; the function itself is the guard, so this
  // is called unconditionally rather than re-deciding here what it already
  // knows. It is a no-op for a member who is still training, and for one who has
  // already moved.
  await applyStudentTierMove(locals.actor);

  // 🛑 The shape is re-read after the move, not before it. Moving onto a tier
  // that carries a Find a therapist listing adds a whole group to this member's
  // rail, and moving off a free year adds the payment step, so a redirect
  // computed from the earlier shape would skip the step their answer has just
  // created. Saved, so the resume point may move.
  await setWizardStep(locals.actor.id, mode, "training");
  // 🛑 THE RESUME POINT IS RECORDED EITHER WAY, and only the destination forks.
  // The answer is the same answer and the tier move is the same move wherever it
  // was given, so a member who answers on their account page and opens
  // the round tomorrow should resume past this question rather than be
  // asked it twice.
  return redirect(returnTo ?? (await nextWizardHref(locals.actor, mode, "training")), 303);
};
