import { ORG_NAME } from "./org.js";

/**
 * The pages whose LAYOUT is code and whose WORDS are the Society's.
 *
 * ONE page: the homepage. It is a designed composition carrying live figures —
 * the number of listed therapists, the next event, the current issue — and
 * prose would wreck it.
 *
 * Fields are for a page whose LAYOUT carries data, and the answer to "can this
 * be an embed instead" is usually yes: /about is an ordinary page whose facts
 * panel is a `society-facts` embed, placed rather than typed, keeping its live
 * member count and its charity number.
 *
 * Adding a field means adding it here AND reading it in the .astro. A field
 * nobody reads is a box that does nothing, which is worse than no box.
 *
 * Pure and client-safe: the editor renders the form from this, and the page
 * renders the site from it.
 */

export type SiteField = {
  key: string;
  /** What the editor sees above the box.
   *
   *  🛑 THERE IS NO `hint`, AND THERE SHOULD NOT BE ONE. If a box needs a
   *  sentence under it to be understood, the label is wrong; the `fallback`
   *  below already shows what the page says today, which is a better answer
   *  than a description of it. */
  label: string;
  /** A paragraph rather than a line. */
  multiline?: boolean;
  /** What the page shows when the Society has not changed it — the copy that is
   *  live today, so an unset field is not an empty page. */
  fallback: string;
};

export type FieldGroup = { title: string; fields: SiteField[] };

/** Slug → the groups its editor shows, in the order they appear on the page. */
export const FIELD_PAGES: Record<string, FieldGroup[]> = {
  "": [
    {
      title: "The welcome",
      fields: [
        {
          key: "heroHeading",
          label: "Headline",
          // Two lines as the design draws it: a line break typed here is kept.
          multiline: true,
          fallback: `Welcome to the\n${ORG_NAME}`,
        },
        {
          key: "heroLead",
          label: "Under the headline",
          multiline: true,
          fallback:
            "We provide a forum for the expression of views and the exchange of ideas among those interested in the analysis of existence. We are a membership organisation and a charity, promoting existential thought and psychotherapy through education and public engagement.",
        },
      ],
    },
  ],

};

/** True when this page's words are fields rather than a body. */
export const isFieldPage = (slug: string): boolean => Object.hasOwn(FIELD_PAGES, slug.replace(/^\/+|\/+$/g, "")) || slug === "";

/** Every field of a page, flattened. */
export const fieldsOf = (slug: string): SiteField[] => (Object.hasOwn(FIELD_PAGES, slug) ? FIELD_PAGES[slug]! : []).flatMap((g) => g.fields);

/**
 * What the page should show: what the Society wrote, or the copy that shipped.
 * A field is never blank on the site — an editor clearing a box gets the
 * default back rather than a hole.
 */
export function fieldText(slug: string, stored: Record<string, string> | undefined, key: string): string {
  const written = stored?.[key]?.trim();
  if (written) return written;
  return fieldsOf(slug).find((f) => f.key === key)?.fallback ?? "";
}
