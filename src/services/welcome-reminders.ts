import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, memberCommunications, memberOnboarding, members, memberships, passwordResetTokens } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { welcomeReminderDue, welcomeReminderKind, WELCOME_REMINDER_BATCH, WELCOME_REMINDER_KINDS, WELCOME_REMINDERS_FROM_DAY, type WelcomeFollowUp } from "../lib/welcome-reminders.js";
import { isEmailConfigured } from "./email.js";
import { serviceBlockFor } from "./email-suppression.js";
import { WELCOME_KIND, welcomeVars } from "./onboarding.js";
import { addWelcomeToken, endWelcomeTokens } from "./password-reset.js";
import { sentAmong } from "./renewal-reminders.js";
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

type Sent = { welcomedAt: Date; lastAt: Date; reminders: { stage: number; at: Date }[] };

/** The welcome and reminders each person has had, for those who had the welcome.
 *  A row held back by EMAIL_ONLY_TO or a redirect counts only while that mode
 *  is on, as the welcome's own once-only check reads it. */
async function welcomeMail(memberIds?: readonly string[]): Promise<Map<string, Sent>> {
  if (memberIds && memberIds.length === 0) return new Map();
  const kinds = [WELCOME_KIND, ...WELCOME_REMINDER_KINDS];
  const rows = await db
    .select({ memberId: memberCommunications.memberId, kind: memberCommunications.kind, sentAt: memberCommunications.sentAt })
    .from(memberCommunications)
    .where(and(inArray(memberCommunications.kind, kinds), memberIds ? inArray(memberCommunications.memberId, [...memberIds]) : undefined))
    .orderBy(asc(memberCommunications.sentAt));
  const counts = await sentAmong(rows);
  const out = new Map<string, Sent>();
  for (const r of rows) if (r.kind === WELCOME_KIND && counts(r) && !out.has(r.memberId)) out.set(r.memberId, { welcomedAt: r.sentAt, lastAt: r.sentAt, reminders: [] });
  for (const r of rows) {
    const s = out.get(r.memberId);
    if (!s || r.kind === WELCOME_KIND || !counts(r)) continue;
    s.reminders.push({ stage: WELCOME_REMINDER_KINDS.indexOf(r.kind) + 1, at: r.sentAt });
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
    [...mail].map(([id, s]) => [id, { sentAt: s.welcomedAt.toISOString(), remindedAt: s.reminders.map((r) => r.at.toISOString()), setUp: setUp.has(id) }]),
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

export type WelcomeReminderResult = { emailLive: boolean; due: number; sent: number; failed: number; firstError?: string };

/** Today's reminders, at most `WELCOME_REMINDER_BATCH`. */
export async function runWelcomeReminders(now: Date = new Date()): Promise<WelcomeReminderResult> {
  if (!isEmailConfigured()) return { emailLive: false, due: 0, sent: 0, failed: 0 };
  const due = await collectDueWelcomeReminders(now);
  const result: WelcomeReminderResult = { emailLive: true, due: due.length, sent: 0, failed: 0 };
  if (due.length === 0) return result;
  const vars = await welcomeVars(baseUrl());
  for (const d of due.slice(0, WELCOME_REMINDER_BATCH)) {
    try {
      const outcome = await sendOne(d, vars, now);
      if (outcome === "sent") result.sent += 1;
    } catch (e) {
      result.failed += 1;
      result.firstError ??= e instanceof Error ? e.message : String(e);
    }
  }
  return result;
}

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
      .values({ memberId: d.memberId, subject, channel: "email", kind: welcomeReminderKind(d.stage), sentBy: "system", sentAt: now })
      .returning({ id: memberCommunications.id });
    return { rowId: row!.id, token: await addWelcomeToken(tx, d.memberId) };
  });
  if (!claim) return "skipped";

  const url = `${baseUrl()}/welcome/${claim.token.token}`;
  let delivered: Awaited<ReturnType<typeof sendSystemEmail>>;
  try {
    delivered = await sendSystemEmail("member-welcome-reminder", d.email, { vars: { ...vars, first_name: d.firstName }, ctaUrl: url, needsTwoFactor });
    if (!delivered.result.ok) throw new Error(delivered.result.detail ? `${delivered.result.reason}: ${delivered.result.detail}` : delivered.result.reason);
  } catch (e) {
    await db.delete(memberCommunications).where(eq(memberCommunications.id, claim.rowId));
    await db.delete(passwordResetTokens).where(eq(passwordResetTokens.id, claim.token.id));
    throw e;
  }
  // 🛑 The older links die only once the new one has really left: one that was
  // held back must not take the link in their inbox with it.
  await endWelcomeTokens(d.memberId, claim.token.id, delivered.result.ok && delivered.result.withheld === true);
  // 🛑 THE KEPT COPY NEVER HOLDS THE LINK: staff read the timeline.
  await db.update(memberCommunications).set({ subject: delivered.subject, body: delivered.text.replaceAll(url, `${baseUrl()}/account`) }).where(eq(memberCommunications.id, claim.rowId));
  return "sent";
}
