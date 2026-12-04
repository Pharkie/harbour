import type { APIRoute } from "astro";

import { EQUALITY_DESCRIBE_KEYS, EQUALITY_QUESTION_KEYS } from "../../../lib/equality-monitoring.js";
import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { recordEqualityPrompt, shouldAskEquality, submitEqualityResponse, type EqualityAnswers } from "../../../services/equality-monitoring.js";

/**
 * The equality monitoring survey's one endpoint, for both buttons.
 *
 * The survey sits on the completion page, not in the wizard's steps: its
 * answers carry no member id, so there is nothing to come back and edit, and
 * `equality` is not a URL.
 *
 * 🛑 DECLINING IS RECORDED, AND IT IS RECORDED IN THE PROMPT TABLE ONLY. "This
 * member was asked and passed" is what stops them being asked again this cycle
 * and what makes the response rate mean something. It carries no answers,
 * because there are none.
 *
 * The member id never reaches the answers. `submitEqualityResponse` writes the
 * two rows in two statements and the answer row has no column that could hold it.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect, locals }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  const done = wizardStepHref(mode, "done");
  if (!locals.member) return redirect(`/sign-in?next=${done}`, 303);

  // 🛑 ONCE A CYCLE, CHECKED HERE AND NOT ONLY ON THE PAGE. `submitEqualityResponse`
  // is a plain INSERT (the answers carry no member id, so there is no key to
  // conflict on), so without this a stale tab, a double press or a hand-made POST
  // would add rows and inflate the response rate in the one table the Society
  // publishes from. The same predicate the page draws itself from, so the two
  // cannot disagree; the answer to all three is the page they were going to.
  if (!(await shouldAskEquality(locals.member.id))) return redirect(done, 303);

  if (String(form.get("action") ?? "") === "skip") {
    await recordEqualityPrompt(locals.member.id, "skipped");
    return redirect(done, 303);
  }

  const answers: EqualityAnswers = {};
  for (const key of EQUALITY_QUESTION_KEYS) {
    const value = form.get(key);
    if (typeof value === "string" && value) answers[key] = value;
  }
  for (const key of EQUALITY_DESCRIBE_KEYS) {
    const value = form.get(key);
    if (typeof value === "string" && value.trim()) answers[key] = value.trim();
  }

  // 🛑 AN EMPTY SEND IS A SKIP. Every question is optional, so "Send my answers"
  // with nothing ticked would store a row of NULLs that `equalityAggregate`
  // counts as a response. Recorded as `skipped`, because the member did decide.
  // The describe boxes are not consulted: `submitEqualityResponse` nulls any
  // whose own question is unanswered.
  if (!EQUALITY_QUESTION_KEYS.some((key) => answers[key])) {
    await recordEqualityPrompt(locals.member.id, "skipped");
    return redirect(done, 303);
  }

  // Every question passed over is still a submission — a member who answers one
  // of seven has answered, and the report counts the six as "not answered"
  // rather than pretending they never came.
  await submitEqualityResponse(locals.member.id, answers);
  return redirect(done, 303);
};
