import type { APIRoute } from "astro";

import {
  LISTING_OPT_IN_FIELD,
  LISTING_SUBMITTED_FIELD,
  wizardModeFrom,
  wizardStepHref,
} from "../../../lib/onboarding-steps.js";
import { updateOwnProfile } from "../../../services/account.js";
import { nextWizardHref, setWizardStep, setWizardWantsListing } from "../../../services/member-wizard.js";

/**
 * The yes/no on step 4a, and nothing else.
 *
 * 🛑 A NO WRITES ONLY THE SWITCH, and then leaves. Declining a listing is not a
 * statement that the member's fee is blank or that they practise nowhere, so
 * nothing else is touched — and 4b and 4c, which ask all of that, are skipped
 * entirely rather than shown and ignored.
 *
 * 🛑 AND AN ABSENT ANSWER IS NOT A NO. The step posts a radio plus the house
 * `…Submitted` marker, and both are required before anything is written;
 * otherwise a post with no answer would record a refusal and silently take the
 * whole of group 4 out of the member's journey.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  const here = wizardStepHref(mode, "listing");
  if (!locals.actor?.id) return redirect(`/sign-in?next=${here}`, 303);
  const memberId = locals.actor.id;

  // The marker says the question was rendered; the value is the answer to it.
  // Without BOTH there is nothing to record, so the member goes back to the
  // question with their setting exactly as they left it.
  const answer = String(form.get(LISTING_OPT_IN_FIELD) ?? "");
  if (!form.has(LISTING_SUBMITTED_FIELD) || (answer !== "1" && answer !== "0")) return redirect(here, 303);
  const optIn = answer === "1";

  // 🛑 THE ANSWER IS RECORDED FIRST, and it is what the next steps are gated on.
  // updateOwnProfile REFUSES the opt-in while the member has nowhere to be found
  // — no published home address and no practice address — and that is the normal
  // state here, because step 3b is where they say where they work. Gating on the
  // opt-in would send a willing member straight past the pages that fix it, and
  // they would finish the flow unlisted having said yes.
  await setWizardWantsListing(memberId, mode, optIn);

  const result = await updateOwnProfile(locals.actor, { directoryOptIn: optIn });
  if (!result.ok) return redirect(`${here}?error=${result.reason}`, 303);

  // 🛑 A REFUSED OPT-IN IS `ok: true`. `updateOwnProfile` reports the refusal as
  // `optInBlockedReason` beside a successful save — the rest of the profile
  // still applies — so testing `result.ok` alone would read a decline as a
  // success.
  //
  // 🛑 IT IS ONLY SAID WHERE THE MEMBER CANNOT BE PLACED AT ALL, which by
  // construction is the only refusal reachable from this step. If their own
  // address places them, `updateOwnProfile` publishes it and the opt-in goes
  // through; if a practice address exists, they are listed already. What is left
  // is a record with neither a postcode nor a town — and the fix for that is on
  // "Check we hold the right details", which `cannot_list_no_address` names. Telling them
  // here beats letting them walk on believing they are listed, and the finish
  // step draws the same fact as a gap for anybody who gets past this.
  if (optIn && result.optInBlockedReason) return redirect(`${here}?error=listing_no_address`, 303);

  // The answer they have just given, not the one on file — this route is what
  // writes it, so reading it back would race its own write.
  // Saved, so the resume point may move.
  await setWizardStep(memberId, mode, "listing");
  return redirect(await nextWizardHref(locals.actor, mode, "listing", { listed: optIn }), 303);
};
