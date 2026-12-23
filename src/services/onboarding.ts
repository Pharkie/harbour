import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, emailSuppressions, memberOnboarding, members, memberships } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { isOnboardingStep, type OnboardingStepKey } from "../lib/onboarding-steps.js";
import { isEmailConfigured } from "./email.js";
import { renewalCycleEnd } from "./member-wizard.js";
import { discardPasswordLink, issueWelcomeToken } from "./password-reset.js";
import { mustSetUpTwoFactor } from "./two-factor.js";
import { alreadySent, deliverReminder } from "./renewal-reminders.js";

/**
 * The cut-over welcome: one email, once, to every member who came across from
 * WordPress, carrying a link that is theirs alone.
 *
 * 🛑 IT IS TRANSACTIONAL, NOT A CAMPAIGN, AND THAT IS NOT A TECHNICALITY.
 * `services/campaigns.ts` filters audiences on `marketing_opt_in`, and many
 * members are opted out only because WordPress kept no record either way; sent
 * as a campaign, they would never receive the only key to their own account.
 * This is a service message about access to an existing membership.
 * `services/email.ts` does not read the marketing flag, and all of them get it.
 *
 * One suppression does still apply: a hard bounce or a complaint. Mailing a
 * known-dead address on the first day the sending domain is used spends
 * reputation the Society will need for the next twelve months.
 *
 * Dormancy-gated, so it reports rather than sends without SES; idempotent
 * through `member_communications`; and deliberately NOT on the daily job,
 * which would fire it the moment the keys land, possibly days before anybody
 * announces the move.
 */
export const WELCOME_KIND = "member-welcome";

/** `renewsOn` is the date the renewal reminders and the account card date this
 *  member's renewal by (`renewalCycleEnd`): the period end for a billed member,
 *  the anniversary for a life member. Null when there is nothing to date it off. */
export type WelcomeCandidate = { memberId: string; email: string; name: string; firstName: string; renewsOn: Date | null };

/**
 * Active members who have not been sent the welcome yet, soonest renewal first.
 *
 * **Active only**, deliberately. A lapsed or cancelled membership is a former
 * member, and an email telling them the Society has built them an account reads
 * as a renewal pitch wearing a service message's clothes. They keep the ordinary
 * route: `/forgot-password` once they have a password, and the office can issue
 * a link on request.
 *
 * 🛑 SOONEST RENEWAL FIRST, because the welcome goes out in waves (cut-over.md
 * §6a) and the renewal reminders do not wait for it: whoever renews next should
 * hear about the new site before they hear that their renewal is due. Members
 * with no renewal date come last; ties go by name, so the dry run and the send
 * list the same people in the same order.
 */
