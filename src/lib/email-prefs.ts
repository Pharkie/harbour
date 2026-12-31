// Marketing email categories a member can opt in/out of individually, UNDER the
// members.marketingOptIn master switch. Pure + client-safe shared vocabulary
// (see CLAUDE.md): the account page, the admin member record, the send path and
// the unsubscribe page all read this one list.
//
// Consent model: opt-out is stored as ABSENCE-of-a-subscription — a member is
// subscribed to a category UNLESS a member_email_prefs row says otherwise
// (default true, mirroring how a fresh member is opted in). Effective send =
// marketingOptIn (master) AND not category-opted-out AND not suppressed
// (deliverability). Transactional mail (renewals, receipts, password/security,
// supervision confirmations) is NOT a category here — it always sends.

import { moduleOn } from "./modules.js";
import { JOURNAL_TITLE } from "./org.js";

/**
 * The one thing a member must be told before they choose: what these switches
 * do NOT cover. One sentence on /account/details and /email-preferences, so the
 * fact has one wording and always names the password reset.
 *
 * It survives docs/copy-style.md's ban on notes beside a control under the
 * consent exception: wording the reader must see before ticking.
 */
export const ESSENTIAL_EMAILS_ALWAYS_SEND =
  "Renewals, receipts and security messages like password resets always send, whatever you choose here.";

/**
 * The same fact on the welcome step, where it sits UNDER the boxes.
 *
 * 🛑 A SECOND CONSTANT, NOT AN EDIT TO THE ONE ABOVE. It opens "While you're a
 * member", true of everybody walking the wizard and NOT of /email-preferences,
 * which people reach from an unsubscribe link and may not be members at all.
 *
 * 🛑 AND IT IS THE ONLY PROSE ON THAT STEP. It earns docs/copy-style.md's
 * consent exception only by being the one sentence, at the foot, after the
 * choice has been made.
 */
export const WIZARD_ESSENTIAL_EMAILS_NOTE =
  "While you’re a member, platform emails such as renewals, receipts and password resets will always reach you, whatever you choose above.";

/** The consent source of an imported unsubscribe Mailchimp gave no date for: its
 *  `unsubscribed_at` is the import's time, so it never beats a dated yes. */
export const SOURCE_UNDATED_UNSUBSCRIBE = "import:mailchimp-unsubscribed-undated";

/** The consent source of a box ticked on a join that was never paid or
 *  confirmed, on rows stored while the tick was saved at the join. Nothing
 *  writes it now: the tick waits for the proof (`setJoinMarketing`). Such a row
 *  is not a yes and not a no (`marketingOnSql`, services/people-facets.ts). */
export const SOURCE_UNPROVEN_JOIN = "join:unproven";

/** The same tick once paid or confirmed. A payment proves a card, not the
 *  address (services/mailchimp-sync.ts). */
export const SOURCE_JOIN = "join";

export type EmailCategory = "newsletter" | "noticeboard" | "announcements" | "ad-hoc" | "event-reminders" | "journal";

export type EmailCategoryDef = {
  key: EmailCategory;
  label: string;
  description: string;
  /** Offered as a target when composing a manual campaign. */
  campaignSelectable: boolean;
  /**
   * Offered to the MEMBER as a switch they can turn off.
   *
   * 🛑 NOT EVERY CATEGORY IS A CHOICE. A direct message from a member of staff
   * is transactional: a person cannot opt out of being contacted by the Society
   * about their own affairs. So `ad-hoc` keeps its key (it is stored on rows and
   * named in links already sent) and is not a switch.
   *
   * The send path reads this too: `subscribedToCategory` treats a category the
   * member is not offered as always subscribed, so an old opt-out row for it does
   * not suppress. Those rows are kept; they are consent evidence.
   */
  memberSelectable: boolean;
  /**
   * A category with no choice of its own FOLLOWS this one: subscribed exactly
   * when the member is subscribed to it. Once the member sets this category
   * themselves, on or off, that choice wins whatever the other says.
   *
   * 🛑 STORAGE, NO MIGRATION. An explicit OFF is the usual opt-out row (key).
   * An explicit ON is a second row, `optInKey(key)`, which
   * `isEmailCategory` rejects so no link or form can name it. No row = follow.
   * A member has at most one of the two.
   */
  follows?: EmailCategory;
};

