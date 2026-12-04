import { ACCESS_OPTIONS } from "../lib/directory-fields.js";
import {
  ACCESS_SUBMITTED_FIELD,
  HOME_ACCESS_PREFIX,
  HOME_ACCESS_SUBMITTED_FIELD,
  LOCATIONS_SUBMITTED_FIELD,
  LOCATION_ID_FIELD,
  NEW_LOCATION,
  REMOVE_FIELD,
  hasNewLocation,
  locationAccessName,
  locationField,
  readLocationText,
  type LocationText,
} from "../lib/work-location-form.js";
import type { Actor } from "./authz.js";
import {
  addWorkLocation,
  listWorkLocations,
  removeWorkLocation,
  setHomeAccessFeatures,
  setUseHomeAddress,
  updateWorkLocation,
  type WorkLocation,
} from "./work-locations.js";

/**
 * Save every address on a page, from a form that carries all of them. Shared by
 * welcome step 3b and /account/profile, so the subtle parts (the ordering below,
 * and the two absent-is-not-empty guards) have one copy.
 *
 * Neither page can catch silent loss with an unsaved-changes prompt: both flows
 * work with JavaScript off, so the shape has to be right without a
 * `beforeunload`.
 *
 * 🛑 NOTHING RETURNS EARLY ON A REFUSAL. Every write is attempted and the FIRST
 * refusal is returned, so a bad postcode in the third card does not take cards
 * one and two with it, and the caller can report it while everything else on
 * the page has genuinely been saved.
 *
 * The caller owns the wording. `source` is here because "this is the only
 * address placing you in Find a therapist" needs a different fix depending on
 * which change was refused, and the stored state is perfectly valid after any of
 * them — so the page cannot work out which one it was.
 */

export type WorkLocationRefusal =
  /** Publishing or unpublishing the member's OWN address. */
  | { source: "home"; reason: "would_unlist" }
  /** Removing a practice address. */
  | { source: "remove"; reason: "not_found" | "would_unlist" }
  /** Writing or adding a practice address. */
  | { source: "address"; reason: "not_found" | "invalid_postcode" | "no_place" | "too_many" };

export type WorkLocationSaveOutcome = {
  /** The first thing refused, or null. Everything else was still written. */
  refusal: WorkLocationRefusal | null;
  /** The home toggle was on the post AND it actually moved. False for a post
   *  that carried the control unchanged, which is most posts. */
  homeChanged: boolean;
  /** The empty card at the foot became a row. */
  added: boolean;
  /** The named row went. */
  removed: boolean;
};

/** This card's access ticks, or `undefined` when the question was not on the
 *  page at all — see ACCESS_SUBMITTED_FIELD. Where it WAS asked, an empty result
 *  is a real "none of these" and must reach the service as `[]`: a member
 *  correcting a wrong tick is the case the question exists for. */
const accessFor = (form: FormData, scope: string): string[] | undefined =>
  form.has(ACCESS_SUBMITTED_FIELD) ? ACCESS_OPTIONS.filter((o) => form.get(locationAccessName(scope, o)) === "on") : undefined;

const sameSet = (a: string[], b: string[]): boolean => {
  // Element-wise, not a joined string. Every ACCESS_OPTIONS value contains
  // spaces, so any legible separator is one a value could itself hold, and the
  // one that cannot collide (a NUL) makes the file binary to git.
  if (a.length !== b.length) return false;
  const [x, y] = [[...a].sort(), [...b].sort()];
  return x.every((v, i) => v === y[i]);
};

/**
 * Nothing typed into this card, so nothing to write.
 *
 * 🛑 IT IS NOT AN OPTIMISATION. Every card on the page posts on every press,
 * and re-saving an untouched one puts it back through the address rules — so a
 * row stored before a rule tightened would refuse, and block the page's primary
 * button for ever over an address the member never opened.
 */
function unchanged(stored: WorkLocation, text: LocationText, access: string[] | undefined): boolean {
  return (
    text.label.trim() === (stored.label ?? "") &&
    text.addressLine.trim() === (stored.addressLine ?? "") &&
    text.town.trim() === (stored.town ?? "") &&
    text.postcode.trim() === (stored.postcode ?? "") &&
    // Undefined is "not asked", which cannot be a change.
    (access === undefined || sameSet(access, stored.accessFeatures))
  );
}

