import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailSuppressions, memberCommunications, members } from "../db/schema/index.js";
import { isAllowedSender, senderHeader } from "../lib/email-senders.js";
import { UUID_RE } from "../lib/ids.js";
import { ORG_NAME, ORG_SHORT_NAME } from "../lib/org.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { sendEmail } from "./email.js";
import { noticeEmail } from "./email-templates.js";
import { nameOf } from "../lib/member-name.js";

// Member communications: the CRM log of what we've sent a member. Recording is
// admin-only; a direct send goes through services/email.ts and is logged here
// only once SES has taken it.

// ── A staff member's one-off note to one member ──────────────────────────────
// Reinstates a direct send on the person record, deliberately NOT as a campaign.
// `915fb3a` removed the ad-hoc paths because emailing a SET of people bypassed
// campaign tracking and consent; that argument is about bulk. This is one staff
// member writing to one person about their own membership — correspondence, not
// a mailing — so it is transactional: no unsubscribe footer, and the marketing
// opt-out does not gate it (a renewal query still has to reach someone who has
// opted out of the newsletter). Deliverability suppression DOES gate it: a hard
// bounce or a complaint is about the address, and re-sending damages the domain
// for everybody.

/** The role mailbox this is sent from, plus the member it is going to — what the
 *  compose box needs before anyone types anything. */
export type DirectMessageTarget = {
  email: string;
  name: string;
  /** Set when the address is on the deliverability suppression list; the reason
   *  is why, so the box can say so instead of failing at the end. */
  suppressed: { reason: string; detail: string | null } | null;
};

export type DirectMessageResult = {
  id: string;
  /** Whether SES took it. False comes with an empty `id` and a `reason`
   *  (email off included): nothing was sent, so nothing was logged. */
  delivered: boolean;
  reason?: "not_configured" | "no_recipients" | "error";
  detail?: string;
};

async function loadRecipient(memberId: string) {
  const [m] = await db
    .select({
      id: members.id,
      email: members.email,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      filingState: members.filingState,
      deletedAt: members.deletedAt,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  return m;
}

async function suppressionFor(email: string) {
  const [s] = await db
    .select({ reason: emailSuppressions.reason, detail: emailSuppressions.detail })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.email, email))
    .limit(1);
  return s ? { reason: s.reason, detail: s.detail } : null;
}

/** Who a direct message would go to, and whether the address is sendable.
 *  people:write — the same gate as the history above it. */
export async function directMessageTarget(actor: Actor, memberId: string): Promise<DirectMessageTarget | null> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) return null;
  const m = await loadRecipient(memberId);
  if (!m || m.deletedAt) return null;
  return {
    email: m.email,
    name: nameOf(m),
    suppressed: await suppressionFor(m.email),
  };
}

/**
 * Send one staff-written note to one member and log it on their record.
 *
 * Logged only when SES takes it: a row on a member's history is an email they
 * received, the same rule as every other send path. Email being off is not a
 * send either, so nothing is logged and the sender is told it did not go, with
 * their words still in the box.
 */
export async function sendDirectMessage(
  actor: Actor,
  memberId: string,
  input: { from: string; subject: string; body: string },
): Promise<DirectMessageResult> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "Member not found.");

  const subject = input.subject.trim();
  const body = input.body.trim();
  if (!subject || !body) throw new ServiceError("invalid", "A subject and a message are both required.");
  // Fixed allowlist, never free text — the From is a Society identity or nothing.
  if (!isAllowedSender(input.from)) throw new ServiceError("invalid", `Choose one of ${ORG_SHORT_NAME}'s addresses to send from.`);

  const m = await loadRecipient(memberId);
  if (!m || m.deletedAt) throw new ServiceError("not_found", "Member not found.");
  if (!m.email) throw new ServiceError("invalid", "This person has no email address.");
  // Archiving stops the mailings — the Filing panel two sections down says so,
  // and a record that can still be emailed from would make that untrue.
  if (m.filingState === "archived") throw new ServiceError("invalid", "This record is archived. Reinstate it before writing to them.");

  const suppressed = await suppressionFor(m.email);
  if (suppressed) {
    throw new ServiceError(
      "invalid",
      suppressed.reason === "complaint"
        ? `${m.email} reported ${ORG_SHORT_NAME} mail as spam, so nothing may be sent to it.`
        : `${m.email} is bouncing, so nothing may be sent to it.`,
    );
  }

  // Signed by a PERSON, per the template's own rule (design Rev B §15): a note
  // from the office that nobody signed reads as machine mail. The role line is
  // the Society rather than the mailbox label, which would put "<short name> (general)"
  // under someone's name.
  let signOff: { name: string; role: string } | undefined;
  if (actor?.id && UUID_RE.test(actor.id)) {
    const [me] = await db
      .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(members)
      .where(eq(members.id, actor.id))
      .limit(1);
    const name = me ? nameOf(me) : "";
    if (name) signOff = { name, role: ORG_NAME };
  }

  const rendered = noticeEmail({ heading: subject, message: body, ...(signOff ? { signOff } : {}) });
  const res = await sendEmail({
    to: m.email,
    subject,
    html: rendered.html,
    text: rendered.text,
    from: senderHeader(input.from),
    // Replies belong in the shared mailbox it was sent from, not in the
    // no-reply default — the whole point of choosing an identity.
    replyTo: input.from,
  });
  if (!res.ok) return { id: "", delivered: false, reason: res.reason, ...(res.detail ? { detail: res.detail } : {}) };

  const [row] = await db
    .insert(memberCommunications)
    .values({
      memberId: m.id,
      channel: "email",
      kind: "direct",
      subject,
      // The staff member's own words, not the rendered template — this is what
      // the record shows under the subject, and the chrome would bury it.
      body,
      sentBy: actor?.id ?? null,
    })
    .returning({ id: memberCommunications.id });

  return { id: row!.id, delivered: true };
}
