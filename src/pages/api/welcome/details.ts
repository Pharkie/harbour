import type { APIRoute } from "astro";

import { getOwnProfile, updateOwnProfile } from "../../../services/account.js";
import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { DETAILS_DRAFT_COOKIE, DETAILS_DRAFT_MAX_AGE, draftFromForm, encodeDetailsDraft } from "../../../lib/details-draft.js";
import { missingRequiredDetails } from "../../../lib/required-details.js";
import { WIZARD_RATE_WINDOW, WIZARD_SAVE_LIMIT, wizardRateKey } from "../../../lib/wizard-rate-limits.js";
import { nextWizardHref, setWizardStep } from "../../../services/member-wizard.js";
import { consume } from "../../../services/rate-limit.js";

/**
 * The welcome wizard's "your details" step.
 *
 * It is its own endpoint rather than a reuse of `/api/account/details` because
 * it belongs to a flow with its own next step and its own error surface.
 *
 * Email consent is not here: it has a step of its own (api/welcome/email-prefs.ts),
 * because the Society holds four category consents plus a master switch, and one
 * yes/no would record a decision the member never made about the other three.
 *
 * 🛑 opt(), not str(): a field this form does not carry must not be written. The
 * pattern is documented in api/account/profile.ts.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect, cookies, url }) => {
  const form = await request.formData();
  const mode = wizardModeFrom(form.get("mode"));
  const back = wizardStepHref(mode, "details");
  const actor = locals.actor;
  if (!actor?.id) return redirect(`/sign-in?next=${back}`, 303);
  // Every save here geocodes the member's own address. See
  // lib/wizard-rate-limits.ts for why the number is what it is.
  // consume() returns TRUE for allowed.
  if (!(await consume(wizardRateKey("details", actor.id), WIZARD_SAVE_LIMIT, WIZARD_RATE_WINDOW))) {
    return redirect(`${back}?error=too_many_saves`, 303);
  }
  // A refusal after this point lands back on the step with what they typed (the
  // page draws it and deletes the cookie; see lib/details-draft.ts).
  const backWithDraft = (query: string): Response => {
    cookies.set(DETAILS_DRAFT_COOKIE, encodeDetailsDraft(draftFromForm(form)), {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: DETAILS_DRAFT_MAX_AGE,
      secure: url.protocol === "https:",
    });
    return redirect(`${back}${query}`, 303);
  };
  const str = (k: string): string => String(form.get(k) ?? "");
  const opt = (k: string): string | undefined => (form.has(k) ? str(k) : undefined);

  // 🛑 THE EMAIL IS ONLY VALIDATED IF THEY CHANGED IT. The field arrives
  // PRE-FILLED with what the Society already holds, so an untouched form posts
  // that value back — and `email_taken` or `email_invalid` then accuses the
  // member of an address the wizard itself typed into the box. It is a real
  // state: a duplicate row created by the WordPress import claims the address,
  // and the member is told their own email belongs to somebody else on a step
  // they were only passing through. Unchanged means not written, so the
  // validation it would have to pass is never asked for.
  const current = await getOwnProfile(locals.actor);
  const typedEmail = opt("email");
  const emailChanged = typedEmail !== undefined && typedEmail.trim().toLowerCase() !== (current?.email ?? "").trim().toLowerCase();

  // 🛑 The same set the form marks, from the same function. The step renders
  // native `required` on these fields, but a `required` attribute is a courtesy
  // to the person typing, not a rule about the data: it is absent from a
  // hand-made POST, from a stale tab, and from the conditional postcode case
  // whenever scripting is off and the member has just switched country. So the
  // rule is enforced here as well, out of `lib/required-details.ts`, and the two
  // cannot drift because neither states it.
  //
  // 🛑 Refused before `updateOwnProfile`, not after. Writing the good fields and
  // then refusing would leave the record half-changed by a request the page said
  // had failed, and a town with no street line reads as a complete address to
  // everything downstream.
  //
  // It reads what the form carries over what is stored, field by field, so a
  // member correcting one box is judged on the record the save would produce.
  const proposed = {
    name: opt("name") ?? current?.name,
    email: typedEmail ?? current?.email,
    address: opt("address") ?? current?.address,
    town: opt("town") ?? current?.town,
    postcode: opt("postcode") ?? current?.postcode,
    country: opt("country") ?? current?.country,
  };
  const missing = missingRequiredDetails(proposed);
  if (missing.length > 0) return backWithDraft(`?error=details_required&missing=${missing.join(",")}`);

  const result = await updateOwnProfile(locals.actor, {
    name: opt("name"),
    // Untick the disclosure and the empty string clears the column, which is
    // what "my legal name is the same after all" has to mean.
    legalName: form.has("hasLegalName") ? str("legalName") : "",
    pronouns: opt("pronouns"),
    // Publishing pronouns is a listing question, so it is asked on the listing
    // steps and never written from here.
    pronounsPublic: undefined,
    accessNeeds: opt("accessNeeds"),
    email: emailChanged ? typedEmail : undefined,
    phone: opt("phone"),
    // 🛑 Both address lines must be passed, or what the member types goes
    // nowhere. For a large minority of the register the flat or building line is
    // the difference between a deliverable address and not.
    address: opt("address"),
    addressLine2: opt("addressLine2"),
    postcode: opt("postcode"),
    town: opt("town"),
    country: opt("country"),
  });
  // 🛑 THE POSTCODE REFUSAL IS RENAMED FOR THIS FIELD, and the rename is the
  // guarantee. `invalid_postcode`'s message offers "leave it blank — a town
  // places you just as well", which is true of the member's OWN address
  // (`isPlaceable` takes either) and false wherever a postcode is load-bearing.
  // Sending the field's own code means that advice can never be inherited by a
  // field it would be wrong about.
  if (!result.ok) return backWithDraft(`?error=${result.reason === "invalid_postcode" ? "home_invalid_postcode" : result.reason}`);

  // 🛑 ASK WHAT THIS MEMBER'S WIZARD ACTUALLY LOOKS LIKE. What follows the
  // details step is the still-training question for a student, the payment step
  // for a member who has one, and the email step for everybody else — and the
  // helpers' defaults leave out every conditional step, which would walk a
  // migrated member straight past the one screen that can ask them for a card.
  // One derivation, shared with the page and the rail, so the redirect cannot
  // land somewhere the rail did not promise.
  //
  // The resume point is a claim about what was saved: recorded here, after the
  // write, never by the page that drew the form.
  await setWizardStep(actor.id, mode, "details");
  return redirect(await nextWizardHref(locals.actor, mode, "details"), 303);
};