/** The row that records a member's explicit ON for a category that follows another. */
export const optInKey = (key: EmailCategory): string => `${key}:in`;

/**
 * Which followers the member changed THEMSELVES on a form, from the hidden
 * `<key>_touched` fields the page's script adds ("1" once they touch the box).
 * `undefined` when the script never ran (no JS): the server then compares the
 * posted box with what the form drew.
 */
export function touchedFromForm(get: (name: string) => unknown): Partial<Record<EmailCategory, boolean>> | undefined {
  const out: Partial<Record<EmailCategory, boolean>> = {};
  for (const k of FOLLOWER_KEYS) {
    const v = get(`${k}_touched`);
    if (v != null) out[k] = v === "1";
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Whether a member is subscribed to `key`, given the category rows they hold
 * (opt-out keys, and `optInKey`s) and the answer for the category it follows.
 * The one rule; the SQL in `subscribedToCategory` says the same in SQL.
 */
export function followedSubscription(key: EmailCategory, rows: ReadonlySet<string>, followed: boolean): boolean {
  if (rows.has(key)) return false;
  if (rows.has(optInKey(key))) return true;
  return followed;
}

/**
 * 🛑 ALPHABETICAL, AND THAT IS THE WHOLE ORDERING RULE: Announcements, Events,
 * Journal, Newsletter (Noticeboard straight after it, the one exception: it
 * follows Newsletter by default). It is the only order nobody has to defend, and the only
 * one a reader can scan for a word they already have in mind.
 *
 * `ad-hoc` sits last and outside that order on purpose: a member never sees it.
 * See `memberSelectable` on it.
 */
export const EMAIL_CATEGORIES: EmailCategoryDef[] = [
  {
    key: "announcements",
    label: "Announcements",
    // 🛑 NO LIST OF EXAMPLES. A list reads as the scope of the permission, so a
    // member who does not want one kind unticks the whole category. How often and
    // who from are the facts somebody deciding needs.
    description: "Occasional important messages from us.",
    campaignSelectable: true,
    memberSelectable: true,
  },
  {
    key: "event-reminders",
    // 🛑 THE KEY IS "event-reminders" AND THE PERMISSION IS WIDER: reminders,
    // recordings afterwards, invitations to give a talk. The key is stored on
    // every member_email_prefs row and named in every unsubscribe link already
    // sent, so the label and the key differ.
    label: "Events",
    description: "Upcoming events, recordings and invitations to give a talk.",
    // A campaign may go out under it: telling Conference 2026's bookers that
    // Conference 2027 is open belongs here. Sent under Newsletter it would reach
    // somebody who had turned Events off and miss somebody who had kept it.
    campaignSelectable: true,
    memberSelectable: true,
  },
  {
    // 🛑 THE JOURNAL'S OWN CATEGORY. Calls for contributions go here, not under
    // `newsletter`: somebody who does not want the regular roundup has not said
    // they do not want to be asked to write.
    //
    // 🛑 A NEW KEY NEEDS NO MIGRATION. `member_email_prefs` stores opt-OUTs
    // (absence means subscribed; see the model note at the top of this file) and
    // `category` is plain text with no enum and no CHECK, so a new key subscribes
    // every existing member by default without touching a row.
    key: "journal",
    // A plain noun, like "Events" beside it. The register these labels share is
    // "what arrives", not "what it is about".
    label: "Journal",
    description: `Calls for contributions to ${JOURNAL_TITLE}, and news about the journal.`,
    campaignSelectable: true,
    memberSelectable: true,
  },
  {
    key: "newsletter",
    label: "Newsletter",
    description: "Our regular roundup of Society news and articles.",
    campaignSelectable: true,
    memberSelectable: true,
  },
  {
    // Things other organisations ask us to pass on. Never "Opportunities" or
    // any sales wording. Until a member chooses it, it follows
    // their Newsletter choice (`follows`).
    key: "noticeboard",
    label: "Noticeboard",
    description: "Vacancies, research requests and events other organisations ask us to pass on. We never share your details with them.",
    campaignSelectable: true,
    memberSelectable: true,
    follows: "newsletter",
  },
  {
    // "Ad-hoc email" is the office's word for how a message is SENT, and a
    // member choosing what reaches them has no way to know what it covers.
    // Named by what arrives instead.
    key: "ad-hoc",
    // 🛑 THE LINE NAMES THE SENDER, WHICH IS THE FACT THAT DECIDES IT: a person at
    // the Society writing to you is the whole category.
    label: "Direct messages",
    description: "Direct and personal messages from a staff member.",
    campaignSelectable: true,
    // 🛑 ABSENT FROM EVERY SWITCH: a direct message is transactional (see
    // `memberSelectable`). The key stays because member_email_prefs rows and
    // unsubscribe links already sent name it.
    memberSelectable: false,
  },
];

export const EMAIL_CATEGORY_KEYS: EmailCategory[] = EMAIL_CATEGORIES.map((c) => c.key);

/** The categories that follow another: each has a `<key>_touched` form field. */
export const FOLLOWER_KEYS: EmailCategory[] = EMAIL_CATEGORIES.filter((c) => c.follows).map((c) => c.key);

/**
 * Whether a category is drawn here: Journal only where the journal runs
 * (lib/modules.ts). 🛑 HIDDEN, NOT UNOFFERED: it stays `memberSelectable`, so a
 * member's Journal opt-out still suppresses (`subscribedToCategory`) and a
 * Journal email still carries its unsubscribe link.
 */
export const categoryShown = (key: EmailCategory): boolean => key !== "journal" || moduleOn("journal");

/** Categories the campaign composer can target (manual sends). */
export const CAMPAIGN_CATEGORIES: EmailCategoryDef[] = EMAIL_CATEGORIES.filter((c) => c.campaignSelectable && categoryShown(c.key));

/**
 * The switches a MEMBER is shown: the account page, the welcome step, the
 * token preferences page, and the admin's view of their record.
 *
 * 🛑 EVERY MEMBER-FACING SCREEN RENDERS THIS, NOT `EMAIL_CATEGORIES`. A screen
 * that reached for the wrong list would put the Direct messages switch back
 * without anybody editing a label.
 */
export const MEMBER_EMAIL_CATEGORIES: EmailCategoryDef[] = EMAIL_CATEGORIES.filter((c) => c.memberSelectable && categoryShown(c.key));

/** Whether this category is one the member was ever offered a choice about.
 *  The send path asks, so a category they were never shown cannot suppress. */
export const isMemberSelectable = (key: string): boolean => EMAIL_CATEGORIES.find((c) => c.key === key)?.memberSelectable === true;

export const DEFAULT_CAMPAIGN_CATEGORY: EmailCategory = "newsletter";

export function isEmailCategory(v: unknown): v is EmailCategory {
  return typeof v === "string" && (EMAIL_CATEGORY_KEYS as string[]).includes(v);
}

export function emailCategoryLabel(key: string): string {
  return EMAIL_CATEGORIES.find((c) => c.key === key)?.label ?? key;
}

/** Every category subscribed (the default for a member with no opt-out rows). */
export function allSubscribed(): Record<EmailCategory, boolean> {
  return Object.fromEntries(EMAIL_CATEGORY_KEYS.map((k) => [k, true])) as Record<EmailCategory, boolean>;
}
