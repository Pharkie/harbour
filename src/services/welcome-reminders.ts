import { and, asc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, memberCommunications, memberOnboarding, members, memberships, passwordResetTokens } from "../db/schema/index.js";
import { isDiverting } from "../lib/email-only-to.js";
import { baseUrl } from "../lib/env.js";
import { nothingLeft, welcomeReminderDue, welcomeReminderKind, WELCOME_REMINDER_BATCH, WELCOME_REMINDER_FAILURES_MAX, WELCOME_REMINDER_KINDS, WELCOME_REMINDER_LAST_DAY, WELCOME_REMINDER_TRANSIENT_STOP, WELCOME_REMINDER_UNCONFIRMED, WELCOME_REMINDERS_FROM_DAY, type WelcomeFollowUp } from "../lib/welcome-reminders.js";
import { isEmailConfigured } from "./email.js";
import { serviceBlockFor } from "./email-suppression.js";
import { WELCOME_KIND, welcomeVars } from "./onboarding.js";
import { addWelcomeToken, endWelcomeTokens } from "./password-reset.js";
import { reachedAmong } from "./renewal-reminders.js";
import { resolveSystemEmail, sendSystemEmail } from "./system-emails.js";
import { mustSetUpTwoFactor } from "./two-factor.js";

/**
 * The reminders to people sent the cut-over welcome who have not set up: about
 * 2, 4 and 8 weeks after it (lib/welcome-reminders.ts), then nothing more.
 * Run daily (services/jobs.ts). A service email, like the welcome: it ignores
 * marketing consent and obeys the do-not-email list and EMAIL_ONLY_TO.
 *
 * "Set up" is a password, or the welcome journey finished.
 *
 * 🛑 A REMINDER IS CLAIMED BEFORE IT IS SENT: its `member_communications` row is
 * written first, under the member's lock, and taken back if the send fails. A
 * run that dies between the two leaves one reminder unsent, never one sent twice.
 */

type Sent = { welcomedAt: Date; lastAt: Date; reminders: { stage: number; at: Date; went: boolean }[] };

/** The welcome and reminders of each person the welcome really reached: one held
 *  back by EMAIL_ONLY_TO or a redirect never starts the clock. A held-back
 *  REMINDER still takes its stage while the mode is on, as other once-only sends
 *  do, so it is not tried again every day. */
async function welcomeMail(memberIds?: readonly string[]): Promise<Map<string, Sent>> {
  if (memberIds && memberIds.length === 0) return new Map();
  const kinds = [WELCOME_KIND, ...WELCOME_REMINDER_KINDS];
  const rows = await db
    .select({ memberId: memberCommunications.memberId, kind: memberCommunications.kind, sentAt: memberCommunications.sentAt, redirectedTo: memberCommunications.redirectedTo, body: memberCommunications.body })
    .from(memberCommunications)
    .where(and(inArray(memberCommunications.kind, kinds), memberIds ? inArray(memberCommunications.memberId, [...memberIds]) : undefined))
    .orderBy(asc(memberCommunications.sentAt));
  const reached = await reachedAmong(rows);
  const diverting = isDiverting();
  const out = new Map<string, Sent>();
  for (const r of rows) if (r.kind === WELCOME_KIND && reached(r) && !out.has(r.memberId)) out.set(r.memberId, { welcomedAt: r.sentAt, lastAt: r.sentAt, reminders: [] });
  for (const r of rows) {
    const s = out.get(r.memberId);
    if (!s || r.kind === WELCOME_KIND || !(diverting || reached(r))) continue;
    s.reminders.push({ stage: WELCOME_REMINDER_KINDS.indexOf(r.kind) + 1, at: r.sentAt, went: reached(r) && r.body !== WELCOME_REMINDER_UNCONFIRMED });
    if (r.sentAt > s.lastAt) s.lastAt = r.sentAt;
  }
  return out;
}

