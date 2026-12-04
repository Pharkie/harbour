import type { APIRoute } from "astro";

import { getOwnProfile, updateOwnProfile } from "../../../services/account.js";
import { missingRequiredDetails, type RequiredDetailField } from "../../../lib/required-details.js";

// Member self-service edit of the PRIVATE account details (sign-in email + contact
// details) — kept separate from the public-profile endpoint so saving here never
// touches the directory fields. Form POST → 303 back with a flash.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/details", 303);
  const form = await request.formData();
  const str = (k: string) => String(form.get(k) ?? "");
  // 🛑 opt(), not str(). Two forms post to this one handler, "Your name" and
  // "Contact & sign-in", and a field the submitted form does not carry must not
  // be written. Otherwise the name form's absent email fails the format check and
  // aborts the update, and the contact form blanks legalName, pronouns and access
  // needs; a lost legal name is the wrong name on the next CPD certificate (§76).
  // api/account/profile.ts uses the same pattern.
  const opt = (k: string): string | undefined => (form.has(k) ? str(k) : undefined);
  // A checkbox posts nothing when unticked, so its ABSENCE is only meaningful
  // when the form that owns it was the one submitted. `hasLegalName` is the
  // name form's own disclosure; untick it and the empty string clears the column,
  // which is what "my legal name is the same after all" has to mean.
  const nameFormSubmitted = form.has("name");

  // 🛑 The same required set the wizard enforces, from the same function, or this
  // page can empty the address and leave a listed member in Find a therapist with
  // nothing to place them, while saying "Your details have been saved."
  //
  // It closes the invariant from this end: `removeWorkLocation` and
  // `setUseHomeAddress` refuse to leave a listed member unfindable, and this route
  // could reach the same state by emptying the address. Everything
  // `missingRequiredDetails` accepts is placeable by construction (see that
  // module's header), so enforcing it here makes the invariant true of every
  // writer.
  //
  // 🛑 Refused only for the fields the submitted form carries, because two forms
  // post here. "Your name" carries no address, so judging it on the whole rule
  // would refuse a name change over a country box that is not on the form. The
  // proposed record is still the stored one with this form's values written over
  // it, so a member correcting one box is judged on what the save would produce;
  // only the naming of a blank field is scoped to what was asked.
  const current = await getOwnProfile(locals.actor);
  const proposed = {
    name: opt("name") ?? current?.name,
    email: opt("email") ?? current?.email,
    address: opt("address") ?? current?.address,
    town: opt("town") ?? current?.town,
    postcode: opt("postcode") ?? current?.postcode,
    country: opt("country") ?? current?.country,
  };
  const asked = (f: RequiredDetailField): boolean => form.has(f);
  const missing = missingRequiredDetails(proposed).filter(asked);
  if (missing.length > 0) return redirect(`/account/details?error=details_required&missing=${missing.join(",")}`, 303);

  const result = await updateOwnProfile(locals.actor, {
    name: opt("name"),
    legalName: nameFormSubmitted ? (form.has("hasLegalName") ? str("legalName") : "") : undefined,
    pronouns: opt("pronouns"),
    // The show-in-listing toggle lives on the profile page; this form never writes it.
    pronounsPublic: undefined,
    accessNeeds: opt("accessNeeds"),
    email: opt("email"),
    phone: opt("phone"),
    workEmail: opt("workEmail"),
    address: opt("address"),
    addressLine2: opt("addressLine2"),
    // THE WHOLE HOME ADDRESS. The postcode is private but publishes as a district
    // when they publish their own address; the town and country are public, and
    // they are what places a member with no UK postcode at all
    // (lib/work-locations.ts isPlaceable).
    postcode: opt("postcode"),
    town: opt("town"),
    country: opt("country"),
  });
  if (!result.ok) return redirect(`/account/details?error=${result.reason}`, 303);
  return redirect("/account/details?saved=1", 303);
};
