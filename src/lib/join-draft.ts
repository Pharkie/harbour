/**
 * What a refused join hands back to the form, so nobody types it twice.
 *
 * `/api/membership/join` answers every refusal with a 303 to
 * `/join?tier=…&error=…`, so a refresh cannot re-submit the POST. Without a
 * draft, a Stripe outage, a short password or a mistyped registry address would
 * clear the joiner's name and email along with the mistake.
 *
 * 🛑 A COOKIE RATHER THAN QUERY PARAMETERS, and the reason is where a query
 * string ends up. `/join?first=Ada&email=ada@…` puts a stranger's name and
 * address into their browser history and into the box's access log, for a join
 * that did not happen. The one place Harbour accepts that cost is the dormant
 * verify link, and it is argued for in `api/membership/join.ts` because the page
 * has to print the token. Nothing here has to be printed anywhere.
 *
 * 🛑 AND NEVER THE PASSWORD. It is the one field on the form worth stealing, a
 * cookie is readable by anything that can read cookies, and re-typing it is the
 * cheapest of the boxes. The form asks for it again.
 *
 * One-shot: `/join` deletes the cookie as it renders it, so a later visit is a
 * clean form rather than yesterday's attempt. Ten minutes, in case it doesn't.
 *
 * Client-safe (pure, no imports) so the SSR page and the API route share one
 * definition of the shape rather than agreeing on it by hand.
 */

export const JOIN_DRAFT_COOKIE = "harbour_join_draft";

/** Ten minutes: long enough to fix a password, short enough that a shared
 *  machine does not offer somebody else's name to the next person. */
export const JOIN_DRAFT_MAX_AGE = 600;

export type JoinDraft = {
  firstName: string;
  lastName: string;
  email: string;
  marketingOptIn: boolean;
  /** The free-first-year application's three answers, refused by the same route
   *  and blanked by the same redirect. `missing_course` and `bad_registry_email`
   *  are refusals ABOUT these fields, so clearing them is the least helpful
   *  moment there is to do it. */
  course: string;
  institution: string;
  registryEmail: string;
};

/** No single answer on this form is longer than this, and a cookie is somewhere
 *  a stranger can write. Truncated rather than rejected: a draft is a
 *  convenience, and a long value is still worth handing back the start of. */
const MAX_FIELD = 200;

const text = (v: unknown): string => (typeof v === "string" ? v.slice(0, MAX_FIELD) : "");

/** The cookie's value. URL-encoded because a cookie may not carry `;`, `,` or
 *  whitespace, and a name legitimately can. */
export function encodeJoinDraft(draft: JoinDraft): string {
  return encodeURIComponent(JSON.stringify(draft));
}

/** The draft a cookie holds, or null if there isn't one or it is not ours.
 *  Every field is coerced, because the value arrived from a browser. */
export function decodeJoinDraft(raw: string | null | undefined): JoinDraft | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (typeof parsed !== "object" || parsed === null) return null;
    const d = parsed as Record<string, unknown>;
    return {
      firstName: text(d.firstName),
      lastName: text(d.lastName),
      email: text(d.email),
      marketingOptIn: d.marketingOptIn === true,
      course: text(d.course),
      institution: text(d.institution),
      registryEmail: text(d.registryEmail),
    };
  } catch {
    return null;
  }
}
