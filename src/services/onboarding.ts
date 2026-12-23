import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { db, tryDatabaseSessionLock } from "../db/client.js";
import { authCredentials, memberCommunications, memberOnboarding, members, memberships } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { redirectTargets } from "../lib/email-redirect.js";
import { onlyTo } from "../lib/email-only-to.js";
import { isOnboardingStep, type OnboardingStepKey } from "../lib/onboarding-steps.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";
import { ServiceError } from "./authz.js";
import { isEmailConfigured, surelyNotSent } from "./email.js";
import { serviceBlockFor } from "./email-suppression.js";
import { renewalCycleEnd } from "./member-wizard.js";
import { discardPasswordLink, endWelcomeTokens, issueWelcomeToken } from "./password-reset.js";
import { mustSetUpTwoFactor } from "./two-factor.js";
import { alreadySent } from "./renewal-reminders.js";
import { resolveSystemEmail, sendSystemEmail } from "./system-emails.js";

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
 * One suppression does still apply, the one every service email obeys
 * (`stopsServiceEmail`): a permanent bounce or a complaint from our own sending.
 * A failure that only Mailchimp recorded does not hold the welcome back.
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
    .where(and(eq(memberships.status, "active"), isNull(members.deletedAt)));

  const due: WelcomeCandidate[] = [];
  for (const r of rows) {
    if (await alreadyWelcomed(r.memberId)) continue;
    if (await serviceBlockFor(r.email)) continue;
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
    else if (await serviceBlockFor(email)) misses.push({ email, reason: "suppressed" });
    else misses.push({ email, reason: "not an active member" });
  }
  return misses;
}

/** The idempotency key for the whole send: one `member_communications` row per
 *  member. `alreadySent`, so a welcome that reached only the redirect address,
 *  or was held back by staff-only (a UAT run on the beta), stops counting once
 *  the mode is cleared. */
const alreadyWelcomed = (memberId: string): Promise<boolean> => alreadySent(memberId, WELCOME_KIND);

/** `unconfirmed`: SES did not answer, so the email may have gone. It is not sent
 *  again, and `unconfirmedWelcomes` names it for somebody to check. `stopped`:
 *  why the run gave up part way, with the database's words in `error`. */
export type WelcomeSendResult = { emailLive: boolean; due: number; sent: number; unconfirmed: number; failed: number; stopped: null | "no answer" | "lock lost" | "error"; error?: string };

export type WelcomeOutcome = "sent" | "unconfirmed" | "failed";

/** This many people in a row whom SES did not answer, could not be reached for,
 *  or kept throttling, stop the run: the rest stay due. */
const SEND_STOP_AFTER = 3;

/** The waits before a throttled send is tried again, in milliseconds. */
const THROTTLE_PAUSES = [1_000, 2_000, 4_000];

export type WelcomeSendHooks = {
  /** Hears of each person as soon as SES has answered. */
  onOutcome?: (email: string, outcome: WelcomeOutcome, error?: string) => void;
  pause?: (ms: number) => Promise<unknown>;
};

/**
 * Send the welcome to one wave (`welcomeWave`): everyone still due it, unless
 * the options narrow it. One run at a time: a second is refused while the first
 * holds the lock. Refused too while mail is diverted, when no member would get it.
 *
 * 🛑 EACH PERSON IS CLAIMED BEFORE THEY ARE SENT, under their own lock and only
 * if they are still due: their `member_communications` row is written first and
 * taken back only if the email certainly did not leave, so a run that dies,
 * cannot write after SES accepted, or loses its lock never mails them again. One
 * claimed and never confirmed is in `unconfirmedWelcomes`.
 *
 * The token is minted per member immediately before their send, so a run that
 * stops halfway leaves no unused links behind for people who were never mailed.
 */
export async function runWelcomeSend(opts: WelcomeWaveOptions = {}, hooks: WelcomeSendHooks = {}): Promise<WelcomeSendResult> {
  if (!isEmailConfigured()) return { emailLive: false, due: (await welcomeWave(opts)).wave.length, sent: 0, unconfirmed: 0, failed: 0, stopped: null };
  const diverting = [onlyTo() ? "EMAIL_ONLY_TO" : null, redirectTargets().length ? "EMAIL_REDIRECT_TO" : null].filter(Boolean);
  if (diverting.length) throw new ServiceError("invalid", `${diverting.join(" and ")} is set, so members would not get the welcome. Clear it first. Nothing was sent.`);
  const run = await tryDatabaseSessionLock("welcome-send", (stillHeld) => sendWave(opts, hooks, stillHeld));
  if (!run.ran) throw new ServiceError("invalid", "Another welcome send is running. Nothing was sent by this one.");
  return run.value;
}

