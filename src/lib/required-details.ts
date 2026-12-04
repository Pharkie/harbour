/**
 * WHAT THE SOCIETY CANNOT HOLD A MEMBER WITHOUT: one rule, asked by the form
 * that collects it, the route that saves it and the submit that finishes the
 * wizard. Name, email and a postal address are required of every member,
 * because the Society has to know where members are for them to be registered.
 *
 * 🛑 CLIENT-SAFE AND CANONICAL, for the same reason `onboarding-steps.ts` is:
 * the step marks the fields, the step's route refuses a save that is missing
 * one, and the wizard's last step refuses to record a confirmation while any is
 * blank. Written out three times it would be three rules, and the first to
 * drift would be the server's.
 *
 * 🛑 STRICTER THAN `isPlaceable`, NOT A RIVAL TO IT. `isPlaceable`
 * (lib/work-locations.ts) is THE address rule: "can this address put somebody
 * on a map?", a postcode OR a town. This asks "does the Society hold a postal
 * address for this member?", which needs a town outright. Everything this
 * accepts is therefore placeable, which tests/unit/required-details.test.ts
 * asserts as an implication; if the two disagree, the test fails.
 */

import { isUKCountry } from "./countries.js";
import { isPlaceable } from "./work-locations.js";

/** The member's own record, as much of it as this rule reads. */
export type RequiredDetailsInput = {
  name?: string | null;
  email?: string | null;
  address?: string | null;
  town?: string | null;
  postcode?: string | null;
  country?: string | null;
};

/**
 * The fields this rule can name. `postcode` is conditional — see
 * `missingRequiredDetails` — so it is in the union but not in the always-list.
 */
export type RequiredDetailField = "name" | "email" | "address" | "town" | "country" | "postcode";

/** Required of everybody, wherever they live. */
export const ALWAYS_REQUIRED_DETAILS: readonly RequiredDetailField[] = ["name", "email", "address", "town", "country"];


/**
 * The field's own label, so a refusal names the control the member is looking
 * at. Taken from the labels the details step actually renders — a message
 * naming "addressLine" for a box headed "Address" is a message about a field
 * the member cannot find.
 */
export const REQUIRED_DETAIL_LABELS: Record<RequiredDetailField, string> = {
  name: "Name",
  email: "Email",
  address: "Address",
  town: "Town or city",
  country: "Country",
  postcode: "Postcode",
};

/**
 * Every field this rule can name, conditional ones included.
 *
 * 🛑 IT IS WHAT NARROWS A QUERY STRING. The details route reports a refusal as
 * `?missing=town,postcode` and the banner reads the list back, so without
 * something to check against, a hand-edited URL would put arbitrary text on the
 * page in the Society's voice. Derived from the labels above rather than typed
 * out a second time, so a field added there cannot be forgotten here.
 */
export const ALL_REQUIRED_DETAIL_FIELDS: readonly RequiredDetailField[] = Object.keys(REQUIRED_DETAIL_LABELS) as RequiredDetailField[];

const filled = (v: string | null | undefined): boolean => Boolean(v && v.trim());

/**
 * Is a postcode required of somebody in this country?
 *
 * 🛑 UK ONLY, AND THAT IS THE WHOLE OF THE RULE. A UK address without a postcode
 * is incomplete; an address in Athens or Toronto with no UK-shaped postcode is
 * ordinary, and the town carries it instead, as `isPlaceable` allows.
 */
export function postcodeRequiredFor(country: string | null | undefined): boolean {
  return isUKCountry(country);
}

/**
 * Which required fields this member has not filled in, in the order the details
 * step renders them — so a refusal reads top to bottom rather than in whatever
 * order the checks happen to run.
 */
export function missingRequiredDetails(d: RequiredDetailsInput): RequiredDetailField[] {
  const missing: RequiredDetailField[] = [];
  if (!filled(d.name)) missing.push("name");
  if (!filled(d.email)) missing.push("email");
  if (!filled(d.address)) missing.push("address");
  if (!filled(d.town)) missing.push("town");
  if (postcodeRequiredFor(d.country) && !filled(d.postcode)) missing.push("postcode");
  if (!filled(d.country)) missing.push("country");
  return missing;
}

/** Does the Society hold everything it needs about this member? */
export function hasRequiredDetails(d: RequiredDetailsInput): boolean {
  return missingRequiredDetails(d).length === 0;
}

/**
 * The refusal, in the member's words — "Add your town or city", and the two
 * halves joined plainly when more than one is blank.
 *
 * One sentence, no list markup: the banner is one paragraph (StepError.astro)
 * and the fields are marked on the form itself, so this names what is missing
 * rather than teaching the form again.
 */
export function missingDetailsMessage(missing: readonly RequiredDetailField[]): string {
  const names = missing.map((f) => REQUIRED_DETAIL_LABELS[f].toLowerCase());
  if (names.length === 0) return "";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `We need your ${list}.`;
}

/**
 * The implication this module promises, exported so the test asserts it against
 * the real `isPlaceable` rather than a copy of its logic.
 */
export function wouldBePlaceable(d: RequiredDetailsInput): boolean {
  return isPlaceable({ postcode: d.postcode, town: d.town });
}
