// The word a members' event says on the /events list (lib/event-price.ts
// `membersOnlyTo`). Pure (no DB/env), so the site can import it anywhere.
//
// 🛑 NOT FOR THE JOURNAL OR THE NEWSLETTER. Their rows say "Paid
// content" or "Included in your membership", from
// `lib/membership-access.ts`, and never "Members only".
export const MEMBERS_ONLY_LABEL = "Members only";

/** Marks a sign-in arrival that came from a refused members-only file, so the
 *  form can say why the reader is there instead of appearing out of nowhere. */
export const MEMBERS_ONLY_REASON = "members-only";
