// The editable "system" emails — the fixed automated messages the platform
// sends itself (password reset, payment failure, renewal reminders), whose copy
// the office may reword. Pure data (no DB/env) so both the services and the
// admin bundle import the same defaults + placeholder list. The DB override
// (system_email_overrides) replaces any of these fields; NULL there inherits the
// default here. The CTA *link* is NOT here — it stays code-controlled; only its
// label is editable. See docs/renewal-reminders.md + services/system-emails.ts.
//
// The one import is lib/org.ts, itself client-safe: the receipts name the payee
// off it rather than re-typing the charity number into a sample.

import { holdsRole, type Who } from "./capabilities.js";
import { refundEmailLine } from "./event-refund.js";
import { moduleOn, NEWSLETTER } from "./modules.js";
import { BURSARY_NAME, JOURNAL_TITLE, MEMBER_WELCOME_EMAIL, ORG_DOMAIN, ORG_FOUNDED_YEAR, ORG_NAME, ORG_RECEIPT_LINE, ORG_SHORT_NAME } from "./org.js";
import { linkLifetime } from "./reset-links.js";

export type EmailPlaceholder = { token: string; label: string };

// The closed set of system-email keys. This is the single source of truth: the
// catalogue below is a Record over it (a missing OR extra entry is a COMPILE
// error), and sendSystemEmail()/resolveSystemEmail() only accept a SystemEmailKey.
// Adding a new automated email MUST add a key here — which forces a catalogue
// entry — so no send can ever bypass the editable/previewable list. See
// services/system-emails.ts (the sendSystemEmail chokepoint).
export const SYSTEM_EMAIL_KEYS = [
  "password-reset",
  // The same link for a member who has never set a password, with its own
  // seven days (services/password-reset.ts `emailSignInLink`).
  "set-password-link",
  // A member's new sign-in email: the link to the new address, then the notice
  // to the old one once it is opened (services/email-change.ts).
  "email-change-confirm",
  "email-changed",
  // Staff changed the address on a record: the new one is asked to confirm it.
  "address-confirm",
  "purchase-access",
  // The same link for a bought event recording, to a buyer whose archived
  // record it restores (services/payment-emails.ts `sendRestoreLink`).
  "recording-access",
  // 🛑 THE TWO CALLS FOR CONTRIBUTIONS ARE IN THIS CATALOGUE BUT DO NOT SEND
  // THROUGH `sendSystemEmail`. They are the copy for a marketing CAMPAIGN:
  // services/journal-calls.ts pours the resolved subject, heading, body and CTA
  // into the blocks of a campaign it schedules against a journal issue, and the
  // send goes out through campaigns.ts with the consent gate and the unsubscribe
  // footer a call for papers must carry. They are catalogued because this is
  // where the office rewords an automated email (docs/website-editing.md): the
  // overrides, reset-to-default, preview and placeholder list are what the
  // wording needs.
  "journal-call-for-papers",
  "journal-call-reminder",
  // A conference's call for proposals, the same arrangement: catalogued copy
  // poured into a campaign by services/conference-calls.ts, sent under the
  // Events category with its unsubscribe footer.
  "conference-call-for-proposals",
  "conference-call-reminder",
  // The staff nudge that goes WITH them, and this one is an ordinary system
  // email through the chokepoint: it is work waiting for a named person, not
  // marketing to a member.
  "journal-call-ready",
  // To an API key's owner, and only them, when the key trips a limit or a
  // request is held for their confirmation (services/api-key-guard.ts).
  "api-key-alert",
  // To every superadmin when staff access changes or a full copy of the data is
  // downloaded (services/staff-change-notice.ts).
  "staff-change-notice",
  "payment-held-office",
  "merge-mandate-office",
  "supervision-confirm",
  "website-unreachable",
  "member-welcome",
  "member-welcome-reminder",
  "mailing-list-confirm",
  "donation-receipt",
  "purchase-receipt",
  "payment-refunded",
  "cpd-certificate",
  // The same certificate for somebody with no account to sign in to: the
  // button opens the certificate itself (services/cpd-certificates.ts).
  "cpd-certificate-link",
  // The day after an event, to the people who came: a link to their own
  // feedback form (services/event-feedback.ts).
  "event-feedback",
  // Two days before an event's feedback closes, once, to those who have not
  // answered (services/event-feedback.ts).
  "event-feedback-reminder",
  // The day after an event's feedback closes, to its organisers, with the
  // results as a PDF attached (services/event-feedback-report.ts).
  "event-feedback-report",
  // To each speaker and host: the details and joining link when an event is
  // published (or they are added to a published one), and once more about 24
  // hours before it starts, with who has booked (services/event-speaker-emails.ts).
  "event-speaker-briefing",
  "event-speaker-day-before",
  "booking-confirmed",
  "recording-booked",
  // The receipt for a proposed conference session (docs/conference-proposals.md).
  // Its answers are a list the send fills (`answers`), not placeholders.
  "proposal-received",
  // The same receipt when the typed address belongs to a member, with the one
  // link that can attach the proposal to their record.
  "proposal-received-claim",
  // The receipt for a guest whose address is nobody's: that it arrived, and
  // nothing they wrote.
  "proposal-received-guest",
  // What the reviewers decided. Each carries the reviewer's note.
  "proposal-accepted",
  "proposal-declined",
  "booking-cancelled",
  // The same, to a member who cancelled their own place from their account.
  "booking-cancelled-own",
  "event-cancelled",
  // The waiting list for a full event, and the one email after a paid place's
  // 30-minute hold runs out unpaid (services/event-waiting-list.ts and
  // services/event-seat-hold.ts).
  "waiting-list-place",
  "booking-hold-expired",
  "payment-failed",
  "membership-card-expiring",
  "membership-confirm-renewal",
  "membership-verify-email",
  "membership-application-review",
  "membership-application-declined",
  "membership-welcome",
  "membership-renewed",
  "membership-renewal-advance",
  "membership-renewal-due",
  "membership-annual-check",
  "membership-renewal-advance-student",
  "membership-renewal-due-student",
  "membership-first-year-ending",
  "membership-first-year-ending-student",
  // The office turned auto-renewal off for the member, from their record
  // (services/membership.ts, `turnOffAutoRenewalForMember`).
  "membership-autorenewal-off",
  "membership-lapsed",
  "registration-renewal-received",
  "registration-renewal-due",
  // The five-year re-accreditation, which replaces the annual renewal in a
  // registrant's five-year years (docs/ukcp-reaccreditation.md, "Emails"):
  // the heads-up as its detailed year begins, the due reminder in place of the
  // annual one, and its own receipt.
  "reaccreditation-heads-up",
  "reaccreditation-due",
  "reaccreditation-received",
  "renewal-approved",
  "renewal-queried",
] as const;
export type SystemEmailKey = (typeof SYSTEM_EMAIL_KEYS)[number];

/**
 * What an email is ABOUT: the axis the admin list groups on. Named and
 * exported so the catalogue, the service and the admin screen share one list.
 * Order is the order the groups appear on screen.
 */
export const SYSTEM_EMAIL_CATEGORIES = ["account", "membership", "events", "journal", "ukcp"] as const;
export type SystemEmailCategory = (typeof SYSTEM_EMAIL_CATEGORIES)[number];

/** The heading each group gets. Plain nouns — the reader is scanning for a
 *  subject, not reading a taxonomy. */
export const SYSTEM_EMAIL_CATEGORY_LABELS: Record<SystemEmailCategory, string> = {
  account: "Account",
  membership: "Membership",
  events: "Events",
  journal: "Journal",
  ukcp: "UKCP registration",
};

/**
 * A subsection inside a group: the emails about one kind of thing within the
 * group's subject. A conference's call for proposals and its proposals are
 * event mail, but nobody looking for a booking email wants to read past six
 * of them. Drawn after the group's other emails, under its own heading.
 */
export const SYSTEM_EMAIL_SUBGROUP_LABELS = { conference: "Conference", "free-year": "Free first year" } as const;
export type SystemEmailSubgroup = keyof typeof SYSTEM_EMAIL_SUBGROUP_LABELS;

/**
 * UKCP's group reads in the order the registration year happens, not the order
 * the keys were added — the renewal arrives, it is chased, it is approved or
 * queried. Every other group takes the catalogue's own order.
 */
export const UKCP_LIST_ORDER: readonly string[] = [
  "registration-renewal-received",
  "registration-renewal-due",
  "reaccreditation-heads-up",
  "reaccreditation-received",
  "reaccreditation-due",
  "renewal-approved",
  "renewal-queried",
  "supervision-confirm",
];

/**
 * One template's own page in the admin (react-router, basename `/admin`), so
 * the index, the page itself and everything that deep-links to a template build
 * the same address from the same place. Prefix `/admin` for a plain `<a href>`.
 *
 * 🛑 THE KEY IS NOT VALIDATED HERE. `SystemEmailKey` is the editable subset;
 * the catalogue the admin lists also carries generated templates
 * (`event-reminder`, `event-attend-reminder`) that have no entry in it, and a
 * signature narrowed to the subset would refuse to link to exactly the two
 * templates the event record needs to link to.
 */
export const systemEmailPath = (key: string): string => `/emails/system/${key}`;

/**
 * Whether `who` can open a template's page, so a link to one is drawn only for
 * somebody it will not refuse. The page is superadmin's alone
 * (`assertSuperadmin` in services/system-emails.ts);
 * tests/unit/wording-links.test.tsx holds this to the real gate.
 */
export const canOpenSystemEmail = (who: Who): boolean => holdsRole(who, "superadmin");

export type EditableEmailDef = {
  key: SystemEmailKey;
  name: string;
  /** When it sends — shown to staff for context. */
  when: string;
  /** Which branded renderer: an action button email, or a plain notice. */
  kind: "action" | "notice";
  /**
   * Groups the admin list BY SUBJECT: what the email is about, which is how
   * somebody looking for one thinks of it. Never derive a group from another
   * field (`editable`, say): the heading would name one axis while sorting by
   * another.
   */
  category: SystemEmailCategory;
  /** The subsection within `category` it is listed under, if any. */
  subgroup?: SystemEmailSubgroup;
  /** Placeholders the send fills; shown in the editor as the available tokens. */
  placeholders: EmailPlaceholder[];
  /**
   * 🛑 THE WORDING CANNOT BE CHANGED, by anyone: no override is read at send
   * time and none is saved. For an alarm that a stolen superadmin session
   * could otherwise blunt (the staff change notice).
   */
  fixedWording?: true;
  /** Sample values used to render the admin preview (never sent). */
  sample: Record<string, string>;
  /** Optional key/value facts shown as a panel under the heading (values may use
   *  {placeholders}); the office edits the prose around them, not the rows.
   *
   *  A row whose value fills to NOTHING is left out of the send (`fillDetails`):
   *  the joining link of an in-person event, the Gift Aid line of a gift nobody
   *  declared. The admin preview fills every row from `sample`, so the office
   *  sees the whole panel; a send passes "" for a fact that does not apply. */
  details?: { label: string; value: string }[];
  /**
   * The gold status row over an email with a deadline (ds/patterns.html,
   * Email: "bad news is gold"): `strong`, the date the member must act by, then
   * `rest`, what it means. Values may use {placeholders}; like `details` it is
   * code-held, and the office edits the prose under it.
   *
   * A row whose placeholder fills to NOTHING is left out (`fillStatus`): a
   * deadline nobody could work out is no deadline, never "by ." in gold.
   */
  status?: { strong: string; rest?: string };
  /**
   * A template that lists a form's answers under the prose (the proposal
   * receipt) carries sample answers here for the preview. The send passes the
   * real ones; the office edits the words around them, never the list.
   */
  sampleAnswers?: { label: string; value: string }[];
  defaults: { subject: string; heading: string; body: string; ctaLabel?: string; footerNote?: string };
  /**
   * 🛑 SET ON THE FEW TEMPLATES THAT BECOME A MARKETING CAMPAIGN, to the email
   * category (lib/email-prefs.ts) the campaign sends under. The calls for
   * contributions and for proposals never go through `sendSystemEmail`: their
   * words are poured into a scheduled campaign, which carries the category's
   * unsubscribe footer and skips anybody who turned the category off.
   *
   * The catalogue has to know, because its preview and its "members can turn
   * this off" line describe the send: without it the preview draws the
   * service-email footer ("no unsubscribe link") on an email that has one.
   */
  campaignCategory?: string;
  /**
   * The call-out on a coloured ground under the button, and the short list
   * under it ("Make the most of your membership"): code-held like `details`,
   * so the office edits the prose of the email and never these. A template
   * with a list puts its facts panel after the prose, as a letter does: the
   * sentence with the date in bold comes first.
   */
  callout?: string;
  /**
   * A second call-out, in green, above `callout`, sent ONLY before launch
   * (`isBeforeLaunch`, services/stripe-client.ts): the committee's preview says
   * it is one. Code-held, so the office cannot leave it in after launch.
   */
  previewNote?: string;
  /**
   * One short paragraph directly under the body, sent ONLY to a recipient who
   * will be made to set up two-factor sign-in (`needsTwoFactor` at the send).
   * Code-held, so an edit to the body in Settings cannot drop it. The preview
   * sample shows it.
   */
  twoFactorNote?: string;
  /** `callout` as sent before launch, where its words would not yet be true. */
  calloutBeforeLaunch?: string;
  highlights?: { title: string; items: { lead: string; text: string }[] };
  /**
   * The Society's sign-off ("With best wishes," then its name) closes every
   * system email but these: a body that signs itself (the Registration
   * Officer's, the Editors'), and a notice to staff, which is a colleague's
   * nudge rather than a letter.
   */
  unsigned?: true;
  /**
   * 🛑 SET ON A TEMPLATE SENT TO ONE PERSON THROUGH `sendSystemEmail` THAT IS
   * NEVERTHELESS MARKETING, to the email category it needs consent under. The
   * one today is "still want to come?" after an unpaid hold: nobody asked for
   * it, so it goes only to somebody who takes that category's emails, and it
   * carries the category's unsubscribe footer (services/event-seat-hold.ts).
   *
   * Not `campaignCategory`, because it is not a campaign: it is one email to
   * one person about their own booking, rendered like the other booking emails
   * with the facts panel, and its preview has to look like that.
   */
  consentCategory?: string;
};

