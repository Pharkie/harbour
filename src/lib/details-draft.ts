/**
 * What a refused details step hands back to the form, so nobody retypes it.
 *
 * `/api/welcome/details` answers a refusal with a 303 to the step, which draws
 * the SAVED record. Without a draft, a member who changed town, phone and
 * address and left the country empty came back to the old values.
 *
 * 🛑 A COOKIE, NOT QUERY PARAMETERS: an address and a phone number do not belong
 * in browser history or an access log. Same pattern and reasons as
 * `lib/join-draft.ts`: httpOnly, ten minutes, deleted by the page as it renders
 * it. Client-safe (pure) so the route and the pages share one shape.
 */

export const DETAILS_DRAFT_COOKIE = "harbour_details_draft";
export const DETAILS_DRAFT_MAX_AGE = 600;

export const DETAILS_DRAFT_FIELDS = [
  "name",
  "legalName",
  "pronouns",
  "email",
  "phone",
  "address",
  "addressLine2",
  "town",
  "postcode",
  "country",
  "accessNeeds",
] as const;

export type DetailsDraft = Record<(typeof DETAILS_DRAFT_FIELDS)[number], string> & { hasLegalName: boolean };

/** Access needs is a free-text box; every other answer is short. */
const MAX_FIELD = 1000;
const text = (v: unknown): string => (typeof v === "string" ? v.slice(0, MAX_FIELD) : "");

export function draftFromForm(form: FormData): DetailsDraft {
  const out = { hasLegalName: form.has("hasLegalName") } as DetailsDraft;
  for (const f of DETAILS_DRAFT_FIELDS) out[f] = text(form.get(f));
  return out;
}

export function encodeDetailsDraft(draft: DetailsDraft): string {
  return encodeURIComponent(JSON.stringify(draft));
}

export function decodeDetailsDraft(raw: string | null | undefined): DetailsDraft | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (typeof parsed !== "object" || parsed === null) return null;
    const d = parsed as Record<string, unknown>;
    const out = { hasLegalName: d.hasLegalName === true } as DetailsDraft;
    for (const f of DETAILS_DRAFT_FIELDS) out[f] = text(d[f]);
    return out;
  } catch {
    return null;
  }
}