export async function collectWelcomeCandidates(now: Date = new Date()): Promise<WelcomeCandidate[]> {
  const rows = await db
    .selectDistinct({
      memberId: members.id,
      email: members.email,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(emailSuppressions, eq(emailSuppressions.email, members.email))
    .where(and(eq(memberships.status, "active"), isNull(members.deletedAt), isNull(emailSuppressions.email)));

  const due: WelcomeCandidate[] = [];
  for (const r of rows) {
    if (await alreadyWelcomed(r.memberId)) continue;
    const renewsOn = await renewalCycleEnd(r.memberId, now);
    due.push({ memberId: r.memberId, email: r.email, name: nameOf(r), firstName: r.firstName, renewsOn });
  }
  return due.sort(byRenewal);
}

function byRenewal(a: WelcomeCandidate, b: WelcomeCandidate): number {
  const at = a.renewsOn?.getTime() ?? Number.POSITIVE_INFINITY;
  const bt = b.renewsOn?.getTime() ?? Number.POSITIVE_INFINITY;
  if (at !== bt) return at < bt ? -1 : 1;
  return a.name.localeCompare(b.name, "en-GB") || a.email.localeCompare(b.email);
}

/** Which members one run of the send reaches. Neither set: everyone still due. */
export type WelcomeWaveOptions = {
  /** Exactly these addresses (a hand-picked wave), matched without regard to case. */
  only?: readonly string[];
  /** The next N still due, soonest renewal first. */
  limit?: number;
};

/** An address in an `only` list that this wave will not reach, and why. */
export type WelcomeWaveMiss = { email: string; reason: "already sent" | "suppressed" | "not an active member" | "no such member" };

export type WelcomeWave = { wave: WelcomeCandidate[]; misses: WelcomeWaveMiss[] };

/**
 * The members one run reaches, in the order it reaches them.
 *
 * 🛑 AN `only` ADDRESS IS NEVER DROPPED IN SILENCE. A hand-picked wave is a
 * list somebody chose name by name, so every address on it that will not be
 * sent comes back in `misses` with its reason.
 */
export async function welcomeWave(opts: WelcomeWaveOptions = {}, now: Date = new Date()): Promise<WelcomeWave> {
  const due = await collectWelcomeCandidates(now);
  if (opts.only === undefined) {
    return { wave: opts.limit === undefined ? due : due.slice(0, Math.max(0, opts.limit)), misses: [] };
  }

  const wanted = [...new Set(opts.only.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const dueByEmail = new Map(due.map((c) => [c.email.toLowerCase(), c]));
  const picked = new Set(wanted.filter((e) => dueByEmail.has(e)));
  const wave = due.filter((c) => picked.has(c.email.toLowerCase()));
  const missing = wanted.filter((e) => !picked.has(e));
  const misses = await explainMisses(missing);
  return { wave: opts.limit === undefined ? wave : wave.slice(0, Math.max(0, opts.limit)), misses };
}

/** Why each address is not due the welcome. */
async function explainMisses(emails: string[]): Promise<WelcomeWaveMiss[]> {
  if (emails.length === 0) return [];
  const found = await db
    .select({ id: members.id, email: sql<string>`lower(${members.email})` })
    .from(members)
    .where(and(inArray(sql`lower(${members.email})`, emails), isNull(members.deletedAt)));
  const idByEmail = new Map(found.map((m) => [m.email, m.id]));
  const suppressed = new Set(
    (await db.select({ email: sql<string>`lower(${emailSuppressions.email})` }).from(emailSuppressions).where(inArray(sql`lower(${emailSuppressions.email})`, emails))).map((r) => r.email),
  );
  const active = new Set(
    found.length === 0
      ? []
      : (
          await db
            .select({ memberId: memberships.memberId })
            .from(memberships)
            .where(and(eq(memberships.status, "active"), inArray(memberships.memberId, found.map((m) => m.id))))
        ).map((r) => r.memberId),
  );

  const misses: WelcomeWaveMiss[] = [];
  for (const email of emails) {
    const id = idByEmail.get(email);
    if (!id) misses.push({ email, reason: "no such member" });
    else if (!active.has(id)) misses.push({ email, reason: "not an active member" });
    else if (await alreadyWelcomed(id)) misses.push({ email, reason: "already sent" });
    else if (suppressed.has(email)) misses.push({ email, reason: "suppressed" });
    else misses.push({ email, reason: "not an active member" });
  }
  return misses;
}

/** The idempotency key for the whole send: one `member_communications` row per
 *  member. `alreadySent`, so a welcome that reached only the redirect address,
 *  or was held back by staff-only (a UAT run on the beta), stops counting once
 *  the mode is cleared. */
const alreadyWelcomed = (memberId: string): Promise<boolean> => alreadySent(memberId, WELCOME_KIND);

/** `unconfirmed`: SES did not answer, so the email may have gone. Logged as
 *  sent, so a re-run does not send a second one. */
export type WelcomeSendResult = { emailLive: boolean; due: number; sent: number; unconfirmed: number; failed: number };

/**
 * Send the welcome to one wave (`welcomeWave`): everyone still due it, unless
 * the options narrow it.
 *
 * The token is minted per member immediately before their send, so a run that
 * stops halfway leaves no unused links behind for people who were never mailed.
 */
export async function runWelcomeSend(opts: WelcomeWaveOptions = {}): Promise<WelcomeSendResult> {
  const { wave: due } = await welcomeWave(opts);
  if (!isEmailConfigured()) return { emailLive: false, due: due.length, sent: 0, unconfirmed: 0, failed: 0 };

  const vars = await welcomeVars(baseUrl());
  let sent = 0;
  let unconfirmed = 0;
  let failed = 0;
  for (const c of due) {
    const path = await issueWelcomeToken(c.memberId);
    // deliverReminder writes the member_communications row only on a successful
    // send, which is what makes a re-run resume rather than mail anyone twice.
    // 🛑 THE KEPT COPY NEVER HOLDS THE LINK: it sets the member's password for
    // ninety days, and staff read the timeline. It keeps the account's address.
    const outcome = await deliverReminder(
      { memberId: c.memberId, email: c.email, kind: WELCOME_KIND },
      { key: WELCOME_KIND, vars: { ...vars, first_name: c.firstName }, ctaUrl: `${baseUrl()}${path}`, keptCtaUrl: `${baseUrl()}/account`, needsTwoFactor: await mustSetUpTwoFactor(c.memberId) },
      { logUnconfirmed: true },
    );
    if (outcome.ok) {
      await markInvited(c.memberId);
      sent += 1;
    } else if (outcome.unconfirmed) {
      await markInvited(c.memberId);
      console.error(`[welcome] ${c.email}: sent, unconfirmed (${outcome.error})`);
      unconfirmed += 1;
    } else {
      await discardPasswordLink(path);
      // A human is watching this one run (scripts/ops/send-welcome.ts), so the
      // reason belongs on their terminal rather than in a per-kind summary.
      console.error(`[welcome] ${c.email}: ${outcome.error}`);
      failed += 1;
    }
  }
  return { emailLive: true, due: due.length, sent, unconfirmed, failed };
}

/**
 * The email's own numbers, read from the database at send time, and the
 * welcome page's address for a member to type in.
 *
 * 🛑 NEVER TYPED AS LITERALS. The archive grows, and a wrong count in a sent
 * email is the one place the Society cannot correct after the fact. The
 * address is this site's own: the beta's before cut-over, the apex after it.
 * `base` is the same base the email's button is built from, so the two never
 * name different hosts.
 */
export async function welcomeVars(base: string = baseUrl()): Promise<{ article_count: string; issue_count: string; welcome_address: string }> {
  const rows = await db.execute<{ articles: number; issues: number }>(
    sql`select (select count(*) from journal_articles) as articles, (select count(*) from journal_issues) as issues`,
  );
  const row = rows[0];
  const fmt = (n: unknown): string => Number(n ?? 0).toLocaleString("en-GB");
  return { article_count: fmt(row?.articles), issue_count: fmt(row?.issues), welcome_address: `${new URL(base).host}/welcome` };
}

async function markInvited(memberId: string): Promise<void> {
  const now = new Date();
  await db
    .insert(memberOnboarding)
    .values({ memberId, invitedAt: now, emailSentAt: now })
    .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { emailSentAt: now } });
}

/** Called when a welcome token is consumed and the first password is set. */
export async function markPasswordSet(memberId: string): Promise<void> {
  const now = new Date();
  await db
    .insert(memberOnboarding)
    .values({ memberId, passwordSetAt: now, step: "welcome" })
    .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { passwordSetAt: now, step: "welcome" } });
}