/** The opener for a person Harbour holds no name for: a guest who booked, or
 *  asked for a place, with an email address and nothing else. Their first name
 *  is empty, never the front of their address. */
export const NAMELESS_GREETING = "Hello,";

/** The lines under a booking confirmation: the event's own refund rule for a
 *  paid place, as at the send (lib/event-refund.ts `refundEmailLine`; the
 *  booking panel says the same) and, only for a personal Zoom link, that it is
 *  the booker's own. Empty when neither applies. Pure. Without a policy the
 *  place is non-refundable, so a caller that passes only `paid` and
 *  `personalLink` gets the plain non-refundable sentence. */
export function bookingTerms(o: { paid: boolean; personalLink: boolean; startsAt?: Date | null; refundPolicy?: unknown; now?: Date; selfCancel?: boolean; contactUrl?: string }): string {
  const lines: string[] = [];
  if (o.paid) lines.push(refundEmailLine(o));
  if (o.personalLink) lines.push("The joining link above is yours alone. Please don’t share it.");
  return lines.join("\n\n");
}

/** Replace every {token} in `text` with vars[token]; unknown tokens are left
 *  as-is (so a preview shows the literal, and a missing var is visible not
 *  silent). A `first_name` the sender filled with nothing turns the "Dear
 *  {first_name}," opener into `NAMELESS_GREETING`, so nobody is sent
 *  "Dear ,". Pure. */
export function fillTemplate(text: string, vars: Record<string, string>): string {
  const nameless = vars.first_name !== undefined && vars.first_name.trim() === "";
  const greeted = nameless ? text.replace(/\bDear \{first_name\},/g, NAMELESS_GREETING) : text;
  return greeted.replace(/\{(\w+)\}/g, (whole, token: string) => (token in vars ? vars[token]! : whole));
}

/** Fill a template's detail rows, dropping any whose value fills to nothing.
 *  A fact that does not apply is no row at all, not a label with a blank beside
 *  it. A MISSING var still shows its literal token, exactly as `fillTemplate`
 *  does everywhere else, so only a value the sender explicitly left empty
 *  removes a row. Pure. */
export function fillDetails(details: { label: string; value: string }[] | undefined, vars: Record<string, string>): { label: string; value: string }[] {
  return (details ?? []).map((r) => ({ label: r.label, value: fillTemplate(r.value, vars) })).filter((r) => r.value.trim() !== "");
}

/** Fill a template's status row, or null when it has none or when any token
 *  in it was explicitly filled with nothing (a send that could not work out
 *  the date). A MISSING var shows its literal, as everywhere else.
 *
 *  A filled value keeps its words together (no-break spaces): the row's
 *  value is a date, and a phone must not break "14 August 2027" across two
 *  lines. Pure. */
export function fillStatus(status: { strong: string; rest?: string } | undefined, vars: Record<string, string>): { strong: string; rest?: string } | null {
  if (!status) return null;
  const tokens = [...`${status.strong} ${status.rest ?? ""}`.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  if (tokens.some((t) => vars[t] !== undefined && vars[t]!.trim() === "")) return null;
  const joined = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v.trim().replace(/\s+/g, " ")]));
  return { strong: fillTemplate(status.strong, joined), ...(status.rest ? { rest: fillTemplate(status.rest, joined) } : {}) };
}

/**
 * The `{listing}` value for a tier that DOES include a Find a therapist entry —
 * the welcome email's first bullet, and empty string for a tier that does not.
 *
 * 🛑 THE WORDS LIVE WITH THE OTHER WORDS, AND THE DECISION LIVES WITH THE DATA.
 * This file is pure and client-safe, so it cannot ask which tier anybody is on;
 * `welcomeListingLine` (services/directory-eligibility.ts) reads the tier and
 * picks between this string and "". Two senders reach the welcome email — a
 * first payment and a free-year approval — and both go through that one
 * function, so they cannot answer differently for the same member.
 *
 * It carries its own trailing newline: the body reads `…gives you:\n\n{listing}-
 * Member rates…`, so an included tier gets four bullets and an excluded one
 * gets three, with no blank line where the listing would be.
 */
/**
 * WHAT A MEMBERSHIP SUSTAINS, AND WHAT IT GIVES: the call-out and the list on
 * the membership's renewal and receipt emails. One copy for every one of them,
 * so a benefit added or withdrawn is changed once.
 *
 * 🛑 EVERY ITEM IS TRUE FOR EVERY TIER IT GOES TO. They are the "Every
 * membership includes" list on /membership (src/pages/membership.astro,
 * `sharedBenefits`), and Find a therapist is left out of the student list
 * because the student tier is not listed (`directory_listing_included`).
 */
// The journal and the newsletter only where their module runs (lib/modules.ts).
const PUBLICATIONS = [...(moduleOn("journal") ? ["the journal"] : []), ...(moduleOn("circular") ? [`the ${NEWSLETTER.name}`] : [])];
export const MEMBERSHIP_CALLOUT = `Your membership is what keeps the Society going. It pays for ${PUBLICATIONS.length ? `${PUBLICATIONS.join(" and ")}, for our events, and` : "our events and"} for the running of a registered charity that has brought existential therapists and thinkers together${ORG_FOUNDED_YEAR ? ` since ${ORG_FOUNDED_YEAR}` : ""}.`;
const BENEFIT_JOURNAL = moduleOn("journal") ? [{ lead: "The journal.", text: `Every issue of ${JOURNAL_TITLE}, 1990 to now, to read online.` }] : [];
const BENEFIT_CIRCULAR = moduleOn("circular") ? [{ lead: `The ${NEWSLETTER.name}.`, text: "Our magazine, printed and posted to you." }] : [];
const BENEFIT_EVENTS = { lead: "Events.", text: "Member rates, from reading groups to the annual conference." };
const BENEFIT_LISTING = { lead: "Find a therapist.", text: "A place in our public listing, if you’re taking on clients." };
const BENEFIT_VOTE = { lead: "A vote.", text: "A say at the AGM in how the Society is run." };
const HIGHLIGHTS_TITLE = "Make the most of your membership";
export const MEMBERSHIP_HIGHLIGHTS = { title: HIGHLIGHTS_TITLE, items: [...BENEFIT_JOURNAL, ...BENEFIT_CIRCULAR, BENEFIT_EVENTS, BENEFIT_LISTING, BENEFIT_VOTE] };
export const STUDENT_HIGHLIGHTS = { title: HIGHLIGHTS_TITLE, items: [...BENEFIT_JOURNAL, ...BENEFIT_CIRCULAR, BENEFIT_EVENTS, BENEFIT_VOTE] };

export const MEMBERSHIP_WELCOME_LISTING_LINE = "- A place in Find a therapist, our public listing, if you’re taking on clients.\n";

/** One catalogue entry, minus its key (the key is the Record's own key). */
export type EditableEmailBody = Omit<EditableEmailDef, "key">;

/** The welcome's anti-phishing call-out, with its first line (who it goes to)
 *  passed in: every member after launch, a few before it. */
const welcomeCallout = (sentTo: string): string =>
  "**How to tell this email is really from us**\n" +
  sentTo +
  `• The button goes to an address ending ${ORG_DOMAIN}.\n` +
  "• We will never email you asking for a password or card details. If a message asks you to send or confirm one, it is not from us. You choose your password on our site.\n" +
  "• Rather not use a link in an email? Type {welcome_address} into your browser and enter your email address there instead.";

/** The welcome's and its reminders' green box before launch, and the line for
 *  somebody who will be asked to set up two-factor. */
const WELCOME_PREVIEW_NOTE =
  "**This is a preview, before we launch**\n" +
  "• This is a test email: the new site is not open to every member yet.\n" +
  "• Please set up your account, check your membership in Harbour, look round the website and try a few searches in Find a therapist.\n" +
  "• Anything wrong or unclear? Tell us in the message box when you finish setting up.";
const WELCOME_TWO_FACTOR_NOTE = "Setting up includes two-factor sign-in, so have your phone ready with an authenticator app.";

/** The catalogue, keyed by SystemEmailKey. Being a Record over the closed key set
 *  means a missing OR extra entry fails the type-check — the structural guarantee
 *  that every system email is editable/previewable. */
