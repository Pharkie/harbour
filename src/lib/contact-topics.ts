/**
 * Contact topics, and the mailbox each one routes to.
 *
 * ONE list, because the routing keys off the option's exact text. The page
 * rendered "Membership & renewals" while the handler's map was keyed the same
 * way — fine until either is edited alone, at which point every message about
 * membership silently lands in the general inbox and nothing reports it. That
 * is the drift `lib/` exists to prevent (see CLAUDE.md: shared vocabulary lives
 * in client-safe lib/).
 *
 * Labels are the ones on the Contact artboard: each says what the topic covers,
 * so the person choosing does not have to guess whether "back issues" counts as
 * journal or membership.
 */
import { BURSARY_NAME, mailbox, ORG_SHORT_NAME } from "./org.js";
import { moduleOn } from "./modules.js";

/** Same address as `ORG_CONTACT_EMAIL`, derived rather than env-read: this
 *  module is client-safe, and a non-`PUBLIC_` env override would apply on the
 *  server only, so the two sides would disagree about where a topic routes. */
export const OFFICE_EMAIL = mailbox("info");

/**
 * WHO A VISITOR MAY BE PUT IN TOUCH WITH — the whole list, in one place.
 *
 * These are ROLE MAILBOXES, and every ADDRESS here is one. The Society's
 * inboxes are staffed by whoever holds the role this month, so a page that
 * named a person would go stale the day they stood down, and an address
 * rendered into a public page is a harvested address by the weekend. No address
 * reaches a visitor either: the send-a-message block stores the KEY, and the
 * mailbox is looked up on the server when the message is relayed.
 *
 * 🛑 ONE RECIPIENT IS A PERSON — see `reviews` below. The rule it
 * appears to break is the rule it obeys: what a page names is still a ROLE, and
 * the address it resolves to is the part that moved off the page and out of
 * this file. Route anything else to a role mailbox; a second entry with a null
 * address needs a reason as good as that one.
 *
 * There is no admin screen for this and deliberately so. `office` follows
 * Settings → Society → Contact email; the other three addresses are real,
 * separate inboxes, and putting them behind a form would let one typo silently
 * route every membership enquiry to nobody (the same argument as the topics
 * below). Adding a recipient is a line here, which is the level of ceremony a
 * new Society mailbox deserves.
 */
export const CONTACT_RECIPIENTS = [
  { key: "office", name: `The ${ORG_SHORT_NAME} office`, email: OFFICE_EMAIL },
  { key: "membership", name: "Membership", email: mailbox("membership") },
  { key: "journal", name: "The journal", email: mailbox("journal") },
  { key: "events", name: "Events", email: mailbox("events") },
  // 🛑 THE ONE RECIPIENT THAT IS A PERSON, AND ITS ADDRESS IS NOT HERE.
  //
  // Book and film reviews are commissioned and edited by the Book Review
  // Editor, who has no Society mailbox: reviews go to her own Outlook address.
  // /for-contributors printed it, carried faithfully from OJS (#171), which is
  // the harvestable-and-unrotatable case this whole list exists to prevent.
  //
  // `email: null` means "this module does not hold it" — the SERVER resolves it
  // (services/contact-recipients.ts) and passes it to the functions below, the
  // same way the office address is passed in from Settings. That is not
  // decoration: this module is client-safe and IS bundled into the admin, so an
  // address written here reaches a browser. A role mailbox reaching one is
  // harmless; a person's is the thing being fixed.
  //
  // The NAME is the role, never the person, so the page stays true the day she
  // stands down and rotation is one line in the service.
  { key: "reviews", name: "The Book Review Editor", email: null },
] as const;

export type ContactRecipient = (typeof CONTACT_RECIPIENTS)[number];
export type RecipientKey = ContactRecipient["key"];

/**
 * Addresses this module deliberately does not hold, resolved on the server and
 * passed in. `office` is a Settings row; `reviews` is a person's own address.
 *
 * Both are optional and both fall back to the office. A public form must never
 * 500 or throw because a caller forgot one, and a message reaching a staffed
 * Society inbox is recoverable — a message reaching nobody is not.
 */