/**
 * Any other password-setting link (a staff or agent reset, a set-password
 * link) used by somebody the welcome was sent to (`invitedAt` or `emailSentAt`; a bare row from opening a wizard page is not an invitation): stamp the same column, so the
 * welcome's counts do not call them "not set". Nobody invited, nobody stamped,
 * and the step is left alone: only the welcome link starts the wizard.
 */
export async function markPasswordSetIfInvited(memberId: string): Promise<void> {
  await db
    .update(memberOnboarding)
    .set({ passwordSetAt: new Date() })
    .where(and(eq(memberOnboarding.memberId, memberId), isNull(memberOnboarding.passwordSetAt), or(isNotNull(memberOnboarding.invitedAt), isNotNull(memberOnboarding.emailSentAt))));
}

export type OnboardingState = {
  step: OnboardingStepKey | null;
  completedAt: Date | null;
  dismissedAt: Date | null;
  passwordSetAt: Date | null;
  /** What they ANSWERED about the directory. Null until the listing step asks. */
  wantsListing: boolean | null;
};

export async function getOnboardingState(memberId: string): Promise<OnboardingState | null> {
  const [row] = await db.select().from(memberOnboarding).where(eq(memberOnboarding.memberId, memberId)).limit(1);
  if (!row) return null;
  const step = row.step ?? undefined;
  return {
    step: isOnboardingStep(step) ? step : null,
    completedAt: row.completedAt,
    dismissedAt: row.dismissedAt,
    passwordSetAt: row.passwordSetAt,
    wantsListing: row.wantsListing,
  };
}

/**
 * "Not now." The member stops being asked; the wizard itself stays reachable,
 * because dismissing a prompt is not the same as refusing the thing it points at.
 *
 * 🛑 UNCALLED ON PURPOSE, not a loose end to tidy or raise again: the office has
 * no release control, and the way out of the welcome journey is to walk it,
 * which takes under a minute because every step is skippable
 * (docs/member-onboarding.md). What it writes is live: `requiredActionFor`
 * reads `dismissed_at` on every page a member opens, and
 * required-actions.integration.test.ts proves a dismissed member is let through.
 */