export const EDITABLE_EMAILS: Record<SystemEmailKey, EditableEmailBody> = {
  "password-reset": {
    name: "Password reset",
    when: "To a member who asks to reset their password.",
    kind: "action",
    category: "account",
    placeholders: [{ token: "first_name", label: "Member’s first name" }],
    sample: { first_name: "Jane" },
    defaults: {
      subject: `Reset your ${ORG_SHORT_NAME} password`,
      heading: "Reset your password",
      body: `Dear {first_name},\n\nWe received a request to reset the password for your ${ORG_SHORT_NAME} account. Use the button below to choose a new one. **The link expires in one hour.**\n\nIf you didn’t ask to reset your password, you can safely ignore this email. Nothing will change.`,
      ctaLabel: "Choose a new password",
    },
  },
  // 🛑 THE LIFETIME IS DERIVED, never typed: this email is sent with a
  // `set-password` token, so its sentence and the token cannot disagree.
  "set-password-link": {
    name: "Set your password",
    when: "To a member who has never set a password, when staff send them a sign-in link.",
    kind: "action",
    category: "account",
    placeholders: [{ token: "first_name", label: "Member’s first name" }],
    sample: { first_name: "Jane" },
    defaults: {
      subject: `Set your ${ORG_SHORT_NAME} password`,
      heading: "Set your password",
      body: `Dear {first_name},\n\nUse the button below to choose a password for your ${ORG_SHORT_NAME} account. **The link works for ${linkLifetime("set-password")}.**\n\nIf you weren’t expecting this, you can safely ignore this email. Nothing will change.`,
      ctaLabel: "Choose a password",
    },
  },
  // 🛑 NO "Dear {first_name},", as on "Mailing list: confirm sign-up": the
  // address is whatever the member typed, so a greeting would let any account
  // put the name it chose into an email from the Society to anybody.
  "email-change-confirm": {
    name: "New sign-in email: confirm it",
    when: "To the new address, when a member changes the email they sign in with.",
    kind: "action",
    category: "account",
    placeholders: [],
    sample: {},
    defaults: {
      subject: "Confirm your new email address",
      heading: "Confirm your new email address",
      body: `Please confirm you’d like to sign in to the ${ORG_NAME} with this email address.\n\nIf you didn’t ask for this, you can ignore this email. Nothing will change.`,
      ctaLabel: "Confirm my email address",
    },
  },
  "email-changed": {
    name: "New sign-in email: notice to the old address",
    when: "To the old address, when a member’s sign-in email changes.",
    kind: "notice",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "new_email", label: "The new sign-in email" },
      { token: "contact_email", label: "The Society’s contact address" },
    ],
    sample: { first_name: "Jane", new_email: "jane.hollis@example.org", contact_email: `info@${ORG_DOMAIN}` },
    defaults: {
      subject: "Your sign-in email has changed",
      heading: "Your sign-in email has changed",
      body: `Dear {first_name},\n\nYou now sign in to the ${ORG_NAME} with **{new_email}**.\n\nIf you didn’t ask for this change, please email {contact_email} and we’ll put it right.`,
    },
  },
  "address-confirm": {
    name: "Email address changed by staff: confirm it",
    when: "To the new address, when staff change the email address on somebody’s record.",
    kind: "action",
    category: "account",
    placeholders: [{ token: "first_name", label: "Their first name" }],
    sample: { first_name: "Jane" },
    defaults: {
      subject: "Confirm your email address",
      heading: "Confirm your email address",
      body: `Dear {first_name},\n\nThe email address the ${ORG_NAME} holds for you is now this one. Please confirm it’s yours. **The link works for ${linkLifetime("confirm-address")}.**\n\nIf you weren’t expecting this, you can safely ignore this email.`,
      ctaLabel: "Confirm my email address",
    },
  },
  "mailing-list-confirm": {
    name: "Mailing list: confirm sign-up",
    when: "To someone who signs up to the mailing list, asking them to confirm.",
    kind: "action",
    category: "account",
    // No "Dear {first_name}," on purpose: the name is whatever was typed into a
    // public form, and greeting it would let anybody put their own words into
    // an email from the Society to any address.
    placeholders: [],
    sample: {},
    defaults: {
      subject: "Please confirm your sign-up",
      heading: "Confirm your sign-up",
      body: `Please confirm you’d like occasional news from the ${ORG_NAME}.\n\nIf you didn’t sign up, you can ignore this email. Nothing will change.`,
      ctaLabel: "Confirm my sign-up",
    },
  },
  "purchase-access": {
    name: "Journal purchase access link",
    when: "To a guest who buys a journal article or issue and has no password or live password link, and to a buyer whose archived record it can restore.",
    kind: "action",
    category: "journal",
    // 🛑 ONE OF THE TWO EMAILS WITH NO "Dear {first_name},", and not an
    // oversight: this is GUEST checkout, so all Harbour holds is the address
    // they paid with. A salutation would have to invent a name or greet an
    // email address.
    placeholders: [],
    sample: {},
    defaults: {
      subject: `Access your purchase from ${JOURNAL_TITLE}`,
      heading: `Your purchase from ${JOURNAL_TITLE}`,
      body: "Thank you for your purchase. You can keep reading in the browser you paid in right away.\n\nTo read your purchase any time, on any device, set a password for your account. It takes a few seconds and uses the email address you paid with.",
      ctaLabel: "Set a password",
    },
  },
  "recording-access": {
    name: "Event recording access link",
    when: "To a buyer of an event recording whose archived record it can restore.",
    kind: "action",
    category: "events",
    placeholders: [{ token: "event_title", label: "Event title" }],
    sample: { event_title: "Existential Perspectives on Anxiety" },
    defaults: {
      subject: "Access your recording of {event_title}",
      heading: "Your recording of {event_title}",
      body: "Thank you for your purchase.\n\nTo watch your recording any time, on any device, set a password for your account. It takes a few seconds and uses the email address you paid with.",
      ctaLabel: "Set a password",
    },
  },
  // ── The journal's calls for contributions ──────────────────────────────────
  //
  // 🛑 THESE TWO BECOME A CAMPAIGN, NOT A TRANSACTIONAL SEND. See the note in
  // SYSTEM_EMAIL_KEYS above. `details` is deliberately unset on both: the facts
  // panel is a transactional-email device, and the deadline belongs in the
  // sentence a contributor reads, not in a key/value row above it.
  //
  // 🛑 AND THE SIGN-OFF IS IN THE BODY RATHER THAN A PLACEHOLDER. There is no
  // "who edits the journal" setting in Harbour and inventing one to hold a name
  // that changes every few years is a worse answer than a line the editor types
  // over. The draft is read by a person before it sends, so the name can be
  // theirs; the default says "The Editors" because that is true of a journal
  // edited by members of the Society.
  "journal-call-for-papers": {
    name: "Call for contributions",
    when: "To the members chosen on the issue who get Journal emails, some weeks before its submissions close.",
    kind: "action",
    unsigned: true,
    category: "journal",
    campaignCategory: "journal",
    placeholders: [
      { token: "issue", label: "The issue, as volume.number (e.g. 38.1)" },
      { token: "deadline", label: "The day submissions close (e.g. 30 September 2027)" },
    ],
    sample: { issue: "38.1", deadline: "30 September 2027" },
    defaults: {
      // No "Dear {first_name}," on either of these, and the reason is the path
      // rather than the wording: a campaign's blocks are the same for every
      // recipient, so a salutation here would greet six hundred people by one
      // name. Personalisation belongs to the campaign composer, which is where
      // the editor can add it if they want it.
      subject: `Write for ${JOURNAL_TITLE} {issue}`,
      heading: "Call for contributions",
      body:
        `${JOURNAL_TITLE} {issue} is open for contributions. Submissions close on {deadline}.\n\n` +
        `${JOURNAL_TITLE} publishes papers, case reflections and reviews from members and from others working in the field. Responses to earlier articles are welcome, and so are books you would like to review.\n\n` +
        `The Editors\n${JOURNAL_TITLE}`,
      ctaLabel: "Information for contributors",
    },
  },
  "journal-call-reminder": {
    name: "Contributions reminder",
    when: "To the members chosen on the issue who get Journal emails, nearer the day its submissions close.",
    kind: "action",
    unsigned: true,
    category: "journal",
    campaignCategory: "journal",
    placeholders: [
      { token: "issue", label: "The issue, as volume.number (e.g. 38.1)" },
      { token: "deadline", label: "The day submissions close (e.g. 30 September 2027)" },
    ],
    sample: { issue: "38.1", deadline: "30 September 2027" },
    defaults: {
      subject: `Call for contributions: ${JOURNAL_TITLE} {issue}`,
      heading: "Submissions close on {deadline}",
      body:
        `There is still time to send work for ${JOURNAL_TITLE} {issue}.\n\n` +
        "Papers, case reflections and reviews are all welcome, from members and from others working in the field.\n\n" +
        "If you are working on something and need a little longer, write to us before the deadline rather than after it.\n\n" +
        `The Editors\n${JOURNAL_TITLE}`,
      ctaLabel: "Information for contributors",
    },
  },
  // ── A conference's call for proposals ──────────────────────────────────────
  //
  // 🛑 THE JOURNAL PAIR ABOVE, FOR A CONFERENCE. A
  // campaign, not a transactional send; no `details`; no salutation, because a
  // campaign's words are the same for every recipient. The button goes to the
  // conference's own proposal form, set in code (services/conference-calls.ts).
  "conference-call-for-proposals": {
    name: "Call for proposals",
    when: "To members who get Events emails, some weeks before a conference’s call for proposals closes.",
    kind: "action",
    unsigned: true,
    category: "events",
    subgroup: "conference",
    campaignCategory: "event-reminders",
    placeholders: [
      { token: "event", label: "The conference’s title" },
      { token: "deadline", label: "The last day proposals are taken (e.g. 1 March 2027)" },
    ],
    sample: { event: `${ORG_SHORT_NAME} Annual Conference 2027`, deadline: "1 March 2027" },
    defaults: {
      subject: "Propose a session for {event}",
      heading: "Call for proposals",
      body:
        "{event} is open for proposals. Proposals close on {deadline}.\n\n" +
        "We welcome talks, workshops and posters, from members and from others working in the field.\n\n" +
        `The Conference Organisers\n${ORG_NAME}`,
      ctaLabel: "Propose a session",
    },
  },
  "conference-call-reminder": {
    name: "Proposals reminder",
    when: "To members who get Events emails, nearer the day a conference’s call for proposals closes.",
    kind: "action",
    unsigned: true,
    category: "events",
    subgroup: "conference",
    campaignCategory: "event-reminders",
    placeholders: [
      { token: "event", label: "The conference’s title" },
      { token: "deadline", label: "The last day proposals are taken (e.g. 1 March 2027)" },
    ],
    sample: { event: `${ORG_SHORT_NAME} Annual Conference 2027`, deadline: "1 March 2027" },
    defaults: {
      subject: "Proposals for {event} close on {deadline}",
      heading: "Proposals close on {deadline}",
      body:
        "There is still time to propose a talk, workshop or poster for {event}. Proposals close on {deadline}.\n\n" +
        `The Conference Organisers\n${ORG_NAME}`,
      ctaLabel: "Propose a session",
    },
  },
  "journal-call-ready": {
    name: "Calls scheduled for an issue",
    when: "To staff who asked for it, when an issue’s calls for contributions are scheduled.",
    kind: "action",
    unsigned: true,
    category: "journal",
    placeholders: [
      { token: "issue", label: "The issue, as volume.number (e.g. 38.1)" },
      { token: "deadline", label: "The day submissions close" },
      { token: "what", label: "The calls that were scheduled, and when each goes" },
    ],
    sample: {
      issue: "38.1",
      deadline: "30 September 2027",
      what: "Call for contributions: 8 July 2027 to Active members; Reminder: 16 September 2027 to Active members",
    },
    details: [
      { label: "Issue", value: "{issue}" },
      { label: "Submissions close", value: "{deadline}" },
    ],
    defaults: {
      subject: `Calls for contributions scheduled for ${JOURNAL_TITLE} {issue}`,
      // It says what WILL happen and by when it can be changed, because these
      // send themselves: the reader's decision is whether to leave them alone,
      // and they need the dates to make it. Nothing about how campaigns work —
      // whoever gets this email works in Harbour every day.
      heading: `Scheduled for ${JOURNAL_TITLE} {issue}`,
      body:
        `Submissions for ${JOURNAL_TITLE} {issue} close on {deadline}, so these are now scheduled to go out:\n\n` +
        "{what}\n\n" +
        "You do not need to do anything: they send on their own. Open the issue to change the wording, move a date, or call one off.",
      ctaLabel: "Open the issue",
    },
  },
  "supervision-confirm": {
    name: "Supervision confirmation request",
    when: "To the supervisor a member names on their UKCP renewal, asking them to confirm.",
    kind: "action",
    category: "ukcp",
    placeholders: [
      { token: "supervisor_name", label: "Supervisor’s name" },
      { token: "member_name", label: "The member who listed them" },
    ],
    sample: { supervisor_name: "Dr Alex Rivera", member_name: "Helena Strand" },
    defaults: {
      subject: `Please confirm a supervision arrangement for the ${ORG_SHORT_NAME}`,
      heading: "Confirm a supervision arrangement",
      body: `Dear {supervisor_name},\n\n{member_name}, a member of the ${ORG_NAME}, has listed you as a supervisor for their UKCP registration. Please confirm the arrangement using the button below.\n\nThe link is single-use and expires in 30 days. If you weren’t expecting this, you can safely ignore this email.`,
      ctaLabel: "Confirm the arrangement",
    },
  },
  // The monthly link-check notice. Save-time validation catches a mistyped
  // address, not one that was right once and has stopped resolving, which is
  // the one a person looking for a therapist clicks. See
  // services/website-check.ts, and lib/website-check.ts for why a site that
  // merely refuses OUR request never reaches this email.
  "api-key-alert": {
    name: "API key alert",
    when: "To an API key’s owner when the key needs their approval or hits a limit, and to whoever scheduled an email that did not go.",
    kind: "action",
    unsigned: true,
    category: "account",
    placeholders: [
      { token: "owner", label: "Who the key belongs to" },
      { token: "key_name", label: "The key’s name" },
      { token: "what", label: "What happened" },
      { token: "next", label: "What to do about it" },
      { token: "button", label: "The button: Allow or refuse for a held request, Open AI agent access otherwise" },
    ],
    sample: {
      owner: "Jane Smith",
      key_name: "Claude on my laptop",
      what: "Held until you allow it: asked to cancel an event, refunding and emailing everyone booked: Annual Conference, Sat 14 Nov 2026.",
      next: "It waits for you to allow or refuse on your account page. If you didn’t mean it, pause the key there.",
      button: "Allow or refuse",
    },
    details: [
      { label: "Key", value: "{key_name}" },
      { label: "Belongs to", value: "{owner}" },
    ],
    defaults: {
      subject: "API key alert: {key_name} ({owner})",
      heading: "An API key needs a look",
      body: "{what}\n\n{next}",
      ctaLabel: "{button}",
    },
  },
  // To every superadmin, from the audit trail's own write
  // (services/staff-change-notice.ts): a staff role granted or changed, a staff
  // member's two-factor reset or password replaced, a database or people export.
  // The sentence names who did what to whom; it never carries a secret or any
  // exported data.
  "staff-change-notice": {
    name: "Staff change notice",
    fixedWording: true,
    when: "To every superadmin when staff access changes (a role, a password, two-factor, a sign-in email, an erased or merged staff record) or people’s details are exported.",
    kind: "action",
    unsigned: true,
    category: "account",
    placeholders: [
      { token: "headline", label: "What kind of change, in a few words" },
      { token: "what", label: "Who did what to whom" },
      { token: "when", label: "When it happened" },
    ],
    sample: {
      headline: "Staff role changed",
      what: "Jane Smith changed the roles of Alex Jones: from Member to Events admin.",
      when: "Tue 8 Dec 2026, 10:42",
    },
    details: [],
    defaults: {
      subject: "{headline}",
      heading: "{headline}",
      body: "{what}\n\n{when}",
      ctaLabel: "Open the activity log",
    },
  },
  "merge-mandate-office": {
    fixedWording: true,
    name: "Old Stripe subscription needs review",
    when: "To the membership office when automatic cancellation of an old Stripe subscription after a merge has exhausted its retries.",
    kind: "action",
    unsigned: true,
    category: "account",
    placeholders: [],
    sample: {},
    details: [],
    defaults: {
      subject: "An old subscription needs review",
      heading: "An old subscription needs review",
      body: "Harbour could not cancel an old Stripe subscription after merging duplicate records. Please sign in to Harbour to review it and report the outcome.",
      ctaLabel: "Open notifications",
    },
  },
  "payment-held-office": {
    fixedWording: true,
    name: "Held Stripe payment",
    when: "To the membership office when Harbour refuses to settle a Stripe payment that needs reconciliation.",
    kind: "action",
    unsigned: true,
    category: "account",
    placeholders: [],
    sample: {},
    details: [],
    defaults: {
      subject: "A payment needs review",
      heading: "A payment needs review",
      body: "Please sign in to Harbour to review a payment.",
      ctaLabel: "Open notifications",
    },
  },
  "website-unreachable": {
    name: "Website address not answering",
    when: "To a member in Find a Therapist whose website address has stopped working.",
    kind: "action",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "website", label: "The address that isn’t answering" },
    ],
    sample: { first_name: "Jane", website: "https://therapy.example.org" },
    details: [{ label: "Website", value: "{website}" }],
    defaults: {
      subject: `The website on your ${ORG_SHORT_NAME} listing isn’t answering`,
      heading: "Your website address isn’t answering",
      // The last line is a caveat, not reassurance: a site can serve people
      // perfectly and still fail an automated request, and a member who checks
      // and finds it working needs to be told that is a known answer rather
      // than left wondering which of us is wrong.
      body:
        "Dear {first_name},\n\n" +
        "We check the website addresses on Find a therapist listings once a month. The address above hasn’t answered the last two.\n\n" +
        "That is the link someone looking for a therapist clicks. If it has changed, you can put the new one on your profile.\n\n" +
        "If it opens fine for you, you can ignore this.",
      ctaLabel: "Update my website address",
    },
  },
  // The cut-over email: one message to every active member inherited from
  // WordPress, and the only one. Confirming where they practise is the welcome
  // flow's Find a therapist step.
  "member-welcome": {
    name: "Welcome to the new platform",
    when: "Once, when we move to the new site, to every current member, with a link to set their password.",
    kind: "action",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "article_count", label: "Articles in the journal archive (counted at send)" },
      { token: "issue_count", label: "Issues in the journal archive (counted at send)" },
      { token: "welcome_address", label: "Address of this site’s welcome page" },
    ],
    sample: { first_name: "Jane", article_count: "1,423", issue_count: "69", welcome_address: `${ORG_DOMAIN}/welcome` },
    // 🛑 THIS IS THE ANTI-PHISHING HALF AND IT IS NOT DECORATION. An
    // out-of-the-blue "set a password" email is the exact shape of a scam, and
    // "trust us, click the link" teaches the habit that gets somebody caught by
    // the next one. So the box under the button says how to tell, and gives a
    // route that needs no trust in this message at all: type the address in
    // yourself (pages/welcome/index.astro). Code-held like every call-out, so
    // an edit to the prose cannot drop it. the maintainer kept the anti-phishing line in
    // October and asked for the box on 17 Nov.
    callout: welcomeCallout("• We are sending it to every member, about our new site.\n"),
    // Before launch it goes to a few members only, so its first line says so.
    calloutBeforeLaunch: welcomeCallout("• We are sending it to a few members, to try our new site before it opens to everyone.\n"),
    // 🛑 BEFORE LAUNCH ONLY. The green box above the blue one, while the site is
    // the committee's preview (`isBeforeLaunch`, services/stripe-client.ts): the
    // send drops it the moment the live key goes in, so no member ever reads
    // "this is a test" after launch. Code-held like the call-out.
    previewNote: WELCOME_PREVIEW_NOTE,
    // Shown only to someone the welcome will ask to set up two-factor.
    twoFactorNote: WELCOME_TWO_FACTOR_NOTE,
    defaults: {
      subject: MEMBER_WELCOME_EMAIL?.subject ?? `Welcome to the new ${ORG_SHORT_NAME} website`,
      heading: MEMBER_WELCOME_EMAIL?.heading ?? "Your new account",
      body:
        MEMBER_WELCOME_EMAIL?.body ??
        "Dear {first_name},\n\n" +
          "Our website and members’ area are now one site, and your account has come across with your membership and your payment history. Passwords couldn’t come across, so the first step is to set a new one. A few short steps then take you through checking the details we hold and your email preferences.\n\n" +
          "Set up your account to start using it.",
      ctaLabel: "Set up my account",
    },
  },
  "member-welcome-reminder": {
    name: "Reminder to set up an account",
    when: "To a current member who was sent the welcome and has not set up, about 2, 4 and 8 weeks after it. Never once they have set up.",
    kind: "action",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "welcome_address", label: "Address of this site’s welcome page" },
    ],
    sample: { first_name: "Jane", welcome_address: `${ORG_DOMAIN}/welcome` },
    callout: welcomeCallout("• It follows our welcome email about the new site.\n"),
    previewNote: WELCOME_PREVIEW_NOTE,
    twoFactorNote: WELCOME_TWO_FACTOR_NOTE,
    defaults: {
      subject: `Set up your ${ORG_SHORT_NAME} account`,
      heading: "Set up your account",
      body:
        "Dear {first_name},\n\n" +
        "Your account on our new website is ready for you to set up. You choose a password, then a few short steps take you through checking the details we hold.\n\n" +
        "The button below is a new link, so please use this one rather than the link in an earlier email.",
      ctaLabel: "Set up my account",
    },
  },
  // ── The three emails that follow money ─────────────────────────────────────
  //
  // 🛑 THESE EXIST BECAUSE STRIPE'S OWN ARE OFF: every email a member reads is
  // the Society's, so the Dashboard's "Successful payments" and "Refunds"
  // emails are switched off in both accounts (docs/stripe-go-live.md §4). Each
  // is sent ONCE per payment, keyed on the ledger row it is about, from the
  // settlement that records the money (services/payment-emails.ts). A
  // membership charge is `membership-renewed`.
  //
  // A receipt is the FACTS panel; the prose is two sentences. The payee row is
  // filled from lib/org.ts, the same constant the footer prints, so the number
  // on a receipt is the number under it.
  "donation-receipt": {
    name: "Donation receipt",
    when: "To someone who gives a gift, unless it came with a paid booking.",
    kind: "notice",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Donor’s first name" },
      { token: "fund", label: "The fund given to" },
      { token: "amount", label: "Amount given" },
      { token: "date", label: "Date paid" },
      { token: "gift_aid", label: "The Gift Aid line, where the donor declared it (the row is left out otherwise)" },
      { token: "charity", label: "The Society’s name and charity number (filled automatically)" },
    ],
    sample: {
      first_name: "Jane",
      fund: `${BURSARY_NAME} Fund`,
      amount: "£25",
      date: "6 September 2026",
      gift_aid: "Declared. We can reclaim £6.25 from HMRC at no cost to you.",
      charity: ORG_RECEIPT_LINE,
    },
    details: [
      { label: "Gift to", value: "{fund}" },
      { label: "Amount", value: "{amount}" },
      { label: "Date", value: "{date}" },
      { label: "Gift Aid", value: "{gift_aid}" },
      { label: "Received by", value: "{charity}" },
    ],
    defaults: {
      subject: `Thank you for your gift to the ${ORG_SHORT_NAME}`,
      heading: "Thank you for your gift",
      body: "Dear {first_name},\n\nThank you. Your gift has been received, and this email is your receipt for it.",
    },
  },
  "purchase-receipt": {
    name: "Payment receipt",
    when: "To the buyer when a journal purchase or a UKCP registration fee is paid.",
    kind: "notice",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Payer’s first name" },
      { token: "item", label: "What was paid for" },
      { token: "amount", label: "Amount paid" },
      { token: "date", label: "Date paid" },
      { token: "charity", label: "The Society’s name and charity number (filled automatically)" },
      { token: "how_to_read", label: "How to read a journal purchase (filled automatically; the row is left out for a fee)" },
    ],
    sample: { first_name: "Jane", item: "Journal article: Freedom and Its Limits", amount: "£6", date: "6 September 2026", charity: ORG_RECEIPT_LINE, how_to_read: "Sign in to your account." },
    details: [
      { label: "For", value: "{item}" },
      { label: "Amount", value: "{amount}" },
      { label: "Date", value: "{date}" },
      { label: "Paid to", value: "{charity}" },
      { label: "To read", value: "{how_to_read}" },
    ],
    defaults: {
      subject: `Your receipt from the ${ORG_SHORT_NAME}`,
      heading: "Your receipt",
      body: "Dear {first_name},\n\nThank you for your payment. This email is your receipt for it.",
      // Only a buyer who can sign in gets the button (services/payment-emails.ts).
      ctaLabel: "Read it",
    },
  },
  "payment-refunded": {
    name: "Payment refunded",
    when: "To the payer when we refund a payment, unless a cancellation email already says so.",
    kind: "notice",
    category: "account",
    placeholders: [
      { token: "first_name", label: "Payer’s first name" },
      { token: "amount", label: "Amount refunded" },
      { token: "item", label: "What the payment was for" },
      { token: "date", label: "Date refunded" },
    ],
    sample: { first_name: "Jane", amount: "£45", item: "Booking for Existential Perspectives on Anxiety", date: "6 September 2026" },
    details: [
      { label: "Refunded", value: "{amount}" },
      { label: "For", value: "{item}" },
      { label: "Date", value: "{date}" },
    ],
    defaults: {
      subject: "We’ve refunded {amount}",
      heading: "Your refund",
      // The same sentence `booking-cancelled` and `event-cancelled` fill into
      // their {refund} line (services/events.ts refundLine), so a member who
      // has had both reads one voice.
      body: "Dear {first_name},\n\nWe’ve refunded the payment above. It goes back to the card you paid with, and usually appears within 5 to 10 working days.",
    },
  },
  "cpd-certificate": {
    name: "CPD certificate issued",
    when: "To an attendee when staff issue their CPD certificate.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "hours", label: "CPD hours (e.g. 5 hours)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", hours: "5 hours" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
      { label: "CPD", value: "{hours}" },
    ],
    defaults: {
      subject: "Your CPD certificate for {event_title}",
      heading: "Your Certificate of Attendance is ready",
      body: "Dear {first_name},\n\nThank you for attending {event_title}. Your Certificate of Attendance, worth {hours} of CPD, is ready to download from your account.",
      ctaLabel: "Download your certificate",
    },
  },
  "event-feedback": {
    name: "Event feedback request",
    when: "After an event, to everyone booked who was not marked absent, asking for their feedback.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "closing_date", label: "Last day for feedback" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", closing_date: "Sunday 23 May" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
    ],
    defaults: {
      subject: "How was {event_title}?",
      heading: "How was the event?",
      body: "Dear {first_name},\n\nThank you for coming to {event_title}. We’d be grateful for your feedback: it helps us plan the events that follow.\n\nFeedback closes on {closing_date}.",
      ctaLabel: "Give feedback",
    },
  },
  "event-feedback-reminder": {
    name: "Event feedback reminder",
    when: "Two days before an event’s feedback closes, to those who have not answered.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "closing_date", label: "Last day for feedback" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", closing_date: "Sunday 23 May" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
    ],
    defaults: {
      subject: "Feedback on {event_title} closes soon",
      heading: "There’s still time to give feedback",
      body: "Dear {first_name},\n\nWe’d still be glad to hear how {event_title} went for you. Feedback closes on {closing_date}.",
      ctaLabel: "Give feedback",
    },
  },
  "event-feedback-report": {
    name: "Event feedback report, to the hosts",
    when: "The day after an event’s feedback closes, to its hosts (or the Events admins if it has none), with the results.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Host’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "closed_on", label: "Day feedback closed" },
      { token: "answered", label: "How many answered" },
      { token: "eligible", label: "How many could answer" },
    ],
    sample: { first_name: "Ben", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", closed_on: "23 May", answered: "18", eligible: "42" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
      { label: "Answered", value: "{answered} of {eligible}" },
    ],
    defaults: {
      subject: "Feedback report: {event_title}",
      heading: "Feedback on {event_title}",
      body: "Dear {first_name},\n\nFeedback on {event_title} closed on {closed_on}. The report is attached.",
      ctaLabel: "See the results in Harbour",
    },
  },
  "event-speaker-briefing": {
    name: "Event details, to speakers and hosts",
    when: "To each speaker and host when the event is published, or when they are added to an event that is already published, with the details and the joining link.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Their first name" },
      { token: "role_line", label: "Speaking at or hosting" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "When it starts" },
      { token: "event_where", label: "Venue, or Online" },
      { token: "join_url", label: "Joining link (empty for an in-person event)" },
      { token: "cta_label", label: "Button: Join online, or View event details" },
    ],
    sample: { first_name: "Sam", role_line: "speaking at", event_title: "Existential Perspectives on Anxiety", event_date: "Saturday 15 May 2027, 10:00 to 16:00", event_where: "Online", join_url: "https://example.zoom.us/j/000000000", cta_label: "Join online" },
    details: [
      { label: "When", value: "{event_date}" },
      { label: "Where", value: "{event_where}" },
      { label: "Joining link", value: "{join_url}" },
    ],
    defaults: {
      subject: "Details for {event_title}",
      heading: "{event_title}",
      body: "Dear {first_name},\n\nThank you for {role_line} this event.",
      ctaLabel: "{cta_label}",
    },
  },
  "event-speaker-day-before": {
    name: "Event tomorrow, to speakers and hosts",
    when: "To each speaker and host about 24 hours before an event starts, with the joining link and the names of those who have booked.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Their first name" },
      { token: "role_line", label: "Speaking at or hosting" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "When it starts" },
      { token: "event_where", label: "Venue, or Online" },
      { token: "join_url", label: "Joining link (empty for an in-person event)" },
      { token: "booked", label: "Names of those booked (empty if nobody has)" },
      { token: "cta_label", label: "Button: Join online, or View event details" },
    ],
    sample: {
      first_name: "Sam",
      role_line: "speaking at",
      event_title: "Existential Perspectives on Anxiety",
      event_date: "Saturday 15 May 2027, 10:00 to 16:00",
      event_where: "Online",
      join_url: "https://example.zoom.us/j/000000000",
      booked: "Ada Aitken, Bo Bell, Chandra Coyle, Dee Dunmore",
      cta_label: "Join online",
    },
    details: [
      { label: "When", value: "{event_date}" },
      { label: "Where", value: "{event_where}" },
      { label: "Joining link", value: "{join_url}" },
      { label: "Booked", value: "{booked}" },
    ],
    defaults: {
      subject: "Tomorrow: {event_title}",
      heading: "{event_title} is tomorrow",
      body: "Dear {first_name},\n\nThank you for {role_line} tomorrow’s event.",
      ctaLabel: "{cta_label}",
    },
  },
  "cpd-certificate-link": {
    name: "CPD certificate issued, to a guest",
    when: "To an attendee with no account when staff issue their CPD certificate.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "hours", label: "CPD hours (e.g. 5 hours)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", hours: "5 hours" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
      { label: "CPD", value: "{hours}" },
    ],
    defaults: {
      subject: "Your CPD certificate for {event_title}",
      heading: "Your Certificate of Attendance is ready",
      body: "Dear {first_name},\n\nThank you for attending {event_title}. Your Certificate of Attendance, worth {hours} of CPD, is ready to download.",
      ctaLabel: "Download your certificate",
    },
  },
  // 🛑 THE ANSWERS ARE THE POINT, FOR A MEMBER. Somebody who has just spent an
  // evening on a proposal wants to know it arrived and to keep what they wrote,
  // so the receipt lists every answer as it was stored (form_answers, snapshots
  // and all) rather than saying "we got it". The words around the list are the
  // office's to reword; the list is not.
  //
  // A GUEST from an address that is nobody's gets "Proposal received, from a
  // guest" instead, which carries none of it: the form is public and the address
  // is typed, so a copy would let anybody send their own words from the Society
  // to any address.
  "proposal-received": {
    name: "Proposal received",
    when: "To a member who proposes a conference session.",
    kind: "notice",
    category: "events",
    subgroup: "conference",
    placeholders: [
      { token: "first_name", label: "Proposer’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "session_title", label: "Session title" },
      { token: "session_kind", label: "Talk, workshop or poster" },
    ],
    sample: { first_name: "Ruth", event_title: `${ORG_SHORT_NAME} Annual Conference 2027`, session_title: "The silence between us", session_kind: "Workshop" },
    sampleAnswers: [
      { label: "Summary", value: "Silence is often read as resistance. This workshop reads it as a conversation of its own, with its own balance of power." },
      { label: "How many presenters?", value: "Just me" },
      { label: `Have you spoken at an ${ORG_SHORT_NAME} conference before?`, value: "No" },
      {
        label: "Programme biography, 150 to 200 words",
        value: "Ruth Akintola is an existential psychotherapist in private practice in Leeds and a supervisor at a university counselling service. Her doctoral research looked at silence in the consulting room.",
      },
      { label: "How did you hear about this year’s conference?", value: `${ORG_SHORT_NAME} mailing, A colleague or friend` },
      { label: "Ideal format", value: "45 minutes" },
      { label: "Supporting paper", value: "silence-and-power.pdf" },
      { label: "Do you consent to being photographed and filmed on the day?", value: "Yes" },
    ],
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Session title", value: "{session_title}" },
      { label: "Session kind", value: "{session_kind}" },
    ],
    defaults: {
      subject: "Your proposal for {event_title}",
      heading: "Thank you for your proposal",
      body: "Dear {first_name},\n\nHere is a copy of your proposal.",
    },
  },
  // 🛑 THE ONLY PLACE A GUEST LEARNS THE ADDRESS HAS A MEMBERSHIP IS THAT
  // ADDRESS'S OWN INBOX. The form, the confirmation, the errors and the timing
  // are identical for everybody (the send is queued, so even the response time
  // cannot tell); this email is where the difference lives, because whoever
  // reads it owns the address. The button carries a single-use link, and it
  // attaches the proposal only for somebody signed in as that member.
  "proposal-received-claim": {
    name: "Proposal received, from a member’s address",
    when: "To someone who proposes a session without signing in, from a member’s address.",
    kind: "action",
    category: "events",
    subgroup: "conference",
    placeholders: [
      { token: "first_name", label: "Proposer’s first name, as typed" },
      { token: "event_title", label: "Event title" },
      { token: "session_title", label: "Session title" },
      { token: "session_kind", label: "Talk, workshop or poster" },
    ],
    sample: { first_name: "Ruth", event_title: `${ORG_SHORT_NAME} Annual Conference 2027`, session_title: "The silence between us", session_kind: "Workshop" },
    sampleAnswers: [
      { label: "Summary", value: "Silence is often read as resistance. This workshop reads it as a conversation of its own, with its own balance of power." },
      { label: "How many presenters?", value: "Just me" },
      { label: "Ideal format", value: "45 minutes" },
    ],
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Session title", value: "{session_title}" },
      { label: "Session kind", value: "{session_kind}" },
    ],
    defaults: {
      subject: "Your proposal for {event_title}",
      heading: "Thank you for your proposal",
      body: "Dear {first_name},\n\nHere is a copy of your proposal.",
      ctaLabel: "Add this proposal to my membership",
    },
  },
  "proposal-received-guest": {
    name: "Proposal received, from a guest",
    when: "To a guest who proposes a conference session.",
    kind: "notice",
    category: "events",
    subgroup: "conference",
    // No name and no answers: everything else in a guest's proposal is typed
    // into a public form, the address included.
    placeholders: [{ token: "event_title", label: "Event title" }],
    sample: { event_title: `${ORG_SHORT_NAME} Annual Conference 2027` },
    defaults: {
      subject: "Your proposal for {event_title}",
      heading: "Thank you for your proposal",
      body: "We’ve received your proposal for {event_title}.",
    },
  },
  // 🛑 THE NOTE IS THE EMAIL, as it is in "Application declined": the reviewer
  // writes it for this proposer, and the prose around it only says which way
  // the decision went. A decision changed later sends the other one of these;
  // one queued and overtaken before it went is not sent (services/event-proposals.ts).
  "proposal-accepted": {
    name: "Proposal accepted",
    when: "To the proposer when their proposal is accepted, with the reviewer’s note.",
    kind: "notice",
    category: "events",
    subgroup: "conference",
    placeholders: [
      { token: "first_name", label: "Proposer’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "session_title", label: "Session title" },
      { token: "session_kind", label: "Talk, workshop or poster" },
      { token: "note", label: "The reviewer’s note (written per proposal)" },
    ],
    sample: {
      first_name: "Ruth",
      event_title: `${ORG_SHORT_NAME} Annual Conference 2027`,
      session_title: "The silence between us",
      session_kind: "Workshop",
      note: "We have put your workshop on the Saturday afternoon. We will write in March with the room and timings.",
    },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Session title", value: "{session_title}" },
      { label: "Session kind", value: "{session_kind}" },
    ],
    defaults: {
      subject: "Your proposal for {event_title} has been accepted",
      heading: "Your proposal has been accepted",
      body: "Dear {first_name},\n\nThank you for your proposal. We are pleased to accept it.\n\n{note}",
    },
  },
  "proposal-declined": {
    name: "Proposal declined",
    when: "To the proposer when their proposal is declined, with the reviewer’s note.",
    kind: "notice",
    category: "events",
    subgroup: "conference",
    placeholders: [
      { token: "first_name", label: "Proposer’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "session_title", label: "Session title" },
      { token: "session_kind", label: "Talk, workshop or poster" },
      { token: "note", label: "The reviewer’s note (written per proposal)" },
    ],
    sample: {
      first_name: "Tom",
      event_title: `${ORG_SHORT_NAME} Annual Conference 2027`,
      session_title: "Freedom after Sartre",
      session_kind: "Talk",
      note: "We had many more proposals than places this year, and three on Sartre. We hope you will propose again.",
    },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Session title", value: "{session_title}" },
      { label: "Session kind", value: "{session_kind}" },
    ],
    defaults: {
      subject: "Your proposal for {event_title}",
      heading: "About your proposal",
      body: "Dear {first_name},\n\nThank you for your proposal. We are sorry that we cannot include it this time.\n\n{note}",
    },
  },
  // 🛑 NOT "YOU'RE BOOKED" TWICE. The attend reminder the day before stays a
  // reminder: it re-sends the joining details and nothing else. This is the
  // confirmation, sent once, when the place becomes real: on the spot for a
  // free place, and when the payment settles for a paid one, so a booking
  // Stripe refuses (services/events.ts releaseUnpaidBooking) never gets one.
  "booking-confirmed": {
    name: "Event booking confirmed",
    when: "To the booker once their event place is booked, and paid for if it costs.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_when", label: "Date and time" },
      { token: "where", label: "The venue, or Online" },
      { token: "joining_link", label: "The joining link of an online event (the row is left out when there is none)" },
      { token: "tickets", label: "The places booked (e.g. 2 × Member)" },
      { token: "paid", label: "What was paid, including any gift added (filled automatically)" },
      { token: "terms", label: "The event’s refund rule for a paid place and the don’t-share line for a personal joining link (filled automatically)" },
    ],
    sample: {
      first_name: "Jane",
      event_title: "Existential Perspectives on Anxiety",
      event_when: "Sat 15 May 2027, 10:00\u00a0–\u00a016:00\u00a0BST",
      where: "Online",
      joining_link: "https://example.zoom.us/j/000000000",
      tickets: "1 × Member",
      paid: "£60",
      terms: bookingTerms({ paid: true, personalLink: true, startsAt: new Date("2027-05-15T09:00:00Z"), refundPolicy: "until_7_days", now: new Date("2027-04-01T09:00:00Z"), selfCancel: true }),
    },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "When", value: "{event_when}" },
      { label: "Where", value: "{where}" },
      { label: "Joining link", value: "{joining_link}" },
      { label: "Places", value: "{tickets}" },
      { label: "Paid", value: "{paid}" },
    ],
    defaults: {
      subject: "Your place at {event_title}",
      heading: "Your place is booked",
      // 🛑 THE BODY SAYS NOTHING ABOUT AN ACCOUNT. A guest who booked with a
      // name and an address has no login, and an account sentence sends them
      // to a sign-in they cannot use. The button is the account's, and only a
      // booker who can sign in gets it (services/payment-emails.ts).
      body: "Dear {first_name},\n\nThank you for booking. The details are above.\n\n{terms}",
      ctaLabel: "Go to your account",
    },
  },
  // The confirmation for a bought recording (services/event-recording-sales.ts):
  // no date, place or joining link, because a recording has none.
  "recording-booked": {
    name: "Event recording bought",
    when: "To the buyer once an event recording is paid for.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Buyer’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "paid", label: "What was paid (filled automatically)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", paid: "£10" },
    details: [
      { label: "Recording of", value: "{event_title}" },
      { label: "Paid", value: "{paid}" },
    ],
    defaults: {
      subject: "Your recording of {event_title}",
      heading: "The recording is yours",
      body: "Dear {first_name},\n\nThank you.",
      ctaLabel: "Watch the recording",
    },
  },
  "booking-cancelled": {
    name: "Event booking cancelled",
    when: "To someone whose booking is cancelled, by staff or by them from their account.",
    kind: "notice",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "note", label: "Staff note about the cancellation, or that they cancelled it from their account" },
      { token: "refund", label: "What happened to their payment (filled automatically)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", note: "You asked us to cancel this booking.", refund: "We’ve refunded your payment. It goes back to the card you paid with, and usually appears within 5 to 10 working days." },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
    ],
    defaults: {
      subject: "Your booking for {event_title} has been cancelled",
      heading: "Your booking has been cancelled",
      body: "Dear {first_name},\n\nWe’ve cancelled your place at the event above.\n\n{note}\n\n{refund}\n\nIf this wasn’t what you expected, please get in touch and we’ll put it right.",
    },
  },
  "booking-cancelled-own": {
    name: "Event booking cancelled by the member",
    when: "To a member who cancels their own place from their account.",
    kind: "notice",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "refund", label: "What happened to their payment (filled automatically)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", refund: "We’ve refunded your payment. It goes back to the card you paid with, and usually appears within 5 to 10 working days." },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Date", value: "{event_date}" },
    ],
    defaults: {
      subject: "You’ve cancelled your place at {event_title}",
      heading: "Your booking has been cancelled",
      body: "Dear {first_name},\n\nYou’ve cancelled your place at the event above.\n\n{refund}\n\nIf you didn’t mean to, please get in touch and we’ll put it right.",
    },
  },
  "event-cancelled": {
    name: "Event cancelled",
    when: "To everyone booked when we cancel an event.",
    kind: "notice",
    unsigned: true,
    category: "events",
    placeholders: [
      { token: "first_name", label: "Attendee’s first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_date", label: "Event date" },
      { token: "note", label: "The reason given for the cancellation" },
      { token: "refund", label: "What happened to their payment (filled automatically)" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_date: "15 May 2027", note: "The facilitator is unwell and we’d rather reschedule than run it without them.", refund: "We’ve refunded your payment. It goes back to the card you paid with, and usually appears within 5 to 10 working days." },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "Was due", value: "{event_date}" },
    ],
    defaults: {
      subject: "Cancelled: {event_title}",
      heading: "This event has been cancelled",
      body: `Dear {first_name},\n\nWe’re sorry to say the event above will no longer take place.\n\n{note}\n\nYour booking has been cancelled, so there’s nothing you need to do. {refund}\n\nWith apologies for the disruption,\nThe ${ORG_SHORT_NAME}`,
    },
  },
  // 🛑 NOT HELD FOR THEM, AND THE EMAIL SAYS SO: whoever books first gets it.
  // The place is on sale to everyone the moment it comes back; this tells
  // everybody who asked to hear. Not a waiting list.
  "waiting-list-place": {
    name: "A place is available",
    when: "To those waiting for a place when one comes free on a full event.",
    kind: "action",
    category: "events",
    placeholders: [
      { token: "first_name", label: "Their first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_when", label: "Date and time" },
      { token: "where", label: "The venue, or Online" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_when: "Sat 15 May 2027, 10:00\u00a0–\u00a016:00\u00a0BST", where: "Online" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "When", value: "{event_when}" },
      { label: "Where", value: "{where}" },
    ],
    defaults: {
      // A courtesy notice, and unmistakably not a reservation.
      subject: "A place is available at {event_title}",
      heading: "A place is available",
      body: "Dear {first_name},\n\nA place has become available at the event above and is now open for booking. It isn’t held for you: whoever books first gets it.",
      // "a", not "your": no place is theirs until they book it.
      ctaLabel: "Book a place",
    },
  },
  // ONE email per abandoned booking, and only with consent: nobody asked for
  // it, so it is marketing, gated on the Events category like the reminder to
  // book (`consentCategory`).
  "booking-hold-expired": {
    name: "Booking not paid for",
    when: "To someone who started a paid booking and did not pay within 30 minutes, if they get Events emails.",
    kind: "action",
    category: "events",
    consentCategory: "event-reminders",
    placeholders: [
      { token: "first_name", label: "Their first name" },
      { token: "event_title", label: "Event title" },
      { token: "event_when", label: "Date and time" },
      { token: "where", label: "The venue, or Online" },
    ],
    sample: { first_name: "Jane", event_title: "Existential Perspectives on Anxiety", event_when: "Sat 15 May 2027, 10:00\u00a0–\u00a016:00\u00a0BST", where: "Online" },
    details: [
      { label: "Event", value: "{event_title}" },
      { label: "When", value: "{event_when}" },
      { label: "Where", value: "{where}" },
    ],
    defaults: {
      subject: "Still want to come to {event_title}?",
      heading: "Your place wasn’t booked",
      body: "Dear {first_name},\n\nYou started booking a place at the event above, but the payment wasn’t finished, so the place was released.\n\nIf you’d still like to come, you can book again.",
      ctaLabel: "Book again",
    },
  },
  "payment-failed": {
    name: "Membership payment failed",
    when: "To a member when their renewal payment fails.",
    kind: "action",
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }],
    sample: { first_name: "Jane" },
    // 🛑 NO DATE, BECAUSE NONE IS CERTAIN WHEN THIS IS SENT. Stripe retries on
    // its own schedule (the Dashboard's, docs/stripe-go-live.md §4), and when
    // the last retry fails it cancels the subscription: `cancel_membership`
    // (services/stripe.ts) ends the membership that day. Failing that, the
    // lapse job ends it at the period's end plus the grace period. Harbour
    // knows neither date on the first failure, so the row says only what is
    // true then: the errand, and that the membership is still active.
    status: { strong: "Please update your card.", rest: "Your membership is still active." },
    defaults: {
      subject: `Action needed: update your ${ORG_SHORT_NAME} payment card`,
      heading: `Your ${ORG_SHORT_NAME} membership payment didn’t go through`,
      body: "Dear {first_name},\n\nWe couldn’t take your membership payment. That’s usually an expired or changed card. We’ll try the payment again, and if it still can’t be taken, your membership will end.",
      ctaLabel: "Update your card",
    },
  },
  "membership-card-expiring": {
    name: "Payment card expiring",
    when: "To a member about a month before the card their membership renews on expires.",
    kind: "action",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "card", label: "The saved card (e.g. Visa ending 4242)" },
      { token: "expiry", label: "When the card runs out (e.g. October 2027)" },
      { token: "date", label: "Next renewal date" },
    ],
    sample: { first_name: "Jane", card: "Visa ending 4242", expiry: "October 2027", date: "14 August 2028" },
    details: [
      { label: "Card", value: "{card}" },
      { label: "Expires", value: "{expiry}" },
      { label: "Next renewal", value: "{date}" },
    ],
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} payment card expires in {expiry}`,
      heading: "Your payment card is about to expire",
      // 🛑 IT DOES NOT SAY THE RENEWAL WILL FAIL, because it often will not.
      // The notice fires on the CARD's date, and a renewal falling before that
      // date goes through on the old card perfectly well — it is the one after
      // that has nothing to collect on. Promising a failure that does not come
      // is how a member learns to ignore this email; stating the two dates and
      // leaving them beside each other says everything without claiming
      // anything.
      //
      // 🛑 AND IT DOES NOT EXPLAIN CARDS (docs/copy-style.md): the member knows
      // what an expiry date is.
      body: "Dear {first_name},\n\nThe card we hold for your membership runs out at the end of **{expiry}**. Add a replacement from your account and your membership carries on without a break.",
      ctaLabel: "Update your card",
    },
  },
  "membership-confirm-renewal": {
    name: "Renewal needs confirming",
    when: "To a member whose bank wants them to approve their renewal payment.",
    kind: "action",
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }],
    sample: { first_name: "Jane" },
    defaults: {
      // 🛑 IT DOES NOT SAY "FAILED", AND THAT IS THE WHOLE EMAIL. Nothing has
      // gone wrong with the card — the bank is asking the member to confirm the
      // payment, once, and then it goes through. Telling somebody their payment
      // failed when it has not sends them to change a card that works, which is
      // the errand the "Membership payment failed" email above is for.
      subject: "Your renewal needs a quick confirmation",
      heading: "Your renewal needs a quick confirmation",
      // The button goes to Stripe's own page, so the sentence says whose page it
      // is: a member who follows a link from the Society and lands on a domain they
      // do not recognise, being asked about a card, is a member who closes the
      // tab. Naming it first is what makes the link followable.
      body: "Dear {first_name},\n\nYour bank has asked you to confirm this year’s membership payment before it goes through. Nothing is wrong with your card.\n\nThe button below opens the payment page our payment provider, Stripe, hosts for us. Confirming there takes a moment and finishes your renewal.\n\nYour membership continues in the meantime.",
      ctaLabel: "Confirm your renewal",
    },
  },
  "membership-verify-email": {
    name: "Free first year: Confirm your email address",
    subgroup: "free-year",
    when: "To someone applying for a free first year, to confirm their email address.",
    kind: "action",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Applicant’s first name" },
      { token: "tier", label: "Membership tier (e.g. Student member)" },
    ],
    sample: { first_name: "Jane", tier: "Student member" },
    defaults: {
      subject: "Confirm your email address",
      heading: "Confirm your email address",
      // 🛑 IT SAYS WHAT HAPPENS NEXT, AND THAT NOTHING HAS STARTED YET: the free
      // year gives nothing until it is checked. A confirmation that only said
      // "click here" would leave the applicant believing they are a member. The
      // waiting step is named because an unexplained wait is what produces the
      // phone call.
      body: `Dear {first_name},\n\nYou’ve applied for a free first year of {tier} with the ${ORG_NAME}. Open the link below to confirm this is your address.\n\nThe office then checks your application and emails you when your membership starts. Your free year runs from that day, not from today.\n\nIf you didn’t apply, you can ignore this email. Nothing has been set up.`,
      ctaLabel: "Confirm my email address",
    },
  },
  "membership-application-review": {
    name: "Free first year: Application to approve",
    subgroup: "free-year",
    when: "To staff who asked for it, when a free first year is waiting for approval.",
    kind: "action",
    unsigned: true,
    category: "membership",
    placeholders: [
      { token: "applicant", label: "Applicant’s name" },
      { token: "applicant_email", label: "Applicant’s email address" },
      { token: "tier", label: "Membership tier applied for" },
      { token: "course", label: "The course they say they are on" },
      { token: "institution", label: "Where they say they are studying" },
      { token: "registry_email", label: "The registry address they gave" },
      { token: "applied_on", label: "The date they applied" },
    ],
    sample: {
      applicant: "Jane Okafor",
      applicant_email: "jane.okafor@example.org",
      tier: "Student member",
      course: "MA Existential Psychotherapy",
      institution: "Regent’s University London",
      registry_email: "registry@example.org",
      applied_on: "5 September 2026",
    },
    // The facts as a panel, because this email is read to decide something and a
    // decision is made from a list, not from a paragraph. The registry address
    // is in it for the same reason it is asked for: it makes the claim checkable
    // by a person.
    details: [
      { label: "Who", value: "{applicant}" },
      { label: "Email", value: "{applicant_email}" },
      { label: "Applying for", value: "{tier}" },
      { label: "Course", value: "{course}" },
      { label: "Institution", value: "{institution}" },
      { label: "Registry", value: "{registry_email}" },
      { label: "Applied", value: "{applied_on}" },
    ],
    defaults: {
      subject: "A {tier} application needs approval",
      heading: "An application needs approval",
      // 🛑 THE OTHER EMAIL WITH NO "Dear {first_name}," (M10). It goes to
      // whichever STAFF have subscribed, not to the applicant, so a member's
      // first name at the top would greet the wrong person by the right name.
      body: "They have confirmed their email address. Nothing has started for them yet: their free year runs from the day you approve it.",
      ctaLabel: "Review this application",
    },
  },
  "membership-application-declined": {
    name: "Free first year: Application declined",
    subgroup: "free-year",
    when: "To an applicant when we decline their free first year, with the reason.",
    kind: "notice",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Applicant’s first name" },
      { token: "tier", label: "Membership tier they applied for" },
      { token: "reason", label: "What the office said" },
    ],
    sample: { first_name: "Jane", tier: "Student member", reason: "We could not find that course at the institution you named." },
    defaults: {
      subject: "About your {tier} application",
      heading: "About your application",
      // 🛑 THE REASON IS THE EMAIL. A decline with no reason is a decision the
      // applicant cannot answer, and the office wrote one specifically so they
      // could; the prose around it exists to say the door is still open.
      body: "Dear {first_name},\n\nWe are not able to approve your application for a free first year of {tier}.\n\n{reason}\n\nYou are welcome to apply again, or to write to the office if you think we have this wrong.",
    },
  },
  "membership-welcome": {
    name: "Membership welcome",
    // Two routes reach it: a first successful payment, and the membership
    // secretary approving a free first year.
    when: "To a new member when their membership starts.",
    kind: "action",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "listing", label: "The Find a therapist line (empty for a tier with no listing)" },
    ],
    sample: { first_name: "Jane", listing: MEMBERSHIP_WELCOME_LISTING_LINE },
    defaults: {
      subject: `Welcome to your ${ORG_SHORT_NAME} membership`,
      heading: `Welcome to the ${ORG_SHORT_NAME}`,
      // 🛑 THE FIRST BULLET IS PER TIER. A student's tier is excluded from the
      // register (`directory_listing_included`), so the listing line is a token that
      // is empty for them (MEMBERSHIP_WELCOME_LISTING_LINE). A token rather than a
      // second template, because the other three lines are identical and two
      // copies drift.
      body: `Dear {first_name},\n\nWelcome to the ${ORG_NAME}. Your membership is now active and we’re glad to have you with us.\n\nHere is what your membership gives you:\n\n{listing}- Member rates on our events, from reading groups to the annual conference.\n- Full access to the journal, our peer-reviewed publication.\n- A vote at the AGM and a say in how we’re run.\n\nEverything lives in one place in your account, where you can keep your details and Find a therapist profile up to date.`,
      ctaLabel: "Go to your account",
    },
  },
  "membership-renewed": {
    name: "Membership renewal confirmed",
    when: "To a member when their yearly renewal payment goes through.",
    kind: "notice",
    callout: MEMBERSHIP_CALLOUT,
    highlights: MEMBERSHIP_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. UK member)" },
      { token: "date", label: "The last day paid for, as the record’s Paid to" },
      { token: "price", label: "Amount paid" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "14 August 2028", price: "£50" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Now paid until", value: "{date}" },
      { label: "Amount paid", value: "{price}" },
    ],
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} membership has renewed`,
      heading: "Your membership has renewed",
      body: "Dear {first_name},\n\nThank you. We’ve taken this period’s membership payment and your membership continues without a break. There’s nothing you need to do. If you’re registered with UKCP through us, that continues alongside your membership.",
    },
  },
  // 🛑 THIS IS WHERE THE "CHECK YOUR DETAILS" ASK LIVES. An auto-renewing
  // member is inside this window every year, on their own renewal date, so the
  // ask needs no email of its own (services/renewal-reminders.ts), and here it
  // has a button that does it.
  //
  // 🛑 NO CARD CLAUSE. The card has two emails of its own:
  // `membership-card-expiring` before it runs out, and the failed-payment
  // reminder after. This one's button opens /account, which holds "Edit your
  // details" and the auto-renewal switch.
  "membership-renewal-advance": {
    name: "Membership renewal advance notice",
    when: "To a member about two weeks before their membership renews automatically.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: MEMBERSHIP_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. UK member)" },
      { token: "date", label: "Renewal date" },
      { token: "price", label: "Renewal amount" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "14 August 2027", price: "£50" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Amount", value: "{price}" },
    ],
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} membership renews on {date}`,
      heading: "Your membership renews soon",
      body: "Dear {first_name},\n\nYour membership renews automatically on **{date}**, using your saved card, so it carries on without a break. If your card hasn’t changed, there’s nothing to pay or arrange.\n\nBefore it renews, please check we still hold the right details for you. You can also turn auto-renewal off from your account.",
      ctaLabel: "Go to your account",
    },
  },
  "membership-renewal-due": {
    name: "Membership renewal due (manual)",
    when: "To a member who renews by hand, before their membership ends.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: MEMBERSHIP_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. UK member)" },
      { token: "date", label: "Renewal date" },
      { token: "price", label: "Renewal amount" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "14 August 2027", price: "£50" },
    // No "Renewal date" fact: the gold row says it.
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Amount", value: "{price}" },
    ],
    status: { strong: "Please renew by {date}.", rest: "We have no payment card for you, so nothing will be taken automatically." },
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} membership is due for renewal on {date}`,
      heading: "Your membership is due for renewal",
      // Renewing membership does NOT keep UKCP registration current: that is a
      // separate annual renewal with its own form, its own Registration Officer
      // review and its own fee, so this email never says it does.
      // 🛑 SAYS WHAT THE ACCOUNT CARD SAYS, in the same words. The card reads
      // "Renews · <date>" over "Renewal · Automatic once you add a payment card"
      // and offers "Add a payment card", so this names the action on the screen
      // it sends people to. The no-card sentence says what the free-year notices
      // below say.
      //
      // 🛑 "PAYMENT CARD", NOT "CARD", AND THE SAME TWO WORDS EVERYWHERE. A
      // membership card, a card on file and a card in the post are all things the
      // the Society's members could reasonably read here; the errand is a card that pays,
      // so it is named in full on the account card, on the welcome step and in
      // this email.
      // "While you're there": the details ask rides this email for manual
      // renewers the way it rides the advance notice for auto ones, phrased
      // against the page the button opens: /account carries both the payment-card
      // control and "Edit your details". It is not a second CTA, because a second
      // button is how neither gets pressed.
      body: "Dear {first_name},\n\nAdd a payment card from your account and your membership carries on without a break. While you’re there, please check we still hold the right details for you. If you’re registered with UKCP through us, that’s a separate annual renewal with its own form and fee. Renewing your membership doesn’t cover it.",
      ctaLabel: "Add a payment card",
    },
  },
  // 🛑 THE ONE EMAIL A LIFE MEMBER EVER GETS. Every other notice above is dated
  // off a renewal, and a granted membership has none. Life members walk the
  // annual round like everybody else, with no payment required, and the
  // renewal banner only reaches somebody who signs in.
  //
  // 🛑 SO THERE IS NO MONEY IN IT, AND NO CARD: nothing about payment beyond
  // the one line that heads off the question the subject raises, "is this a
  // bill?". The details panel carries no Amount row for the same reason: a £0
  // there invites a second reading.
  "membership-annual-check": {
    name: "Yearly check (life or honorary membership)",
    when: "To a life or honorary member 30 days before their anniversary, asking them to check their details.",
    kind: "action",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "tier", label: "Membership tier (e.g. Life member)" },
      { token: "date", label: "The anniversary this year’s check runs to" },
    ],
    sample: { first_name: "Jane", tier: "Life member", date: "21 August 2027" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Please check by", value: "{date}" },
    ],
    defaults: {
      // "Please check", not "renew" and not "due": a life member who reads
      // "renewal" in a subject line has been told something false about their
      // membership before they open it.
      subject: `Please check your ${ORG_SHORT_NAME} details`,
      heading: "Your yearly check",
      body: `Dear {first_name},\n\nYour ${ORG_SHORT_NAME} membership is for life. There is nothing to renew and nothing to pay.\n\nOnce a year we ask every member to confirm we hold the right contact details, and to say whether you’d like to be listed on Find a therapist. It takes a minute.`,
      ctaLabel: "Check my details",
    },
  },
  // The two student-tier renewal notices.
  //
  // These are FULL bodies replacing the generic notice for a student, not the
  // generic body plus a conditional "{studentCheck}" line. Editable-email bodies are
  // staff-editable in the admin, so a token can be deleted while saving — and the
  // failure mode there is silent: the email still sends, still looks right, and the
  // question just never gets asked. Two keys also keep the auto/manual difference
  // honest, because a manual student still has to be told to renew.
  //
  // Both CTA to /account/student-status. The answer charges nothing today: a
  // member who has finished moves tier at once and pays its rate from the
  // renewal (`applyStudentTierMove`), which is why the body says nothing is
  // charged now — a member who thinks clicking will bill them mid-year won't click.
  "membership-renewal-advance-student": {
    name: "Membership renewal advance notice (student)",
    when: "To a student about two weeks before they renew automatically, if they have not told us whether they are still training.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: STUDENT_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. Student member)" },
      { token: "date", label: "Renewal date" },
      { token: "price", label: "Renewal amount" },
    ],
    sample: { first_name: "Jane", tier: "Student member", date: "1 October 2027", price: "£35" },
    // "Student rate", not "Amount". The whole reason this email exists is that
    // the student rate may no longer be the right one: stating £35 flat as the
    // amount, directly under "renews automatically using your saved card",
    // promises a charge we might not make. A label is a name, not a sentence
    // (`detailsHtml` in services/email-templates.ts), so the condition is the
    // prose's.
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Student rate", value: "{price}" },
    ],
    defaults: {
      subject: `Are you still in training? Your ${ORG_SHORT_NAME} membership renews on {date}`,
      heading: "Are you still in training?",
      body: "Dear {first_name},\n\nYour membership renews automatically on **{date}**, using your saved card. The student rate is for members still in training, so we ask once a year. Tell us before your renewal date and we’ll charge the right rate. If you’ve finished, let us know which membership you’re moving to. Nothing is charged now.\n\nYou can turn auto-renewal off from your account.",
      ctaLabel: "Confirm your training status",
    },
  },
  "membership-renewal-due-student": {
    name: "Membership renewal due (manual, student)",
    when: "To a student who renews by hand, before their membership ends, if they have not told us whether they are still training.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: STUDENT_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. Student member)" },
      { token: "date", label: "Renewal date" },
      { token: "price", label: "Renewal amount" },
    ],
    sample: { first_name: "Jane", tier: "Student member", date: "1 October 2027", price: "£35" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Student rate", value: "{price}" },
    ],
    status: { strong: "Please renew by {date}.", rest: "We have no payment card for you, so nothing will be taken automatically." },
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} membership is due for renewal on {date}`,
      heading: "Time to renew, and are you still in training?",
      body: "Dear {first_name},\n\nBefore you renew, tell us whether you’re still in training: the student rate is for members who are, and your answer sets the rate you’ll pay. If you’ve finished, let us know which membership you’re moving to. Then add a payment card from your account, so your membership carries on without a break. If you’re registered with UKCP through us, that’s a separate annual renewal with its own form and fee.",
      ctaLabel: "Confirm your training status",
    },
  },
  // ── The end of a granted free first year ───────────────────────────────────
  //
  // 🛑 THESE ASK FOR A CARD. THEY DO NOT WARN OF A CHARGE, and that is the whole
  // difference between them and the four notices above (decision 4). A free
  // first year takes no card at join, so there is no
  // subscription, no saved card and nothing that will happen on the date: the
  // risk is not a surprise debit and a chargeback, it is a member who reads
  // nothing, does nothing, and lapses in silence after a year of membership.
  // Every line below is doing one of the jobs that follows from that — name the
  // date, name the money, say plainly that nothing will be taken automatically,
  // give one link to the flow that takes a card, and say what doing nothing
  // costs. docs/membership-tiers.md (d).
  //
  // Two keys rather than one body with a conditional line, for the reason the
  // student pair above gives: a token can be deleted while the office is
  // rewording, and the failure is silent. The student variant is the same email
  // with the still-training question BELOW the money, because here the answer
  // changes the amount and the member cannot settle the first without the
  // second.
  "membership-first-year-ending": {
    name: "Free first year: Ending soon",
    subgroup: "free-year",
    when: "To a member 60, 30 and 7 days before their free first year ends.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: MEMBERSHIP_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. UK member)" },
      { token: "date", label: "The date the free year ends" },
      { token: "price", label: "What a year costs from then" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "1 October 2027", price: "£50" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Then, each year", value: "{price}" },
    ],
    status: { strong: "Please add a payment card by {date}.", rest: "We don’t have one for you yet, so nothing will be taken automatically." },
    defaults: {
      subject: `Your free year of ${ORG_SHORT_NAME} membership ends on {date}`,
      heading: "Your free first year is ending",
      // 🛑 "PAYMENT CARD", NOT "CARD": the same two words as the account card,
      // the welcome step and the renewal notice above.
      body: "Dear {first_name},\n\nYour first year of membership was free. To carry on, membership is **{price} a year**.\n\nWith a payment card on your account, your membership continues without a break.\n\nIf you do nothing, your membership will end. You can rejoin whenever you like.",
      ctaLabel: "Add a payment card",
    },
  },
  "membership-first-year-ending-student": {
    name: "Free first year: Ending soon (student)",
    subgroup: "free-year",
    when: "To a student 60, 30 and 7 days before their free first year ends, if they have not told us whether they are still training.",
    kind: "action",
    callout: MEMBERSHIP_CALLOUT,
    highlights: STUDENT_HIGHLIGHTS,
    category: "membership",
    placeholders: [{ token: "first_name", label: "Member’s first name" }, 
      { token: "tier", label: "Membership tier (e.g. Student member)" },
      { token: "date", label: "The date the free year ends" },
      { token: "price", label: "What a year costs from then, at the student rate" },
    ],
    // "£35", not "£35.00": `pounds()` drops the pence on a whole amount, so a
    // sample with them shows the office a format no member will ever receive.
    sample: { first_name: "Jane", tier: "Student member", date: "1 October 2027", price: "£35" },
    // "Student rate", not "Then, each year". The point of this variant is that
    // the rate may no longer be theirs, so stating it flat would promise a price
    // we may not charge — the same care the student renewal notices take.
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Student rate", value: "{price}" },
    ],
    status: { strong: "Please add a payment card by {date}.", rest: "We don’t have one for you yet, so nothing will be taken automatically." },
    defaults: {
      subject: `Your free year of ${ORG_SHORT_NAME} membership ends on {date}`,
      heading: "Your free first year is ending",
      // "Payment card", as in every other place the same errand is named — see
      // the note on the plain variant above.
      body: "Dear {first_name},\n\nYour first year of membership was free. To carry on, the student rate is **{price} a year**.\n\nWith a payment card on your account, your membership continues without a break.\n\nIf you do nothing, your membership will end. You can rejoin whenever you like.\n\nThe student rate is for members still in training. If you’ve finished, tell us from your account before you pay and we’ll set the right rate.",
      ctaLabel: "Add a payment card",
    },
  },
  // ── The end of a membership ────────────────────────────────────────────────
  //
  // 🛑 THE LAST THING THAT HAPPENS TO A MEMBER. The lapse job
  // (services/lapse-memberships.ts) ends a membership and cancels the mandate;
  // without this, the member's first notice would be a login that no longer
  // opens the journal. Every reminder above has gone unanswered by the time
  // this sends.
  //
  // 🛑 IT IS A NOTICE, NOT A CHASE, and the difference is the whole brief. They
  // have had the advance notice, the due notice and the full grace period; a
  // fourth "renew now" would be the Society raising its voice at somebody who
  // has already decided, or already left. So it states what happened, when, and
  // that the door is open — no urgency, no deadline, no reproach. `kind:
  // "notice"` says so structurally; the button below it is a way back rather
  // than an errand, and it exists because a notice WITH a details panel still
  // renders its CTA (`renderCopy` in services/system-emails.ts).
  "membership-autorenewal-off": {
    name: "Auto-renewal turned off by the office",
    when: "To a member when staff turn off their auto-renewal and choose to tell them.",
    kind: "action",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "tier", label: "Membership tier (e.g. UK member)" },
      { token: "date", label: "The last day paid for, as the record’s Paid to" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "14 August 2027" },
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Runs to", value: "{date}" },
    ],
    defaults: {
      subject: `Auto-renewal is off for your ${ORG_SHORT_NAME} membership`,
      heading: "We’ve turned off auto-renewal for you",
      // One body for every reason, so it names none. The heading says who
      // turned it off; the body says what follows. The button is the way
      // back: the account page's Turn on auto-renewal.
      body:
        "Dear {first_name},\n\n" +
        "Your card won’t be charged again, and your membership runs to **{date}**.\n\n" +
        "If you’d like it to carry on renewing, you can turn auto-renewal back on from your account before then.",
      ctaLabel: "Go to your account",
    },
  },
  "membership-lapsed": {
    name: "Membership ended",
    when: "To a member when their membership ends without being renewed.",
    kind: "notice",
    category: "membership",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "tier", label: "The membership that ended (e.g. UK member)" },
      { token: "date", label: "The last day paid for, as the record’s Paid to" },
    ],
    sample: { first_name: "Jane", tier: "UK member", date: "14 August 2027" },
    // "Ran to", not "Ended": the date is the last day the membership covered,
    // and the email arrives a grace period after it. Labelling that date "Ended"
    // beside a sentence saying it has now ended invites the member to read the
    // panel as the day we cut them off, which is a month later and is not a date
    // this email should be arguing about.
    details: [
      { label: "Membership", value: "{tier}" },
      { label: "Ran to", value: "{date}" },
    ],
    defaults: {
      subject: `Your ${ORG_SHORT_NAME} membership has ended`,
      heading: "Your membership has ended",
      // 🛑 NO "IF YOU DO NOTHING" AND NO PRICE. Both belong to the notices that
      // come BEFORE the date, where the member can still act on them; here the
      // thing they warned about has happened, and repeating them would read as
      // being told off. The money is left out for the same reason it is left out
      // of a farewell: quoting a rate to somebody who has just stopped paying it
      // turns a courtesy into a sales letter.
      //
      // 🛑 AND NO "GET IN TOUCH". There is nothing for the office to do: a lapsed
      // member renews online the moment they remember, and the new period starts
      // from that day. The button is the whole answer.
      body:
        "Dear {first_name},\n\n" +
        "Your membership ran to **{date}**, and it has now ended.\n\n" +
        "You would be very welcome back. Your account is still here, so rejoining takes a few minutes.",
      ctaLabel: `Rejoin the ${ORG_SHORT_NAME}`,
    },
  },
  "registration-renewal-received": {
    name: "UKCP registration renewal received",
    when: "To a member when their UKCP registration renewal is paid and submitted.",
    kind: "notice",
    unsigned: true,
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period" },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027" },
    defaults: {
      subject: "We’ve received your UKCP registration renewal ({period})",
      heading: "We’ve received your registration renewal",
      // No line about supervisors: every one has confirmed before a renewal
      // can be sent (submitOwnAccreditation), so there is nothing to say.
      body: `Dear {first_name},\n\nThank you. Your annual UKCP registration renewal for {period} has been submitted and is now with the Registration Officer for review.\n\nWe’ll email you once it has been reviewed.\n\nWith best wishes,\nThe ${ORG_SHORT_NAME} Registration Officer`,
    },
  },
  "registration-renewal-due": {
    name: "UKCP registration renewal due",
    when: "To UKCP-registered members who have not renewed, each year from 1 June or 1 October.",
    kind: "action",
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period (e.g. 1 Jun 2026 – 31 May 2027)" },
      { token: "deadline", label: `The ${ORG_SHORT_NAME}’s deadline for it, by the member’s UKCP round (30 June or 31 October)` },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027", deadline: "30 June" },
    status: { strong: "Please submit your renewal by {deadline}." },
    defaults: {
      subject: "Your annual UKCP registration renewal is due ({period})",
      heading: "Your UKCP registration renewal is due",
      body: "Dear {first_name},\n\nYour annual UKCP registration renewal for {period} is now due. Please complete it from your account. It covers your CPD, supervision and insurance, and each supervisor confirms their own hours directly.",
      ctaLabel: "Start your renewal form",
    },
  },
  "reaccreditation-heads-up": {
    name: "UKCP five-year re-accreditation year begins",
    when: "To a UKCP registrant a year before their five-year re-accreditation is due.",
    kind: "action",
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "The year it covers (e.g. 1 Jun 2027 – 31 May 2028)" },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2027 – 31 May 2028" },
    defaults: {
      subject: "Your UKCP five-year re-accreditation year has begun ({period})",
      heading: "Your five-year re-accreditation year has begun",
      body:
        "Dear {first_name},\n\n" +
        "Your UKCP five-year re-accreditation covers {period}, the year that has just begun, and takes the place of that year’s annual renewal.\n\n" +
        "For this year your CPD activities need evidence, for example a certificate, a receipt or another record.\n\n" +
        "You can start it from your account now and add to it through the year. It can be submitted once the year ends.",
      ctaLabel: "Start your re-accreditation form",
    },
  },
  "reaccreditation-due": {
    name: "UKCP five-year re-accreditation due",
    when: "To a UKCP registrant in a re-accreditation year, instead of the renewal reminder.",
    kind: "action",
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period (e.g. 1 Jun 2026 – 31 May 2027)" },
      { token: "deadline", label: `The ${ORG_SHORT_NAME}’s deadline for it, by the member’s UKCP round (30 June or 31 October)` },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027", deadline: "30 June" },
    status: { strong: "Please submit your re-accreditation by {deadline}." },
    defaults: {
      subject: "Your UKCP five-year re-accreditation is due ({period})",
      heading: "Your UKCP five-year re-accreditation is due",
      body:
        "Dear {first_name},\n\n" +
        "Your UKCP five-year re-accreditation for {period} is now due, in place of this year’s annual renewal. Please complete it from your account.\n\n" +
        "It asks what the annual renewal asks, with every CPD activity evidenced, and adds your CPD for the four years before and a personal reflection of about 1,000 words. Each supervisor confirms their own hours directly.",
      ctaLabel: "Start your re-accreditation form",
    },
  },
  "reaccreditation-received": {
    name: "UKCP five-year re-accreditation received",
    when: "To a member when their five-year re-accreditation is paid and submitted.",
    kind: "notice",
    unsigned: true,
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period" },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027" },
    defaults: {
      subject: "We’ve received your UKCP five-year re-accreditation ({period})",
      heading: "We’ve received your five-year re-accreditation",
      // No line about supervisors, as the annual receipt: every one has
      // confirmed before it can be sent.
      body: `Dear {first_name},\n\nThank you. Your UKCP five-year re-accreditation for {period} has been submitted and is now with the Registration Officer for review.\n\nWe’ll email you once it has been reviewed.\n\nWith best wishes,\nThe ${ORG_SHORT_NAME} Registration Officer`,
    },
  },
  "renewal-approved": {
    name: "UKCP registration renewal approved",
    when: "To a member when the Registration Officer approves their UKCP renewal.",
    kind: "notice",
    unsigned: true,
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period" },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027" },
    defaults: {
      subject: "Your UKCP registration renewal ({period}): approved",
      heading: "Your UKCP registration renewal is approved",
      body: `Dear {first_name},\n\nYour UKCP registration renewal for {period} has been approved. There’s nothing further to do. Your registration continues.\n\nWith best wishes,\nThe ${ORG_SHORT_NAME} Registration Officer`,
    },
  },
  "renewal-queried": {
    name: "UKCP registration renewal query",
    when: "To a member when the Registration Officer needs more before approving their UKCP renewal.",
    // An action: a query sends the renewal back to the member to change and
    // send again, and the button opens that year's renewal.
    kind: "action",
    unsigned: true,
    category: "ukcp",
    placeholders: [
      { token: "first_name", label: "Member’s first name" },
      { token: "period", label: "Registration period" },
      { token: "note", label: "The Registration Officer’s note (written per submission)" },
    ],
    sample: { first_name: "Jane", period: "1 Jun 2026 – 31 May 2027", note: "Your professional-indemnity insurance certificate wasn’t attached. Please attach it and we’ll finish your renewal." },
    defaults: {
      subject: "Your UKCP registration renewal ({period}): a query",
      heading: "A query on your UKCP registration renewal",
      body: `Dear {first_name},\n\nWe’re reviewing your UKCP registration renewal for {period} and need a little more before we can approve it:\n\n{note}\n\nPlease update your renewal in your account and send it again.\n\nWith best wishes,\nThe ${ORG_SHORT_NAME} Registration Officer`,
      ctaLabel: "Open my renewal",
    },
  },
};

/** True for any string that is a known system-email key (narrows to SystemEmailKey). */
export const isSystemEmailKey = (key: string): key is SystemEmailKey => Object.hasOwn(EDITABLE_EMAILS, key);

/** Total O(1) lookup: a SystemEmailKey always resolves; an unknown string → undefined
 *  (routes/registry pass arbitrary strings, so the guard stays). */
export const editableEmailDef = (key: string): EditableEmailDef | undefined =>
  isSystemEmailKey(key) ? { key, ...EDITABLE_EMAILS[key] } : undefined;

/** The catalogue as a list, keys attached — for iteration (admin list, preview,
 *  tests). Order follows SYSTEM_EMAIL_KEYS. */
export const editableEmails = (): EditableEmailDef[] => SYSTEM_EMAIL_KEYS.map((key) => ({ key, ...EDITABLE_EMAILS[key] }));
