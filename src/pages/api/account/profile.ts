import type { APIRoute } from "astro";

import { CLIENT_TYPE_OPTIONS, WORK_TYPE_OPTIONS, updateOwnProfile } from "../../../services/account.js";
import { PRACTICE_MODE_FIELD, PRACTICE_SETTINGS_SUBMITTED_FIELD, practiceSettingsFromMode, registersFromForm } from "../../../lib/member-options.js";
import { LANGUAGES } from "../../../services/directory.js";
import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, CONCESSION_OPTIONS, LISTING_FIELDS_SUBMITTED_FIELD, SPECIALIST_TRAINING_OPTIONS } from "../../../lib/directory-fields.js";
import {
  ACCOUNT_LANDING,
  SUBMIT_FIELD,
  USE_HOME_FIELD,
  USE_HOME_SUBMITTED_FIELD,
  isAccountLanding,
} from "../../../lib/work-location-form.js";
import { saveWorkLocationsFromForm } from "../../../services/work-location-save.js";
import { safeNextPath } from "../../../lib/safe-redirect.js";

// Member self-service edit of their OWN public-directory profile. Form POST (no
// JS needed): write the directory fields the member controls → 303 back with a
// flash. Gated on a signed-in actor; the service only ever touches actor.id's
// own record and refuses staff-managed fields. Astro's checkOrigin guards CSRF.
//
// 🛑 IT SAVES THE PRACTICE ADDRESSES TOO. One page, one form, one save: the
// page's primary button carries every address card, so a town typed into a
// card is never discarded. The page works with JavaScript off, so there is no
// unsaved-changes prompt to catch that; the shape has to be right. The address
// half lives in services/work-location-save.ts, shared with welcome step 3b.
export const prerender = false;

/**
 * Where an address confirmation sends them — the section they pressed in, not
 * the top of a long page. The access questions are a row inside each address
 * card, so every address confirmation belongs to `#practice`.
 */
