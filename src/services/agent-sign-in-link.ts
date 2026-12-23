import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { holdsRole } from "../lib/capabilities.js";
import { linkLifetime } from "../lib/reset-links.js";
import { maskEmail } from "../lib/mask-email.js";
import { listedBecause } from "../lib/suppression.js";
import { serviceBlockFor } from "./email-suppression.js";
import { assertMailable, onFile } from "./agent-member-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { emailSignInLink, hasPassword } from "./password-reset.js";
import { consume, isLimited, refund } from "./rate-limit.js";

// A MEMBER'S SIGN-IN LINK, EMAILED BY AN AGENT (`send_sign_in_link`). The
// record's "Send password reset link" for a key: the same service
// (`emailSignInLink`), so the same lifetime rule, audit line and email.
//
// 🛑 THE LINK NEVER LEAVES HARBOUR. It goes to the address on file and to
// nobody else: the tool has no address argument and no "copy" route, and its
// answer says only where it went (masked) and when it runs out. Neither the
// link nor its token reaches the answer, the log or the audit detail.
//
// 🛑 WHO MAY: a key whose owner is a superadmin (the staff control is the
// superadmin's) and which holds People at Edit. Sign-in and staff access is
// otherwise never a key's (`person.signin` is not offered to one), so this is
// the one narrow act of it, safe because it can only reach the member's own
// inbox.

/** One link per member in this long, whoever asks. */
const MEMBER_WINDOW_SECONDS = 10 * 60;
/** Links one key may send in a day. */
export const KEY_LINKS_PER_DAY = 20;
const DAY_SECONDS = 24 * 60 * 60;

const memberLimitKey = (memberId: string) => `agent-sign-in-link:member:${memberId}`;
const keyLimitKey = (keyId: string) => `agent-sign-in-link:key:${keyId}`;

const MEMBER_LIMIT_LINE = "A sign-in link was emailed to them in the last ten minutes. Ask again once that has had time to arrive, and ask them to check their junk folder.";
const KEY_LIMIT_LINE = `This key has sent its ${KEY_LINKS_PER_DAY} sign-in links for the day. Try again tomorrow, or send it from their record in Harbour, signed in.`;

/** What a link to this person would be: their address (masked) and how long it lasts. */
export async function assertSignInLink(actor: Actor, memberId: string) {
  assertSection(actor, "people", "write");
  if (!holdsRole(actor, "superadmin")) {
    throw new ServiceError("forbidden", "Sending a sign-in link is a superadmin's, and the key's owner's role doesn't include it, so no key of theirs can. A superadmin does this in Harbour, signed in.");
  }
  const person = await onFile(actor, memberId);
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived. Reinstate it before sending them a sign-in link.");
  if (!person.email) throw new ServiceError("invalid", "This person has no email address.");
  const suppressed = await serviceBlockFor(person.email);
  if (suppressed) throw new ServiceError("invalid", `Their address ${listedBecause(suppressed.reason, "the Society's")}, so nothing may be sent to it.`);
  await assertMailable(memberId, "Send them a sign-in link");
  if (await isLimited(memberLimitKey(memberId), 1, MEMBER_WINDOW_SECONDS)) throw new ServiceError("rate_limited", MEMBER_LIMIT_LINE);
  if (actor?.viaKey && (await isLimited(keyLimitKey(actor.viaKey.id), KEY_LINKS_PER_DAY, DAY_SECONDS))) throw new ServiceError("rate_limited", KEY_LIMIT_LINE);
  const purpose = (await hasPassword(memberId)) ? "reset" : "set-password";
  return { person, purpose, sentTo: maskEmail(person.email), lasts: linkLifetime(purpose) } as const;
}

/** What a dry run says: who would get it, where, and for how long. */
export async function signInLinkPreview(actor: Actor, memberId: string): Promise<Record<string, unknown>> {
  const plan = await assertSignInLink(actor, memberId);
  return { would_send_to: plan.sentTo, person_id: plan.person.id, name: plan.person.name, link_lasts: plan.lasts };
}

/** Send it, as the record's own button does. */
export async function signInLinkForKey(actor: Actor, memberId: string): Promise<{ person: Awaited<ReturnType<typeof assertSignInLink>>["person"]; sentTo: string; expiresAt: Date }> {
  const plan = await assertSignInLink(actor, memberId);
  // Counted before it is sent, so two calls racing cannot both pass.
  if (!(await consume(memberLimitKey(memberId), 1, MEMBER_WINDOW_SECONDS))) throw new ServiceError("rate_limited", MEMBER_LIMIT_LINE);
  const keyId = actor?.viaKey?.id;
  if (keyId && !(await consume(keyLimitKey(keyId), KEY_LINKS_PER_DAY, DAY_SECONDS))) {
    await refund(memberLimitKey(memberId));
    throw new ServiceError("rate_limited", KEY_LIMIT_LINE);
  }
  const sent = await emailSignInLink(actor, memberId, { baseUrl: baseUrl(), expectedEmail: plan.person.email });
  if (!sent.emailed) {
    // Nothing is known to have reached them, so it counts against neither limit.
    await refund(memberLimitKey(memberId));
    if (keyId) await refund(keyLimitKey(keyId));
    throw new ServiceError("invalid", sent.withheld ? "Email is limited to staff addresses here, so nothing was sent to them." : sent.unconfirmed ? "The email service did not answer, so the link may or may not have reached them. Ask them before sending another." : "The send failed, so no link reached them. Send it from their record in Harbour, signed in.");
  }
  return { person: plan.person, sentTo: plan.sentTo, expiresAt: sent.expiresAt };
}
