/**
 * The names a practice-address card posts under, and the reader for them.
 *
 * 🛑 EVERY SUBMIT ON A PAGE THAT RENDERS THESE CARDS POSTS THE WHOLE PAGE, and
 * this file is what makes that possible. The cards (welcome step 3b and
 * /account/profile) sit inside the page's one form, so its primary button
 * carries every card and a corrected town is never discarded. One form cannot
 * hold four fields called `town`, so each card's fields are namespaced by its
 * row id and read back through here.
 *
 * The component and the save route have to agree on the spelling exactly, which
 * is why neither of them writes it out. A name typed by hand on one side is a
 * field that posts and is never read.
 *
 * Client-safe: it knows about `FormData` and string shapes, and nothing else.
 */

/** Scope for the empty "add an address" card, which has no row id yet. */
export const NEW_LOCATION = "new";

/** Repeated once per existing card, so the route knows which rows were on screen. */
export const LOCATION_ID_FIELD = "locationId";

/** Says the address cards were RENDERED. Absent, the route leaves every address
 *  alone — the same guard `settingsSubmitted` gives the boxes above them, and
 *  for the same reason: a question that was never put is not an empty answer. */
export const LOCATIONS_SUBMITTED_FIELD = "locationsSubmitted";

/**
 * Says the per-address ACCESS boxes were rendered.
 *
 * 🛑 A SECOND GUARD, because the two questions are not always asked together.
 * /account/profile hides "Access to the practice" outright from a member who
 * does not see anybody in person — so their cards post a town and no ticks, and
 * without this the save would read that as "none of these" and wipe the
 * step-free entrance they described while they still saw people face to face.
 * Step 3b hides the same panel with `hidden` rather than removing it, so its
 * boxes always post; it carries the marker anyway, so neither page depends on
 * the other's choice.
 */
export const ACCESS_SUBMITTED_FIELD = "accessSubmitted";

/** Which button was pressed. Everything saves either way; this only decides
 *  where the member lands. */
export const SUBMIT_FIELD = "go";
/** Save everything, then on to the next step. */
export const SUBMIT_CONTINUE = "continue";
/** Save everything and come back here — they have more to add. */
export const SUBMIT_STAY = "stay";

/**
 * The account page's version of the same idea: which confirmation the member
 * gets, and which section the page scrolls back to. Every button there saves
 * the whole page, so this is the ONLY thing that differs between them.
 *
 * The values are the `wlsaved` flash codes /account/profile already renders.
 * `home`, `added` and `removed` are deliberately NOT here — they are derived
 * from what the save actually did, so a button cannot claim a change that did
 * not happen.
 */
export const ACCOUNT_LANDING = {
  /** A card's own "Save this address". */
  location: "updated",
  /** The dashed add card's "Save this address", which has an empty card to add. */
  add: "added",
  // No `access` landing: the access ticks are inside the card they describe
  // (components/PlaceList.tsx) and saved by that card's own button.
} as const;

export type AccountLanding = (typeof ACCOUNT_LANDING)[keyof typeof ACCOUNT_LANDING];

export function isAccountLanding(value: string): value is AccountLanding {
  return (Object.values(ACCOUNT_LANDING) as string[]).includes(value);
}

/** Carries the id of the card whose Remove was pressed. Every OTHER card still
 *  saves, so tidying one address never discards edits typed into another. */
export const REMOVE_FIELD = "removeLocation";

/**
 * "I see clients here", on the member's OWN address — and the marker saying the
 * control was on the page.
 *
 * One spelling for both form pages, so the shared card can draw it. A checkbox,
 * because it is a STATE, not an act. An absent marker is a question never put,
 * which is the house convention everywhere else on both pages.
 */
export const USE_HOME_FIELD = "useHome";
export const USE_HOME_SUBMITTED_FIELD = "useHomeSubmitted";

/** Access ticks for the member's own address, which has no row of its own — so
 *  its answers ride the page's form under this prefix, with their own marker. */
export const HOME_ACCESS_PREFIX = "homeAccess:";
export const HOME_ACCESS_SUBMITTED_FIELD = "homeAccessSubmitted";

/** The scope the home card uses in the shared place list. Never posted — the
 *  home address has no row id — but the list needs one key per card. */
export const HOME_SCOPE = "home";

export type LocationField = "label" | "addressLine" | "town" | "postcode";

export function locationField(scope: string, field: LocationField): string {
  return `loc:${scope}:${field}`;
}

/** Prefix for one card's access boxes — `CheckboxGroupCapped` appends the option. */
export function locationAccessPrefix(scope: string): string {
  return `loc:${scope}:access:`;
}

export function locationAccessName(scope: string, option: string): string {
  return `${locationAccessPrefix(scope)}${option}`;
}

export type LocationText = { label: string; addressLine: string; town: string; postcode: string };

/** One card's typed values. Missing fields read as "", which the service treats
 *  as cleared — every card the step renders carries all four. */
export function readLocationText(form: FormData, scope: string): LocationText {
  const at = (field: LocationField): string => String(form.get(locationField(scope, field)) ?? "");
  return { label: at("label"), addressLine: at("addressLine"), town: at("town"), postcode: at("postcode") };
}

/** Did the member type anything into the empty card? Postcode or town, because
 *  those are what place an address — a label on its own is not an address. */
export function hasNewLocation(text: LocationText): boolean {
  return text.town.trim() !== "" || text.postcode.trim() !== "";
}
