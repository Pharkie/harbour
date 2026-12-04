import type { APIRoute } from "astro";

import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { SUBMIT_CONTINUE, SUBMIT_FIELD } from "../../../lib/work-location-form.js";
import { WIZARD_RATE_WINDOW, WIZARD_SAVE_LIMIT, wizardRateKey } from "../../../lib/wizard-rate-limits.js";
import { applyPendingListingOptIn, nextWizardHref, setWizardStep } from "../../../services/member-wizard.js";
import { consume } from "../../../services/rate-limit.js";
import { saveWorkLocationsFromForm } from "../../../services/work-location-save.js";
import { directoryPlacement } from "../../../services/work-locations.js";

/**
 * Step 3b: whether their own address places them, and every practice address on
 * the page.
 *
 * 🛑 THIS ROUTE SAVES THE WHOLE STEP, WHICHEVER BUTTON WAS PRESSED. One form and
 * one route: Save, Add, Remove and Save and continue all arrive here carrying
 * everything on the page; `go` and `removeLocation` only decide what else
 * happens and where the member lands. A corrected town is never discarded by
 * pressing "Save and continue", and the flow works with JavaScript off, so there
 * is no unsaved-changes prompt to lean on.
 *
 * 🛑 AND NOTHING RETURNS EARLY ON A REFUSAL. Every write is attempted, the first
 * refusal is remembered, and the member gets it as a banner — which is what makes
 * "Everything else on this page has been saved" in StepError true rather than a
 * hopeful guess. The addresses themselves are saved by
 * services/work-location-save.ts, shared with /api/account/profile.
 */
export const prerender = false;



export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // The mode has to be read before the sign-in guard, because the guard's
  // `next=` has to come back to the step in the mode they were walking.
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  const BACK = wizardStepHref(mode, "listing-where");
  // Bound to a const BEFORE the guard, so narrowing `id` to a string survives
  // into the body — aliasing `locals.actor` afterwards throws it away.
  const actor = locals.actor;
  if (!actor?.id) return redirect(`/sign-in?next=${BACK}`, 303);
  const memberId = actor.id;

  // 🛑 THE SHARPEST OF THE FOUR. `saveWorkLocationsFromForm` re-geocodes every
  // changed card, so ONE post is up to `MAX_WORK_LOCATIONS` lookups against the
  // single box-wide Nominatim slot. Refused before anything is read off the
  // form, so nothing is half-saved. consume() returns TRUE for allowed.
  if (!(await consume(wizardRateKey("listing-where", memberId), WIZARD_SAVE_LIMIT, WIZARD_RATE_WINDOW))) {
    return redirect(`${BACK}?error=too_many_saves`, 303);
  }

  /** The first refusal, kept so the rest of the page still saves. */
  let error: string | null = null;
  const refuse = (code: string): void => {
    error ??= code;
  };

  // No handler for the "how you work" answer: step 3a (listing-about) asks it,
  // and `settingsSubmitted` is its marker, so reading it here would let a form
  // that does not ask the question overwrite the answer.

  // Their own address and every practice address, in the one order that lets an
  // honest change through — see the helper.
  const saved = await saveWorkLocationsFromForm(
    actor,
    memberId,
    form,
    form.has("useHomeSubmitted") ? form.has("useHome") : undefined,
  );
  if (saved.refusal) {
    // "Untick your own address…" is a baffling thing to read when what you
    // pressed was Remove on a practice address, so the two carry their own codes.
    const { source, reason } = saved.refusal;
    refuse(source === "home" ? "address_would_unlist" : source === "remove" && reason === "would_unlist" ? "address_remove_would_unlist" : `address_${reason}`);
  }

  // Everything that could be saved has been. Only now does the button matter.
  if (error) return redirect(`${BACK}?error=${error}`, 303);
  if (String(form.get(SUBMIT_FIELD) ?? "") !== SUBMIT_CONTINUE) return redirect(BACK, 303);

  // 🛑 THE OPT-IN IS APPLIED HERE, because this is the first moment a member
  // with no address of their own can actually be placed. `updateOwnProfile`
  // refuses to list somebody with nowhere to be found, so a yes on the listing
  // step from such a member cannot take effect until they say where they work
  // — and if it still cannot be done, say so rather than sending them on
  // believing they are listed.
  //
  // Only on the way out: pressing Save halfway through adding addresses is not
  // a claim to be finished, and telling somebody mid-edit that they cannot be
  // listed yet is an error about a state they are still building.
  //
  // The rule itself is `applyPendingListingOptIn` in services/member-wizard.ts,
  // called from here AND from `wizardCompleteness`, which every shape reaches (an
  // online-only member never sees this step). The finish check makes it
  // universal; this call lists a member at the moment they add the address
  // rather than at the end of a journey they might not finish.
  const listing = await applyPendingListingOptIn(actor, mode);
  if (listing.blocked) {
    // 🛑 TWO REFUSALS, BECAUSE ONLY ONE OF THEM CAN BE ACTED ON HERE. "There
    // is nowhere to find you" has two causes and they need different advice: a
    // member whose own address has neither a postcode nor a town cannot fix it
    // on this step at all — the address lives on "Check we hold the right details" — and
    // telling them to tick a box they have already ticked leaves them stuck. A
    // member whose address IS placeable has both fixes right here.
    const placement = await directoryPlacement(memberId);
    return redirect(`${BACK}?error=${placement.hasHomeLocation ? "cannot_list" : "cannot_list_no_address"}`, 303);
  }

  // Saved, so the resume point may move. On the way OUT only — pressing Save or
  // Add halfway through adding addresses returns to this step, which is where
  // the member already is.
  await setWizardStep(memberId, mode, "listing-where");
  return redirect(await nextWizardHref(locals.actor, mode, "listing-where", { listed: true }), 303);
};