/** Of these people, who has set up. */
async function setUpAmong(memberIds: readonly string[]): Promise<Set<string>> {
  if (memberIds.length === 0) return new Set();
  const ids = [...memberIds];
  const [passwords, finished] = await Promise.all([
    db.select({ memberId: authCredentials.memberId }).from(authCredentials).where(and(eq(authCredentials.type, "password"), inArray(authCredentials.memberId, ids))),
    db.select({ memberId: memberOnboarding.memberId }).from(memberOnboarding).where(and(sql`${memberOnboarding.completedAt} is not null`, inArray(memberOnboarding.memberId, ids))),
  ]);
  return new Set([...passwords, ...finished].map((r) => r.memberId));
}

/** Everyone sent the welcome: when, whether they have set up, and when they were
 *  reminded. What People shows. No authorisation: the caller's. */
export async function welcomeFollowUps(memberIds?: readonly string[]): Promise<Map<string, WelcomeFollowUp>> {
  const mail = await welcomeMail(memberIds);
  const setUp = await setUpAmong([...mail.keys()]);
  return new Map(
    [...mail].map(([id, s]) => [id, { sentAt: s.welcomedAt.toISOString(), remindedAt: s.reminders.filter((r) => r.went).map((r) => r.at.toISOString()), setUp: setUp.has(id) }]),
  );
}

type Due = { memberId: string; email: string; firstName: string; stage: number; welcomedAt: Date };

/** Who is due a reminder today, oldest welcome first. A pure read. */
export async function collectDueWelcomeReminders(now: Date = new Date(), only?: string): Promise<Due[]> {
  // Still somebody the welcome is for: a current member, not merged away (erasure
  // removes the row), not archived.
  const rows = await db
    .selectDistinct({ memberId: members.id, email: members.email, firstName: members.firstName })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .where(
      and(
        eq(memberships.status, "active"),
        isNull(members.deletedAt),
        ne(members.filingState, "archived"),
        sql`exists (select 1 from ${memberCommunications} where ${memberCommunications.memberId} = ${members.id} and ${memberCommunications.kind} = ${WELCOME_KIND} and ${memberCommunications.sentAt} >= ${WELCOME_REMINDERS_FROM_DAY}::date - 1)`,
        only ? eq(members.id, only) : undefined,
      ),
    );
  const ids = rows.map((r) => r.memberId);
  const [mail, setUp] = await Promise.all([welcomeMail(ids), setUpAmong(ids)]);
  const due: Due[] = [];
  for (const r of rows) {
    const s = mail.get(r.memberId);
    if (!s || setUp.has(r.memberId)) continue;
    const stage = welcomeReminderDue({ welcomedAt: s.welcomedAt, sentStages: s.reminders.map((x) => x.stage), lastSentAt: s.lastAt, now });
    if (stage === null) continue;
    if (await serviceBlockFor(r.email)) continue;
    due.push({ memberId: r.memberId, email: r.email, firstName: r.firstName, stage, welcomedAt: s.welcomedAt });
  }
  return due.sort((a, b) => a.welcomedAt.getTime() - b.welcomedAt.getTime() || a.memberId.localeCompare(b.memberId));
}

export type WelcomeReminderResult = {
  emailLive: boolean;
  due: number;
  sent: number;
  failed: number;
  /** Failures counted by cause. Never SES's own words: they can hold an address. */
  causes: Record<string, number>;
  /** Claimed and never confirmed, within the reminder window: not sent again. */
  unconfirmed: number;
  /** Given up part way after transient failures in a row; the rest wait. */
  stopped: boolean;
};

/** Today's reminders, at most `WELCOME_REMINDER_BATCH`. */
export async function runWelcomeReminders(now: Date = new Date()): Promise<WelcomeReminderResult> {
  const result: WelcomeReminderResult = { emailLive: isEmailConfigured(), due: 0, sent: 0, failed: 0, causes: {}, unconfirmed: 0, stopped: false };
  if (!result.emailLive) return result;
  const due = await collectDueWelcomeReminders(now);
  result.due = due.length;
  const vars = due.length ? await welcomeVars(baseUrl()) : {};
  let transientInARow = 0;
  for (const d of due.slice(0, WELCOME_REMINDER_BATCH)) {
    try {
      const outcome = await sendOne(d, vars, now);
      if (outcome === "sent") {
        result.sent += 1;
        transientInARow = 0;
      }
    } catch (e) {
      const cause = e instanceof SendFailed ? e.message : "error";
      result.failed += 1;
      result.causes[cause] = (result.causes[cause] ?? 0) + 1;
      transientInARow = cause === "transient" ? transientInARow + 1 : 0;
      if (transientInARow >= WELCOME_REMINDER_TRANSIENT_STOP) {
        result.stopped = true;
        break;
      }
    }
  }
  result.unconfirmed = await db.$count(
    memberCommunications,
    and(inArray(memberCommunications.kind, WELCOME_REMINDER_KINDS), eq(memberCommunications.body, WELCOME_REMINDER_UNCONFIRMED), gte(memberCommunications.sentAt, new Date(now.getTime() - WELCOME_REMINDER_LAST_DAY * 86_400_000))),
  );
  return result;
}