export async function dismissOnboarding(memberId: string): Promise<void> {
  const now = new Date();
  await db
    .insert(memberOnboarding)
    .values({ memberId, dismissedAt: now })
    .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { dismissedAt: now } });
}

/**
 * Is this member's cut-over journey still outstanding? A row, unfinished,
 * undismissed.
 *
 * It is the funnel's predicate: `owesCutOverWelcome`
 * (services/required-actions.ts) wraps it, and a member who owes the journey is
 * redirected to the wizard.
 *
 * 🛑 DO NOT USE IT ALONE TO DECIDE SOMEBODY OWES SOMETHING. A row is written
 * by merely opening a wizard page, which is why the funnel asks a stricter
 * question on top of this one. That note is on `owesCutOverWelcome` and is worth
 * reading before this predicate gains a second caller.
 */
export async function shouldPromptOnboarding(memberId: string): Promise<boolean> {
  const state = await getOnboardingState(memberId);
  if (!state) return false;
  return state.completedAt === null && state.dismissedAt === null;
}

/**
 * How far the cut-over has actually got. The office watches this rather than the
 * send log, because "sent" and "used" are the two different questions.
 */
export async function welcomeProgress(): Promise<{ invited: number; passwordSet: number; completed: number; withPassword: number }> {
  const [row] = await db
    .select({
      invited: sql<number>`count(*) filter (where ${memberOnboarding.emailSentAt} is not null)`,
      passwordSet: sql<number>`count(*) filter (where ${memberOnboarding.passwordSetAt} is not null)`,
      completed: sql<number>`count(*) filter (where ${memberOnboarding.completedAt} is not null)`,
    })
    .from(memberOnboarding);
  const [creds] = await db
    .select({ n: sql<number>`count(distinct ${authCredentials.memberId})` })
    .from(authCredentials)
    .where(and(eq(authCredentials.type, "password"), isNotNull(authCredentials.hashedPassword)));
  return {
    invited: Number(row?.invited ?? 0),
    passwordSet: Number(row?.passwordSet ?? 0),
    completed: Number(row?.completed ?? 0),
    withPassword: Number(creds?.n ?? 0),
  };
}

/** One run of the send, as `--progress` reports it. */
export type WelcomeWaveProgress = { sentAt: Date; invited: number; passwordSet: number; completed: number };

/** Sends further apart than this are separate waves. A wave of a few hundred
 *  takes minutes; waves are days apart. */
const WAVE_GAP_MS = 60 * 60_000;

/**
 * The welcome's waves so far, oldest first: each run of the send, told apart by
 * the gap between one member's `invited_at` and the next.
 *
 * Read from `member_onboarding` rather than recorded per run: `invited_at` is
 * written once, by the send itself (`markInvited`), so the waves are what was
 * actually sent, and a run that stopped and was re-run inside the hour is one wave.
 */
export async function welcomeWaves(): Promise<WelcomeWaveProgress[]> {
  const rows = await db
    .select({ invitedAt: memberOnboarding.invitedAt, passwordSetAt: memberOnboarding.passwordSetAt, completedAt: memberOnboarding.completedAt })
    .from(memberOnboarding)
    .where(isNotNull(memberOnboarding.invitedAt))
    .orderBy(asc(memberOnboarding.invitedAt));
  return groupIntoWaves(rows.map((r) => ({ invitedAt: r.invitedAt!, passwordSet: r.passwordSetAt != null, completed: r.completedAt != null })));
}

/** `welcomeWaves`' grouping, over rows already in `invitedAt` order. */
export function groupIntoWaves(rows: readonly { invitedAt: Date; passwordSet: boolean; completed: boolean }[], gapMs: number = WAVE_GAP_MS): WelcomeWaveProgress[] {
  const waves: WelcomeWaveProgress[] = [];
  let last: number | null = null;
  for (const r of rows) {
    const t = r.invitedAt.getTime();
    if (last === null || t - last > gapMs) waves.push({ sentAt: r.invitedAt, invited: 0, passwordSet: 0, completed: 0 });
    const w = waves[waves.length - 1]!;
    w.invited += 1;
    if (r.passwordSet) w.passwordSet += 1;
    if (r.completed) w.completed += 1;
    last = t;
  }
  return waves;
}