export async function saveWorkLocationsFromForm(
  actor: Actor,
  memberId: string,
  form: FormData,
  /** Their own address published or not. `undefined` means the post did not
   *  carry the control, so it is left exactly as it is. */
  wantsHome: boolean | undefined,
): Promise<WorkLocationSaveOutcome> {
  const out: WorkLocationSaveOutcome = { refusal: null, homeChanged: false, added: false, removed: false };
  const refuse = (r: WorkLocationRefusal): void => {
    out.refusal ??= r;
  };

  // The member's own address, in two halves either side of the practice
  // addresses, because the order decides whether an honest change is refused.
  //
  // TICKING IT ON goes first: it can only add somewhere to be found, and a
  // member who publishes their home address and removes their only practice
  // address in the same press must not be refused over a moment that never
  // exists. setUseHomeAddress never refuses publishing; the branch reads the
  // shared refusal type anyway.
  if (wantsHome === true) {
    const home = await setUseHomeAddress(actor, memberId, true);
    if (home.ok) out.homeChanged = home.changed;
    else refuse({ source: "home", reason: "would_unlist" });
  }

  // ── The practice addresses ──────────────────────────────────────────────────
  // 🛑 GUARDED. Absent, the cards were never rendered, and an absent card is not
  // an emptied one — the same distinction the marker fields draw everywhere else.
  const removeId = String(form.get(REMOVE_FIELD) ?? "");
  if (form.has(LOCATIONS_SUBMITTED_FIELD)) {
    // Read once, for two jobs: it says which rows are really the member's — an
    // id from a form never names a row worth writing to — and it is what the
    // typed values are compared against.
    const stored = new Map((await listWorkLocations(memberId)).map((w) => [w.id, w]));

    for (const raw of form.getAll(LOCATION_ID_FIELD)) {
      const id = String(raw);
      const row = stored.get(id);
      // Not theirs, gone since the page rendered, or on its way out anyway.
      if (!row || id === removeId) continue;
      // 🛑 THE CARD'S FIELDS HAVE TO HAVE ARRIVED. Absent is not empty. A card
      // whose boxes never posted — one of them detached from the form by a
      // careless edit — would otherwise read as an address cleared to nothing,
      // and the member would be stopped by "a practice address needs a postcode
      // or a town" about an address they never touched. Present-and-empty still
      // clears it, which is a member emptying the box and is meant to be refused.
      if (!form.has(locationField(id, "town"))) continue;
      const text = readLocationText(form, id);
      const access = accessFor(form, id);
      if (unchanged(row, text, access)) continue;
      const saved = await updateWorkLocation(actor, id, { ...text, accessFeatures: access });
      if (!saved.ok) refuse({ source: "address", reason: saved.reason });
    }

    // The empty card at the foot, typed into and left unsaved, is added whichever
    // button they pressed.
    const fresh = readLocationText(form, NEW_LOCATION);
    if (hasNewLocation(fresh)) {
      const added = await addWorkLocation(actor, memberId, { ...fresh, accessFeatures: accessFor(form, NEW_LOCATION) });
      if (added.ok) out.added = true;
      else refuse({ source: "address", reason: added.reason });
    }

    // Last, so the edits typed into every other card are already saved before a
    // removal can refuse.
    if (removeId && stored.has(removeId)) {
      const removed = await removeWorkLocation(actor, removeId);
      if (removed.ok) out.removed = true;
      else refuse({ source: "remove", reason: removed.reason });
    }
  }

  // UNTICKING their own address goes here, the mirror of the half above: the
  // practice address they added a moment ago is what makes it safe to unpublish
  // their home, and judging it before that address existed refused a member who
  // had done exactly what the page asked.
  if (wantsHome === false) {
    const home = await setUseHomeAddress(actor, memberId, false);
    if (home.ok) out.homeChanged = home.changed;
    else refuse({ source: "home", reason: "would_unlist" });
  }

  // Access to their OWN address — the practice addresses carry their own above,
  // but the home address has no row, so its answers ride the page's form.
  //
  // 🛑 GUARDED, for the same reason as the cards. A page renders these boxes
  // only when there is a home address to describe; a post without them is a
  // question that was never put, and writing [] for it would untick answers the
  // member gave elsewhere.
  if (form.has(HOME_ACCESS_SUBMITTED_FIELD)) {
    await setHomeAccessFeatures(
      actor,
      memberId,
      ACCESS_OPTIONS.filter((o) => form.get(`${HOME_ACCESS_PREFIX}${o}`) === "on"),
    );
  }

  return out;
}