const hashFor = (): string => "#practice";

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // Bound to a const BEFORE the guard so narrowing `id` to a string survives
  // into the body — aliasing `locals.actor` afterwards throws it away.
  const actor = locals.actor;
  if (!actor?.id) return redirect("/sign-in?next=/account/profile", 303);
  const memberId = actor.id;
  const form = await request.formData();
  const str = (k: string) => String(form.get(k) ?? "");

  // 🛑 WERE THE LISTING FIELDS ON THE PAGE AT ALL? A member who has opted out of
  // Find a therapist is shown the practice-address list WITHOUT them, so that
  // they can remove an address they added while listed. Their "Save this
  // address" posts this form carrying the addresses and nothing else — and every
  // field below that is read with `str()` or a `filter(...)` would then be
  // written as blank or empty. `undefined` is what `updateOwnProfile` ignores.
  const askedListing = form.has(LISTING_FIELDS_SUBMITTED_FIELD);
  /** A tick-box group the form did not carry is a question never put, not "none". */
  const group = (options: readonly string[], prefix: string): string[] | undefined =>
    askedListing ? options.filter((o) => form.get(`${prefix}${o}`) === "on") : undefined;
  /** A text field the form did not carry must not be blanked. */
  const listingText = (k: string): string | undefined => (askedListing ? str(k) : undefined);

  // Checkbox groups → only the known options; missing = unchecked. "You work
  // with" is two axes here (who / what); the third — where they see clients — is
  // one radio group of three answers, read through the vocabulary and
  // marker-guarded like the wizard's mount of the same component. Undefined
  // leaves the column alone: `updateOwnProfile` skips an absent field, and a
  // post without the control is a question that was not put.
  //
  // 🛑 AN UNOFFERED VALUE IS REPORTED, NOT STORED, AND COSTS NOTHING ELSE ON THE
  // PAGE. Only a hand-made POST can reach it: the control is a radio group with
  // an answer always selected. `settings` then stays undefined — this form saves
  // the whole page, and refusing the lot over one group would bin every other
  // field they had just typed — and the refusal rides out with the banner below.
  const askedPractice = form.has(PRACTICE_SETTINGS_SUBMITTED_FIELD);
  const posted = askedPractice ? practiceSettingsFromMode(String(form.get(PRACTICE_MODE_FIELD) ?? "")) : undefined;
  const practiceRefused = askedPractice && posted === null;
  const settings = posted ?? undefined;
  const clientTypes = group(CLIENT_TYPE_OPTIONS, "client:");
  const workTypes = group(WORK_TYPE_OPTIONS, "work:");
  // Additional languages = ticked options + the free-text "other"; the service
  // normalises (de-dupes, drops English, tidies casing).
  const languages = askedListing
    ? [...LANGUAGES.filter((l) => form.get(`lang:${l}`) === "on"), str("otherLanguages")].filter(Boolean).join(", ")
    : undefined;
  // Up to three websites → newline-joined; the service normalises each to https.
  const website = askedListing ? [str("website1"), str("website2"), str("website3")].filter(Boolean).join("\n") : undefined;
  // Institution affiliations — checkbox groups of ids (service validates them).
  const trainedInstitutionIds = askedListing ? form.getAll("trained").map(String).filter(Boolean) : undefined;
  const currentInstitutionIds = askedListing ? form.getAll("current").map(String).filter(Boolean) : undefined;
  // Free-text "Other" institution boxes — the service creates them (unapproved) + links.
  const otherTrainedName = listingText("otherTrained");
  const otherCurrentName = listingText("otherCurrent");
  // §78's two tick-box groups, read the same way as the axes above: only the
  // known options, missing = unchecked. Both are always carried by this form,
  // so an empty result genuinely means "none" rather than "not asked".
  // ACCESS is not here — it is per practice address, and saves with the address
  // it belongs to (below).
  const concessions = group(CONCESSION_OPTIONS, "concession:");
  const areasOfExperience = group(AREAS_OF_EXPERIENCE_OPTIONS, "area:");
  const alsoTrainedIn = group(ALSO_TRAINED_IN_OPTIONS, "trained-in:");
  const specialistTrainings = group(SPECIALIST_TRAINING_OPTIONS, "training:");

  // Public-directory fields only — the home ADDRESS (email/phone/workEmail/
  // street/postcode/town/country) is saved at /api/account/details, so this
  // endpoint never touches or wipes it: two endpoints writing one address would
  // let a town save without a geocode.
  // 🛑 A FIELD THE FORM DOES NOT CARRY MUST NOT BE WRITTEN. `str()` returns ""
  // for an absent field, and "" is a value — so a form that stops sending a
  // field silently BLANKS it. `opt()` returns undefined for an absent field,
  // and updateOwnProfile ignores undefined.
  //
  // Name is not editable on the public profile: it is one name, on the record,
  // changed in Account details.
  const opt = (k: string): string | undefined => (form.has(k) ? str(k) : undefined);

  const result = await updateOwnProfile(actor, {
    bio: opt("bio"),
    // Registered with and Member of, UKCP's number among them; undefined when
    // the form did not carry them (`registersFromForm`), so nothing is blanked.
    registers: registersFromForm(form),
    settings,
    clientTypes,
    workTypes,
    // 🛑 NO `directoryOptIn`: the listing switch lives on /account and posts to
    // /api/account/listing. A profile save leaves the listing alone.
    //
    // An unticked checkbox sends NOTHING, so "absent" and "off" read the same
    // unless the form marks that it carries the switch. The pronouns switch
    // lives here, and only this form may write it.
    pronounsPublic: form.has("pronounsPublicSubmitted") ? form.get("pronounsPublic") === "on" : undefined,
    tradingName: listingText("tradingName"),
    website,
    languages,
    trainedInstitutionIds,
    currentInstitutionIds,
    otherTrainedName,
    otherCurrentName,
    // 🛑 opt(), not str(): a form that does not carry a field must not blank it.
    feePerSession: opt("feePerSession"),
    concessionaryRate: opt("concessionaryRate"),
    feesNote: opt("feesNote"),
    concessions,
    areasOfExperience,
    alsoTrainedIn,
    specialistTrainings,
  });
  // ── The addresses on the same page ──────────────────────────────────────────
  // 🛑 ATTEMPTED WHATEVER THE FIELDS ABOVE DID. A refusal up there is not a
  // reason to discard what was typed down here, nor the reverse.
  //
  // 🛑 THE HOUSE MARKER IDIOM: `useHome` is a checkbox plus `useHomeSubmitted`,
  // like every other marker-guarded field on this form: absent marker means the
  // question was never put. `setUseHomeAddress` compares before it writes, so a
  // post that carries the box unchanged is a no-op and cannot claim a change.
  const saved = await saveWorkLocationsFromForm(
    actor,
    memberId,
    form,
    form.has(USE_HOME_SUBMITTED_FIELD) ? form.has(USE_HOME_FIELD) : undefined,
  );

  let wlError: string | null = null;
  if (saved.refusal) {
    const { source, reason } = saved.refusal;
    // The two "would_unlist" refusals stay apart. The stored state is perfectly
    // valid after either one, so the page cannot work out which change was
    // refused — and "untick your own address" is a baffling thing to read when
    // what you pressed was Remove on a practice address.
    wlError = source === "home" ? "home_would_unlist" : source === "remove" && reason === "would_unlist" ? "remove_would_unlist" : reason;
  }

  const go = str(SUBMIT_FIELD);
  // "Add location" over an empty card. Nothing was written, so nothing refused —
  // and the honest answer is: fill something in.
  if (go === ACCOUNT_LANDING.add && !saved.added && !wlError) wlError = "no_place";

  // A form says where it wants to come back to. The listing switch lives on
  // /account, and sending somebody to a different screen for flicking a toggle
  // is not what a toggle does. Own-origin PATHS only — never a caller-supplied
  // absolute URL, which would make this an open redirect.
  const back = safeNextPath(form.get("returnTo")) ?? "/account/profile";

  // Both halves report. They are separate banners on separate parts of the page,
  // so a member whose email was refused AND whose postcode was a typo hears
  // about both rather than one of them silently. The hash goes to the addresses:
  // the banner at the top of the page is visible from wherever you land.
  // `practiceRefused` rides the same banner as a service refusal: it is one more
  // thing this page could not store, and the member is entitled to know which.
  // It loses to a real refusal because that one names a field they typed.
  if (!result.ok || wlError || practiceRefused) {
    const reason = result.ok ? (practiceRefused ? "practice_mode_required" : "") : result.reason;
    const problems = [reason ? `error=${reason}` : "", wlError ? `wlerror=${wlError}` : ""].filter(Boolean);
    return redirect(`${back}?${problems.join("&")}${wlError ? "#practice" : ""}`, 303);
  }

  // ONE confirmation, and it belongs to the button that was pressed. Every
  // button here saves the whole page; saying so twice — once at the top and once
  // beside the cards — is noise about a single press. `home`, `added` and
  // `removed` are derived from what the save actually DID, so a button can never
  // claim a change that did not happen.
  const flash = saved.removed ? "removed" : saved.added ? "added" : saved.homeChanged ? "home" : isAccountLanding(go) ? go : null;
  if (flash) return redirect(`${back}?wlsaved=${flash}${hashFor()}`, 303);

  // Saved, but the Find-a-therapist toggle couldn't be turned on for want of an
  // address (the directory invariant). Everything else was kept: say so, and send
  // them to the section that fixes it rather than reporting a bare success.
  if (result.optInBlockedReason) return redirect(`${back}?saved=1&optin=blocked`, 303);
  return redirect(`${back}?saved=1`, 303);
};
