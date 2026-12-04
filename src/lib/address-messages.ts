/**
 * WHAT THE SOCIETY SAYS WHEN AN ADDRESS SAVE IS REFUSED — one map, read by the
 * screens that can produce these refusals: the wizard's banner
 * (`onboarding/StepError.astro`), `/account/profile`, and the admin's
 * work-locations routes. One wording, so the office and the member describe a
 * refusal to each other in the same words.
 *
 * The sentences name the fix rather than the fault, never say "above" or
 * "below" (StepError.astro's own rule), and are em-dash clean.
 *
 * 🛑 ONE NOUN: "WORK ADDRESS". It is the word on the control (`PlaceList.tsx`:
 * "Add another work address", "Work address 1"), so it is the word everywhere.
 *
 * 🛑 CLIENT-SAFE, AND THAT IS LOAD-BEARING RATHER THAN INCIDENTAL. `src/admin/`
 * cannot import `src/services/**`, so a map that lived beside the service could
 * never be the admin's copy too. It imports only `lib/work-locations.ts`, for
 * the cap.
 */

import { MAX_WORK_LOCATIONS } from "./work-locations.js";

/**
 * One refusal.
 *
 * `whenSaved` is the reassurance that everything else on the form survived, and
 * it is SEPARATE from the sentence because a surface may only claim it where it
 * is true. The wizard and `/account/profile` write the fields and then attempt
 * the address, so there it is a fact (on the profile, only while no field was
 * refused). In the admin it is an API string in a dialog, where there is no
 * "page" for it to be about.
 */
export type AddressMessage = { text: string; whenSaved?: string };

/** The reassurance, written once so the three photo messages and the three
 *  address ones cannot drift apart in the surface that does use it. */
const SAVED = "Everything else on this page has been saved.";

/**
 * Keyed by the refusal codes the SERVICES return, which is what every surface
 * already has in its hand. Aliases for the shorter codes two of the older
 * surfaces use live in `ADDRESS_MESSAGE_ALIASES` below rather than as duplicate
 * entries here — a second entry is a second thing to keep in step.
 */
export const ADDRESS_MESSAGES: Record<string, AddressMessage> = {
  // ── A work address that cannot be saved ────────────────────────────────────
  // 🛑 "SAVE THE ADDRESS AGAIN", WHICH IS ALSO WHAT KEEPS IT DISTINCT from the
  // member's OWN postcode. `home_invalid_postcode` offers "you can leave it
  // blank; a town places you just as well" — true of the address the Society
  // writes to and wrong here, where the postcode is often the only thing
  // placing a consulting room. Two codes, so that advice can never be inherited.
  address_invalid_postcode: { text: "That postcode doesn’t look right. Check it and save the address again.", whenSaved: SAVED },
  address_no_place: { text: "A work address needs a postcode or a town.", whenSaved: SAVED },
  address_too_many: { text: `That’s ${MAX_WORK_LOCATIONS} addresses, the most a listing carries. Remove one to add another.` },
  // The row went between the page rendering and the button being pressed —
  // another tab, or a second press of Remove. Not a failure to act on, but
  // saying nothing would leave a member wondering which of their edits took.
  address_not_found: { text: "That address had already been removed, so there was nothing to change.", whenSaved: SAVED },

  // ── The directory invariant, from its three ends ───────────────────────────
  // Nobody is listed with nowhere to be found. Unlisting them silently would be
  // worse: they would vanish from Find a therapist because of a box, and nothing
  // would say so. What differs between these three is which fix is real.
  //
  // They HAVE a placeable address; it is simply not published and there are no
  // work addresses either.
  cannot_list: { text: "There’s nowhere to find you yet. Tick “I see clients here” on your home address, or add a work address." },
  // 🛑 NEITHER A POSTCODE NOR A TOWN, so ticking "I see clients here" — which
  // they may already have done — cannot place them. The address itself is
  // edited elsewhere, so the surface that has a link adds one.
  cannot_list_no_address: { text: "Your address has no postcode or town, so it can’t place you on the map. Add one to your address, or add a work address here." },
  // 🛑 THE SAME REFUSAL ON THE STEP THAT ASKS THE YES/NO. `cannot_list_no_address`
  // ends "or add a work address here", which is true on "Where you see clients
  // in person" and false on the listing question, where there is no address form
  // on the page — and an online-only member never reaches the other step at all.
  //
  // It says the answer is kept, because it is: `wants_listing` records what they
  // said and the switch is applied the moment they can be placed. Without that,
  // the reader has just been told their yes did not work, which is not what
  // happened.
  listing_no_address: { text: "Your address has no postcode or town, so nobody could find you. Add one and your listing goes on." },
  // Unticking "I see clients here" when it is the only thing placing them.
  address_would_unlist: { text: "Your home address is the only thing placing you in Find a therapist. Add a work address first, or say you’d rather not be listed." },
  // The same invariant from the other end, with its own sentence: the one above
  // would tell a member who pressed Remove on a work address to untick a box
  // they had not touched.
  address_remove_would_unlist: { text: "That’s the only address placing you in Find a therapist. Tick “I see clients here” on your home address first, or add another work address." },
};

/**
 * The shorter codes `/account/profile` and the admin's work-locations routes
 * hand back, pointed at the canonical entry above. They are the SERVICE's own
 * reason strings (`services/work-locations.ts`), so this is a translation
 * between two real vocabularies.
 */
export const ADDRESS_MESSAGE_ALIASES: Record<string, string> = {
  invalid_postcode: "address_invalid_postcode",
  no_place: "address_no_place",
  too_many: "address_too_many",
  not_found: "address_not_found",
  home_would_unlist: "address_would_unlist",
  remove_would_unlist: "address_remove_would_unlist",
};

/**
 * The sentence for a code, or null when this map does not own it — so a caller
 * keeps its own fallback for the refusals that are genuinely its own.
 *
 * `withSavedNote` is opt-in for the reason given on `AddressMessage`: only a
 * surface that really did save the rest of the form may claim it did.
 */
export function addressMessage(code: string | null | undefined, opts: { withSavedNote?: boolean } = {}): string | null {
  if (!code) return null;
  const entry = ADDRESS_MESSAGES[code] ?? ADDRESS_MESSAGES[ADDRESS_MESSAGE_ALIASES[code] ?? ""];
  if (!entry) return null;
  return opts.withSavedNote && entry.whenSaved ? `${entry.text} ${entry.whenSaved}` : entry.text;
}