export type ResolvedMailboxes = { office?: string; reviews?: string };

export const isRecipientKey = (v: string | null | undefined): v is RecipientKey =>
  !!v && CONTACT_RECIPIENTS.some((r) => r.key === v);

export type ContactTopic = {
  /** Exactly what the visitor sees AND what the handler routes on. */
  label: string;
  /** WHICH MAILBOX, by key rather than by address: one list owns the addresses
   *  (above), so a mailbox move is one edit and cannot half-happen. */
  recipient: RecipientKey;
};

/** The topics offered. The journal's and UKCP's only where their module runs
 *  (lib/modules.ts). */
export const CONTACT_TOPICS: ContactTopic[] = [
  { label: "General enquiry", recipient: "office" },
  {
    label: "Membership: renewals, rate changes, Find a therapist listings, lapsed accounts",
    recipient: "membership",
  },
  ...(moduleOn("journal") ? [{ label: "The journal: submissions, peer review, back issues, permissions", recipient: "journal" as const }] : []),
  // 🛑 THIS EXACT STRING IS WRITTEN INTO /for-contributors, as the `topic` in the
  // link that sends a reviewer here. Editing the label alone drops that link back
  // to a general enquiry, silently. `tests/unit/contact-routing.test.ts` reads the
  // link out of the migration that wrote it and fails if the two disagree.
  { label: "Book and film reviews", recipient: "reviews" },
  {
    label: "Events: bookings, accessibility, CPD certificates",
    recipient: "events",
  },
  {
    label: `Bursaries: the ${BURSARY_NAME} Fund for students`,
    recipient: "office",
  },
  ...(moduleOn("ukcp") ? [{ label: "UKCP registration", recipient: "membership" as const }] : []),
  { label: "Press and media", recipient: "office" },
];

/**
 * The mailbox behind a recipient key.
 *
 * `office` follows the Settings value passed in, `reviews` follows the address
 * the server resolved, and the rest are fixed. An unknown key falls back to the
 * office rather than throwing — a public form must not 500 because a page
 * carries a recipient that has since been retired, and a message reaching the
 * office is the outcome a visitor expects anyway. A recipient whose address is
 * held elsewhere (`email: null`) and was not passed in falls back the same way,
 * for the same reason.
 */
export function mailboxForRecipient(key: string, resolved: ResolvedMailboxes = {}): string {
  const office = resolved.office || OFFICE_EMAIL;
  const hit = CONTACT_RECIPIENTS.find((r) => r.key === key);
  if (!hit || hit.key === "office") return office;
  if (hit.key === "reviews") return resolved.reviews?.trim() || office;
  return hit.email ?? office;
}

/** The recipient's display name, for a confirmation the visitor reads. Never
 *  its address — see the note on CONTACT_RECIPIENTS. */
export function recipientName(key: string): string {
  return CONTACT_RECIPIENTS.find((r) => r.key === key)?.name ?? CONTACT_RECIPIENTS[0].name;
}

/**
 * Mailbox for a submitted topic. Unknown or edited values go to the office.
 *
 * `resolved.office` overrides the general-enquiry address — it is Settings →
 * Society → Contact email. It is passed IN rather than read here: this module
 * is client-safe and must not touch the database (CLAUDE.md, shared vocabulary
 * lives in a pure lib/). `resolved.reviews` is passed in for the same reason
 * and one more — it is a person's address and must not be bundled into
 * anything a browser downloads.
 *
 * The per-topic mailboxes are not configurable. They are real, separate
 * inboxes — membership@, journal@, events@ — and putting them behind a settings
 * form would let one typo silently route every membership enquiry to nobody.
 */
export function mailboxForTopic(topic: string, resolved: ResolvedMailboxes = {}): string {
  const hit = CONTACT_TOPICS.find((t) => t.label === topic);
  if (!hit) return resolved.office || OFFICE_EMAIL;
  // The general enquiry topic IS the office, so it follows the setting too.
  return mailboxForRecipient(hit.recipient, resolved);
}
