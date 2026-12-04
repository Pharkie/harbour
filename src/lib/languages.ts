import { LANGUAGES } from "./member-options.js";

/**
 * The languages field is ONE comma-separated string in the database, and every
 * surface that edits it splits it the same way: the canonical tick-boxes, plus
 * one "Other languages" box for the tail. `account/profile.astro`,
 * `admin/ListingFields.tsx` and the onboarding flow all use it.
 *
 * 🛑 TICK-BOXES, NOT ONE FREE-TEXT BOX. `languageOptions()` builds the
 * directory's Languages facet FROM THE STORED STRINGS, so free text mints a new
 * one-member filter for every spelling — "Mandarin Chinese", "Spanish
 * (Castilian)" — and drops British Sign Language out of the tick-box design §78
 * deliberately put it in.
 *
 * Client-safe: no db, no env, no service imports.
 */
export function splitLanguages(stored: string | null | undefined): { known: string[]; other: string } {
  const all = (stored ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    known: all.filter((l) => LANGUAGES.includes(l)),
    other: all.filter((l) => !LANGUAGES.includes(l)).join(", "),
  };
}

/**
 * The inverse: the ticked canonical languages plus whatever was typed in the
 * "Other" box, as the single string the column holds.
 *
 * The caller still passes the result through `normalizeLanguages()` in
 * services/directory.ts, which de-dupes and title-cases — that lives service-side
 * because it is about what reaches the facet, not about the form.
 */
export function joinLanguages(ticked: readonly string[], other: string | null | undefined): string {
  return [...ticked, ...(other ?? "").split(",").map((s) => s.trim())].filter(Boolean).join(", ");
}