/** The run in one line, counts only. */
export function welcomeReminderSummary(r: WelcomeReminderResult): string {
  const causes = Object.entries(r.causes).map(([cause, n]) => `${cause} ${n}`).join(", ");
  return `${r.due} due, ${r.sent} sent, ${r.failed} failed${causes ? ` (${causes})` : ""}, ${r.unconfirmed} not confirmed${r.stopped ? ", stopped early" : ""}`;
}

/** Whether the run should fail its job: it gave up, nothing went, or more than a
 *  few did not. */
export const welcomeReminderRunFailed = (r: WelcomeReminderResult): boolean => r.stopped || (r.failed > 0 && (r.sent === 0 || r.failed > WELCOME_REMINDER_FAILURES_MAX));

/** A send that did not succeed; the message is its cause, never SES's text. */
class SendFailed extends Error {}

async function sendOne(d: Due, vars: Record<string, string>, now: Date): Promise<"sent" | "skipped"> {
  const needsTwoFactor = await mustSetUpTwoFactor(d.memberId);
  const { subject } = await resolveSystemEmail("member-welcome-reminder", { vars: { ...vars, first_name: d.firstName } });
  // Judged again under the member's lock, the one setting a password takes, so
  // an overlapping run or a password set since the list was drawn sends nothing.
  const claim = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${d.memberId}, 0))`);
    const [still] = await collectDueWelcomeReminders(now, d.memberId);
    if (!still || still.stage !== d.stage) return null;
    const [row] = await tx
      .insert(memberCommunications)
      .values({ memberId: d.memberId, subject, body: WELCOME_REMINDER_UNCONFIRMED, channel: "email", kind: welcomeReminderKind(d.stage), sentBy: "system", sentAt: now })
      .returning({ id: memberCommunications.id });
    return { rowId: row!.id, to: still, token: await addWelcomeToken(tx, d.memberId) };
  });
  if (!claim) return "skipped";

  const url = `${baseUrl()}/welcome/${claim.token.token}`;
  // The address and name as read under the lock: either may have changed since
  // the list was drawn.
  const delivered = await sendSystemEmail("member-welcome-reminder", claim.to.email, { vars: { ...vars, first_name: claim.to.firstName }, ctaUrl: url, needsTwoFactor });
  const { result } = delivered;
  if (!result.ok) {
    // 🛑 UNDONE ONLY WHEN IT CERTAINLY DID NOT GO. A reply that timed out may
    // follow an accepted message, and undoing that would kill the link in their
    // inbox and send the same stage again.
    const notSent = result.reason === "not_configured" || result.reason === "no_recipients" || result.cause === "rejected" || result.cause === "throttled" || (result.cause === "transient" && nothingLeft(result.detail));
    if (notSent) {
      await db.delete(memberCommunications).where(eq(memberCommunications.id, claim.rowId));
      await db.delete(passwordResetTokens).where(eq(passwordResetTokens.id, claim.token.id));
    }
    throw new SendFailed(result.cause ?? result.reason);
  }
  // 🛑 The older links die only once the new one has really left: one that was
  // held back must not take the link in their inbox with it.
  await endWelcomeTokens(d.memberId, claim.token.id, result.withheld === true);
  // 🛑 THE KEPT COPY NEVER HOLDS THE LINK: staff read the timeline.
  await db.update(memberCommunications).set({ subject: delivered.subject, body: delivered.text.replaceAll(url, `${baseUrl()}/account`) }).where(eq(memberCommunications.id, claim.rowId));
  return "sent";
}
