import type { APIRoute } from "astro";

import { EMAIL_CATEGORY_KEYS, touchedFromForm } from "../../../lib/email-prefs.js";
import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { getOwnMarketing, setOnboardingMarketing } from "../../../services/email-prefs.js";
import { nextWizardHref, setWizardStep } from "../../../services/member-wizard.js";

/**
 * The welcome flow's email-preferences step.
 *
 * 🛑 IT WRITES BOTH ANSWERS, and that is the point of the marker field. An
 * unticked checkbox posts nothing, so without `prefsSubmitted` this handler
 * cannot tell "no thank you" from "the form never asked". Saying no here is
 * recorded as a decision, with a date and a source.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  if (!locals.actor?.id) return redirect(`/sign-in?next=${wizardStepHref(mode, "email")}`, 303);

  if (form.has("prefsSubmitted")) {
    // The form always carries every category, so an absent one is a real
    // "no thank you" rather than a question that was never put.
    const categories = Object.fromEntries(EMAIL_CATEGORY_KEYS.map((k) => [k, form.get(`cat:${k}`) === "1"]));

    // 🛑 THE MASTER SWITCH IS DERIVED, NOT ASKED. Wanting at least one category
    // is what "send me marketing email" means, and wanting none is what "don't"
    // means, so asking it separately would ask a question the member has just
    // answered. Both answers are still WRITTEN, and stamped: ticking nothing
    // records a refusal rather than leaving the member unevidenced.
    const wantsAny = Object.values(categories).some(Boolean);

    // 🛑 AN ALREADY-REFUSING MEMBER'S CATEGORIES ARE NOT OVERWRITTEN BY A FORM
    // THAT SHOWED THEM NOTHING. The step draws each box as `optIn && stored`, so
    // a member whose master switch is off sees four empty boxes whatever their
    // per-category rows say, and that pairing is REAL: "Unsubscribe from
    // everything" in an email footer flips the master alone and leaves the
    // categories as the member set them (src/pages/unsubscribe.astro). Writing
    // the form's four falses would overwrite answers this screen did not show.
    //
    // 🛑 AND THE ANSWER IS NOT TO PRE-TICK THEM INSTEAD: one press would
    // resubscribe somebody who has just unsubscribed from everything. Their
    // refusal is already recorded, with its own date and source.
    //
    // Read from the record rather than from a hidden field: what the form drew
    // is a fact about this member, and a client that can assert it is a client
    // that can lie about it. Ticking anything is still an affirmative act and
    // still writes both halves.
    const current = await getOwnMarketing(locals.actor);
    if (wantsAny || current?.optIn !== false) await setOnboardingMarketing(locals.actor, wantsAny, categories, touchedFromForm((n) => form.get(n)));
  }

  // 🛑 ASK WHETHER GROUP 4 EXISTS FOR THIS MEMBER, for the reason details.ts
  // asks about the payment step: the step after this one is the Find a
  // therapist question, and a member whose tier carries no listing never sees
  // it. The page would bounce them on to equality anyway, but sending somebody
  // through a screen only to redirect them off it is a flash of a question
  // they were not asked.
  // Saved, so the resume point may move.
  await setWizardStep(locals.actor.id, mode, "email");
  return redirect(await nextWizardHref(locals.actor, mode, "email"), 303);
};
