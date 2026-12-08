// The event form's CPD pair: a category and the hours it is worth.

/** The hours box is drawn only once a category is chosen. */
export const showsCpdHours = (cpdActivityType: number | null): boolean => cpdActivityType != null;

/**
 * The draft patch for a change of the category select (`""` is "Not
 * CPD-applicable").
 *
 * 🛑 THE FORM KEEPS TYPED HOURS WHILE THE BOX IS HIDDEN, so choosing the
 * category again brings them back. Hours with no category mean nothing, so
 * they are dropped at save time (`cpdHoursToSave`), not here.
 */
export function cpdCategoryPatch(value: string): { cpdActivityType: number | null } {
  return { cpdActivityType: value === "" ? null : Number(value) };
}

/** The hours to store: none when no category is chosen. */
export const cpdHoursToSave = (draft: { cpdActivityType: number | null; cpdHours: number | null }): number | null =>
  draft.cpdActivityType == null ? null : draft.cpdHours;
