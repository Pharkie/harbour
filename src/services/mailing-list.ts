import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { SOURCE_JOIN, SOURCE_UNPROVEN_JOIN } from "../lib/email-prefs.js";
import { restoreNewsletter } from "./email-prefs.js";
import { newsletterSql } from "./people-facets.js";
import { consume } from "./rate-limit.js";
import { sendSystemEmail } from "./system-emails.js";
import { openSignup, sealSignup } from "./unsubscribe.js";

/**
 * Public mailing-list sign-up: first name, last name and email, all required,
 * confirmed by a link emailed to the address before anything is recorded.
 *
 * The names are required because `first_name`/`last_name` are NOT NULL and a
 * campaign greets people by name; a nameless person is a record every surface
 * would have to cope with.
 */

export type SubscribeResult = { ok: true } | { ok: false; reason: "invalid_email" | "name_required" };
export type ConfirmResult = { ok: true } | { ok: false; reason: "invalid" | "expired" };

// Deliberately loose. This is a gate against typos and junk, not an attempt to
// out-parse RFC 5322; the only real proof an address works is a delivery to it.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type SignupInput = {
  email: string;
  firstName: string;
  lastName: string;
  /** Which form and page this came from, e.g. "mailing-list:home". Stored as consent evidence. */
  source: string;
};

/**
 * The sign-up as typed, tidied, or why it is refused. Reads nothing, so the
 * form can answer a bad address at once while the lookup and the send wait on
 * the job queue (api/subscribe.ts).
 */
export function checkSignup(input: SignupInput): { ok: true; signup: SignupInput } | { ok: false; reason: "invalid_email" | "name_required" } {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 320) return { ok: false, reason: "invalid_email" };
  const firstName = input.firstName.trim().slice(0, 80);
  const lastName = input.lastName.trim().slice(0, 80);
  if (!firstName || !lastName) return { ok: false, reason: "name_required" };
  return { ok: true, signup: { email, firstName, lastName, source: input.source } };
}

/**
 * Ask to join the mailing list. Nothing about anybody's record or consent
 * changes here: an address not already on the list is sent a confirmation
 * link, and only confirming from its page (`confirmMailingListSignup`) records
 * the consent.
 * Anybody can type any address into the form, so the one who holds the
 * address decides.
 *
 * An address already on the list is sent nothing, and the caller gets the same
 * answer either way: "you're already subscribed" would tell anyone with a form
 * whether a given person is on the Society's list. The same is true of an
 * address past its three emails a day, which is sent nothing more.
 */
export async function subscribeToMailingList(input: SignupInput): Promise<SubscribeResult> {
  const checked = checkSignup(input);
  if (!checked.ok) return checked;
  const { email, firstName: first, lastName: last } = checked.signup;

  // Marketing on with the Newsletter switch off is not on the list: they are
  // asking to get it again.
  // Nor is a tick from a join never paid for: this form proves it.
  const [existing] = await db.select({ onNewsletter: newsletterSql(), source: members.marketingOptInSource }).from(members).where(eq(members.email, email)).limit(1);
  // Nor is somebody left archived in Mailchimp: confirming is what brings them back.
  if (existing?.onNewsletter && existing.source !== SOURCE_UNPROVEN_JOIN && !(await (await import("./mailchimp-sync.js")).isLeftArchived(email))) return { ok: true };
  if (!(await consume(`subscribe-to:${email}`, 3, 24 * 60 * 60))) return { ok: true };

  const token = sealSignup({ email, firstName: first, lastName: last, source: input.source });
  await sendSystemEmail("mailing-list-confirm", email, { ctaUrl: `${baseUrl()}${mailingListConfirmPath(token)}` });
  return { ok: true };
}

/**
 * Is this person on the mailing list? Read by the sign-up band, which asks a
 * signed-in member nothing the Society already holds and is not drawn at all
 * for one already on the list.
 */
export async function isOnMailingList(memberId: string): Promise<boolean> {
  const [row] = await db.select({ optIn: members.marketingOptIn }).from(members).where(eq(members.id, memberId)).limit(1);
  return row?.optIn === true;
}

/** Where a confirmation link lands. */
export const mailingListConfirmPath = (token: string): string => `/subscribe/${token}`;

/**
 * Confirm from a link's page: the person joins the list, with the consent dated
 * now and the form it came from as its evidence.
 *
 * The person becomes a row in People like everyone else: the start of the funnel
 * subscriber, event attendee, member, one record throughout. What makes them a
 * subscriber is the consent this writes, and nothing else: People's "Newsletter
 * subscriber" facet reads it (services/people-facets.ts), so it stops being true
 * the moment they unsubscribe.
 *
 * Someone who unsubscribed and confirms is asking again, so their old
 * opt-out is cleared. Someone already on the list changes nothing.
 */
export async function confirmMailingListSignup(token: string, now: Date = new Date()): Promise<ConfirmResult> {
  const opened = openSignup(token, now);
  if (!opened.ok) return opened;
  const { email, firstName: first, lastName: last, source } = opened.signup;

  const [existing] = await db
    .select({ id: members.id, onNewsletter: newsletterSql(), source: members.marketingOptInSource, first: members.firstName, last: members.lastName })
    .from(members)
    .where(eq(members.email, email))
    .limit(1);

  if (existing) {
    if (existing.onNewsletter && existing.source !== SOURCE_UNPROVEN_JOIN) {
      // Their consent stands as recorded and the fresh yes is dated. A join's
      // tick takes this form as its source: the link just proved the address.
      const proof = existing.source === SOURCE_JOIN ? { marketingOptInAt: now, marketingOptInSource: source } : {};
      if (await (await import("./mailchimp-sync.js")).isLeftArchived(email)) await db.update(members).set({ newsletterOptInAt: now, ...proof }).where(eq(members.id, existing.id));
      return { ok: true };
    }
    // Fill a missing name, never replace one we hold. The record may be a member
    // called Samantha who typed "Sam" into a newsletter box; the newsletter box is
    // not the place that gets to rename her.
    const nameFix = !existing.first.trim() && !existing.last.trim() ? { firstName: first, lastName: last } : {};
    await db
      .update(members)
      .set({ ...nameFix, marketingOptIn: true, unsubscribedAt: null, marketingOptInAt: now, marketingOptInSource: source, newsletterOptInAt: now, updatedAt: now })
      .where(eq(members.id, existing.id));
    await restoreNewsletter(existing.id);
    return { ok: true };
  }

  await db
    .insert(members)
    .values({
      email,
      firstName: first,
      lastName: last,
      marketingOptIn: true,
      marketingOptInAt: now,
      marketingOptInSource: source,
      // The database's clock, as `created_at` reads it.
      newsletterOptInAt: sql`now()`,
      // 🛑 A CONTACT, NOT A MEMBER. The column defaults to `member`; a contact
      // is somebody with no membership ever (migration 0115), and joining later
      // files them as a member.
      filingState: "contact",
    })
    .onConflictDoNothing({ target: members.email });
  return { ok: true };
}
