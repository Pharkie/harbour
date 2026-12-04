import type { APIRoute } from "astro";

import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, CONCESSION_OPTIONS, SPECIALIST_TRAINING_OPTIONS } from "../../../lib/directory-fields.js";
import { joinLanguages } from "../../../lib/languages.js";
import {
  registersFromForm,
  CLIENT_TYPE_OPTIONS,
  LANGUAGES,
  PRACTICE_MODE_FIELD,
  PRACTICE_SETTINGS_SUBMITTED_FIELD,
  practiceSettingsFromMode,
  WORK_TYPE_OPTIONS,
} from "../../../lib/member-options.js";
import { wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { WIZARD_RATE_WINDOW, WIZARD_SAVE_LIMIT, wizardRateKey } from "../../../lib/wizard-rate-limits.js";
import { nextWizardHref, setWizardStep } from "../../../services/member-wizard.js";
import { updateOwnProfile } from "../../../services/account.js";
import { uploadMemberPhoto } from "../../../services/members.js";
import { consume } from "../../../services/rate-limit.js";

/**
 * Step 3a: what the listing says.
 *
 * 🛑 EVERY TICK-BOX GROUP IS FILTERED THROUGH ITS CANONICAL LIST, so a
 * hand-made POST cannot put a value into a directory facet that the facet does
 * not offer. The lists are imported; none is written out here.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect, url }) => {
  // 🛑 THE MODE COMES OFF THE URL HERE, NOT OUT OF THE FORM, and this route is
  // the only one in the wizard that does it that way. This step carries a PHOTO,
  // so it is a multipart route, and
  // tests/unit/multipart-authz-chokepoint.test.ts requires the signed-in gate
  // above the body read — an anonymous POST must be refused before it costs a
  // full upload's worth of memory. Reading a hidden `mode` field would put
  // `request.formData()` first. The step's form therefore posts to
  // `…/listing-about?mode=renew`.
  const mode = wizardModeFrom(url.searchParams.get("mode"));
  if (!locals.actor?.id) return redirect(`/sign-in?next=${wizardStepHref(mode, "listing-about")}`, 303);
  // 🛑 COUNTED BEFORE THE BODY IS READ, WHICH IS THE POINT. This step carries a
  // photograph of up to 5 MB and downscales it per POST, so a limit applied after
  // `request.formData()` would already have paid for the upload it was meant to
  // refuse — the same reasoning that puts the signed-in gate above the body read
  // (tests/unit/multipart-authz-chokepoint.test.ts). consume() returns TRUE for
  // allowed.
  if (!(await consume(wizardRateKey("listing-about", locals.actor.id), WIZARD_SAVE_LIMIT, WIZARD_RATE_WINDOW))) {
    return redirect(`${wizardStepHref(mode, "listing-about")}?error=too_many_saves`, 303);
  }
  const form = await request.formData();
  const str = (k: string): string => String(form.get(k) ?? "");
  const opt = (k: string): string | undefined => (form.has(k) ? str(k) : undefined);
  const ticked = (prefix: string, options: readonly string[]): string[] =>
    options.filter((o) => form.get(`${prefix}${o}`) === "on");
  const back = wizardStepHref(mode, "listing-about");


  // 🛑 UNREACHABLE FROM THE INTERFACE, AND STILL GUARDED. The control is one
  // radio group with exactly one answer always selected, so a drawn form posts a
  // usable value with or without scripting. What survives is a hand-made POST
  // carrying a value we do not offer.
  //
  // 🛑 AND THE REFUSAL COSTS THEM NOTHING ELSE. It is reported AFTER the save,
  // with `settings` left alone, rather than returned before it — a bare early
  // return here would throw away the bio, the accreditation, the languages and
  // every other field they had just typed.
  const askedPractice = form.has(PRACTICE_SETTINGS_SUBMITTED_FIELD);
  const practiceSettings = askedPractice ? practiceSettingsFromMode(String(form.get(PRACTICE_MODE_FIELD) ?? "")) : undefined;

  const result = await updateOwnProfile(locals.actor, {
    bio: opt("bio"),
    // Only the lists' own bodies are kept (`registersFromForm`): each is a
    // filter, and an unknown value there is one nobody can click.
    registers: registersFromForm(form),
    // Marker-guarded, the house convention: the section only renders for a
    // member who has given pronouns, so an absent marker means "not asked".
    pronounsPublic: form.has("pronounsPublicSubmitted") ? form.has("pronounsPublic") : undefined,
    // 🛑 ONE RADIO ANSWER IN, AN ARRAY OF `SETTING_OPTIONS` OUT, which is what the
    // directory facet and the public listing read. The mapping from the answer to
    // the array lives in the vocabulary (`practiceSettingsFromMode`) rather than
    // here, so a hand-made POST cannot store a value the filters would never
    // match. Marker-guarded like everything else on the page: a post without the
    // control leaves the column alone rather than reading its silence as an
    // answer.
    settings: practiceSettings ?? undefined,
    clientTypes: ticked("client:", CLIENT_TYPE_OPTIONS),
    workTypes: ticked("work:", WORK_TYPE_OPTIONS),
    feePerSession: opt("feePerSession"),
    concessionaryRate: opt("concessionaryRate"),
    concessions: ticked("concession:", CONCESSION_OPTIONS),
    areasOfExperience: ticked("area:", AREAS_OF_EXPERIENCE_OPTIONS),
    alsoTrainedIn: ticked("trained-in:", ALSO_TRAINED_IN_OPTIONS),
    specialistTrainings: ticked("training:", SPECIALIST_TRAINING_OPTIONS),
    // The canonical ticks plus the "Other" tail, merged exactly as the account
    // page and the admin island merge them.
    languages: joinLanguages(ticked("lang:", LANGUAGES), str("otherLanguages")),
  });
  if (!result.ok) return redirect(`${back}?error=${result.reason}`, 303);
  if (askedPractice && practiceSettings === null) return redirect(`${back}?error=practice_mode_required`, 303);

  // Last, so a rejected photograph never costs them the fields above it.
  const photo = form.get("photo");
  if (photo instanceof File && photo.size > 0) {
    const upload = await uploadMemberPhoto(locals.actor, locals.actor.id, new Uint8Array(await photo.arrayBuffer()), photo.type);
    if (!upload.ok) return redirect(`${back}?error=photo_${upload.reason}`, 303);
  }

  // Saved, so the resume point may move.
  await setWizardStep(locals.actor.id, mode, "listing-about");
  return redirect(await nextWizardHref(locals.actor, mode, "listing-about", { listed: true }), 303);
};
