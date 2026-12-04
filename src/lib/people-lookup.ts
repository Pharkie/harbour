// The person pickers' vocabulary, client-safe: the service
// (services/people-lookup.ts) answers in it and the admin's PersonPicker draws
// it, so the two cannot disagree about what a hit carries or when a search
// starts.

/**
 * One person as a picker sees them: the "Name and email" row of the agreed
 * matrix (person.basic, docs/staff-permissions.md), and nothing more.
 */
export type PersonHit = {
  id: string;
  name: string;
  email: string;
  /** A live membership now (active, or cancelled and paid through), and not
   *  archived: the `currentMemberIds` answer every door uses. Null for a key
   *  without Membership. */
  member: boolean | null;
};

export type LookupResult = { people: PersonHit[]; total: number };

/** Fewer characters than this answer nothing: a search, never a list. */
export const LOOKUP_MIN_CHARS = 2;
/** Rows per answer, and the most a caller may ask for. */
export const LOOKUP_DEFAULT_LIMIT = 8;
export const LOOKUP_MAX_LIMIT = 20;
/** The most ids one resolve call takes. */
export const LOOKUP_MAX_IDS = 100;