async function sendWave(opts: WelcomeWaveOptions, hooks: WelcomeSendHooks, stillHeld: () => Promise<boolean>): Promise<WelcomeSendResult> {
  const { onOutcome = () => {}, pause = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = hooks;
  // Listed under the lock, so nobody another run has just sent is on it.
  const { wave: due } = await welcomeWave(opts);
  const vars = await welcomeVars(baseUrl());
  const result: WelcomeSendResult = { emailLive: true, due: due.length, sent: 0, unconfirmed: 0, failed: 0, stopped: null };
  let unansweredInARow = 0;
  try {
    for (const c of due) {
      if (!(await stillHeld())) {
        result.stopped = "lock lost";
        break;
      }
      const theirs = { ...vars, first_name: c.firstName };
      const needsTwoFactor = await mustSetUpTwoFactor(c.memberId);
      const { subject } = await resolveSystemEmail("member-welcome", { vars: theirs });
      const claim = await claimWelcome(c.memberId, subject);
      if (!claim) continue;
      const url = `${baseUrl()}${claim.link.path}`;
      const send = () => sendSystemEmail("member-welcome", c.email, { vars: theirs, ctaUrl: url, needsTwoFactor });
      let delivered = await send();
      for (const ms of THROTTLE_PAUSES) {
        if (delivered.result.ok || delivered.result.cause !== "throttled") break;
        await pause(ms);
        delivered = await send();
      }
      const answer = delivered.result;
      unansweredInARow = !answer.ok && (answer.cause === "transient" || answer.cause === "throttled") ? unansweredInARow + 1 : 0;
      const error = answer.ok ? undefined : answer.detail ? `${answer.reason}: ${answer.detail}` : answer.reason;

      // A send the email setting held back reached nobody, so it is not one.
      const held = answer.ok && answer.withheld === true;
      if (held || surelyNotSent(answer)) {
        result.failed += 1;
        onOutcome(c.email, "failed", held ? "held back by the email setting" : error);
        await releaseWelcome(c.memberId, claim);
      } else {
        result[answer.ok ? "sent" : "unconfirmed"] += 1;
        onOutcome(c.email, answer.ok ? "sent" : "unconfirmed", error);
        if (answer.ok) {
          // 🛑 The older links die only once SES has confirmed the new one: an
          // unconfirmed send may never have left, and theirs must still work.
          await endWelcomeTokens(c.memberId, claim.link.id, false);
          // 🛑 THE KEPT COPY NEVER HOLDS THE LINK: it sets the member's password
          // for ninety days, and staff read the timeline. It keeps the account's
          // address.
          await db.update(memberCommunications).set({ subject: delivered.subject, body: delivered.text.replaceAll(url, `${baseUrl()}/account`) }).where(eq(memberCommunications.id, claim.rowId));
        }
      }
      if (unansweredInARow >= SEND_STOP_AFTER) {
        result.stopped = "no answer";
        break;
      }
    }
  } catch (e) {
    result.stopped = "error";
    // Drizzle's own message is the whole query; the database's words are its cause.
    result.error = e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e);
  }
  return result;
}

type WelcomeClaim = { rowId: string; link: { id: string; path: string }; before: { invitedAt: Date | null; emailSentAt: Date | null } | undefined };

/** Write that this person is being sent the welcome, unless they are no longer
 *  due it: judged under their lock, so two runs cannot both claim them. */
async function claimWelcome(memberId: string, subject: string): Promise<WelcomeClaim | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${memberId}, 0))`);
    if (await alreadyWelcomed(memberId)) return null;
    const link = await issueWelcomeToken(memberId, tx);
    const [row] = await tx
      .insert(memberCommunications)
      .values({ memberId, subject, body: WELCOME_UNCONFIRMED, channel: "email", kind: WELCOME_KIND, sentBy: "system" })
      .returning({ id: memberCommunications.id });
    const [before] = await tx.select({ invitedAt: memberOnboarding.invitedAt, emailSentAt: memberOnboarding.emailSentAt }).from(memberOnboarding).where(eq(memberOnboarding.memberId, memberId));
    // Invited with the row, so the counts agree with the rows whatever happens next.
    const now = new Date();
    await tx
      .insert(memberOnboarding)
      .values({ memberId, invitedAt: now, emailSentAt: now })
      .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { invitedAt: before?.invitedAt ?? now, emailSentAt: now } });
    return { rowId: row!.id, link, before };
  });
}

/** Take a claim back, all of it or none: the email certainly did not leave. */
async function releaseWelcome(memberId: string, claim: WelcomeClaim): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(memberCommunications).where(eq(memberCommunications.id, claim.rowId));
    await tx
      .update(memberOnboarding)
      .set({ invitedAt: claim.before?.invitedAt ?? null, emailSentAt: claim.before?.emailSentAt ?? null })
      .where(eq(memberOnboarding.memberId, memberId));
    await discardPasswordLink(claim.link.path, tx);
  });
}

/** Everyone whose welcome was claimed and never confirmed, and who has not set a
 *  password since: somebody has to ask them whether it arrived. */
export async function unconfirmedWelcomes(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ email: members.email })
    .from(memberCommunications)
    .innerJoin(members, eq(members.id, memberCommunications.memberId))
    .where(
      and(
        eq(memberCommunications.kind, WELCOME_KIND),
        eq(memberCommunications.body, WELCOME_UNCONFIRMED),
        isNull(members.deletedAt),
        sql`not exists (select 1 from ${authCredentials} where ${authCredentials.memberId} = ${members.id} and ${authCredentials.type} = 'password')`,
      ),
    )
    .orderBy(asc(members.email));
  return rows.map((r) => r.email);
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
 * written once, by the send itself (`claimWelcome`), so the waves are what was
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
