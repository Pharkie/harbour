// The event form's CPD pair: a category and the hours it is worth.

/** The hours box is drawn only once a category is chosen. */
export const showsCpdHours = (cpdActivityType: number | null): boolean => cpdActivityType != null;

/**
 * The draft patch for a change of the category select (`""` is "Not
 * CPD-applicable").
 *
 * 🛑 HIDING NEVER CLEARS A STORED VALUE. An event that holds hours with no
 * category keeps them while the box is hidden, because nothing here touches
 * them. Only the act of clearing the category clears the hours, since hours
 * with no category mean nothing.
 */
export function cpdCategoryPatch(value: string): { cpdActivityType: number | null; cpdHours?: null } {
  return value === "" ? { cpdActivityType: null, cpdHours: null } : { cpdActivityType: Number(value) };
}
