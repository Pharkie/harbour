// Profile completeness — a small pure scorer over the directory-listing fields a
// member controls. Used member-side (a "finish your profile" nudge on the account
// dashboard) and admin-side (a signal for thin profiles on the member record), so
// both report the same number. No DB, no I/O — feed it the already-loaded fields.

import { LISTING_FIELD_LABELS } from "./directory-fields.js";

export type CompletenessInput = {
  hasPhoto: boolean;
  bio: string;
  accreditation: string;
  town: string;
  tradingName: string;
  website: string;
  languages: string;
  clientTypes: string[];
};

/**
 * `label` names the field in a LIST ("Profile photo, Website, Languages").
 * `phrase` is the same thing inside a sentence — "Your listing is missing
 * <phrase>" — which the account nudge uses when exactly one is outstanding.
 *
 * Two forms rather than one because the labels are not all noun phrases that
 * take an article: "About you" is a fine list item and "missing an about you"
 * is not. Every phrase is written to complete that one sentence and nothing
 * else, so read it back with the stem attached before changing it.
 */
export type CompletenessItem = { key: string; label: string; phrase: string; done: boolean };
export type Completeness = { score: number; done: number; total: number; items: CompletenessItem[]; missing: CompletenessItem[] };

const filled = (s: string) => s.trim().length > 0;

/**
 * Score the public-listing fields equally; round to a 0–100 percentage.
 *
 * 🛑 EVERY ITEM MUST BE FIXABLE ON THE PAGE THE NUDGE SENDS YOU TO, and must be
 * something the Society actually wants. So neither of these is an item:
 *
 *  · **Town** — it is the member's HOME town, edited in Account details, while
 *    the nudge links to the public profile. It is also moot: you cannot be
 *    listed at all without an address the directory can place you by.
 *  · **Practice name** — optional, because plenty of therapists practise under
 *    their own name. Counting an optional field as a shortfall tells them they
 *    are incomplete for a choice they made.
 */
export function profileCompleteness(i: CompletenessInput): Completeness {
  const items: CompletenessItem[] = [
    { key: "photo", label: "Profile photo", phrase: "a profile photo", done: i.hasPhoto },
    { key: "bio", label: "About you", phrase: "a description of your work", done: filled(i.bio) },
    { key: "accreditation", label: "Registered with", phrase: "who you're registered with", done: filled(i.accreditation) },
    { key: "website", label: "Website", phrase: "your website", done: filled(i.website) },
    { key: "languages", label: "Languages", phrase: "the languages you work in", done: filled(i.languages) },
    { key: "clientTypes", label: LISTING_FIELD_LABELS.clientTypes, phrase: "who you work with", done: i.clientTypes.length > 0 },
  ];
  const done = items.filter((it) => it.done).length;
  return {
    score: Math.round((done / items.length) * 100),
    done,
    total: items.length,
    items,
    missing: items.filter((it) => !it.done),
  };
}
