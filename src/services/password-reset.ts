import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, desc, eq, gt, inArray, isNull, ne, not, notInArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, authCredentials, contributions, events, members, passwordResetTokens, sessions } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";
import { passwordProblem } from "../lib/password-rules.js";
import { isBreachedPassword } from "./breached-passwords.js";
import { TOKEN_TTL_BY_PURPOSE, type TokenPurpose } from "../lib/reset-links.js";
import { UUID_RE } from "../lib/ids.js";
import { recordAudit } from "./audit.js";
import { hashPassword } from "./auth.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { claimEmail, settleClaim } from "./email-claim.js";
import { canSignIn, purchaseRestoreVerdict, reinstateMemberForPurchase, restorablePurchase } from "./member-archive.js";
import { hasCurrentMembership } from "./membership-check.js";
import { clearAccountLimits, clearLimit, consume, isLimited } from "./rate-limit.js";
import { serviceBlockFor } from "./email-suppression.js";
import { SUPPRESSED_DETAIL } from "./ses.js";
import { surelyNotSent } from "./email.js";
import { resolveSystemEmail, sendSystemEmail } from "./system-emails.js";
import { mustSetUpTwoFactor } from "./two-factor.js";

// Forgot-password reset. Mirrors the session model: a random token goes in the
// emailed link, only its SHA-256 hash is stored. Tokens are single-use and
// short-lived. requestPasswordReset never reveals whether an email exists (no
// account enumeration) — it always resolves the same way.

const tokenId = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * How long a token lives is decided by what it is FOR, which is why `purpose` is
 * on the row rather than implied by the caller. The numbers themselves live in
 * client-safe `lib/reset-links.ts`, with the sentences derived from them — the
 * admin island states the reset lifetime in its send confirmation and cannot
 * import this module.
 *
 * A ninety-day `welcome` link is not protecting much while it is alive: until it
 * is used the account has no password at all, so what a leaked link reaches is an
 * account nobody else can open either. It is single-use, only its hash is stored,
 * and consuming it deletes every session on the account. Past ninety days the link
 * outlives any memory of the email that carried it, and `/welcome/<token>` answers
 * an expired one by offering to send a fresh link to the address on file rather
 * than by dead-ending.
 */
export { TOKEN_TTL_BY_PURPOSE, type TokenPurpose };

const TOKEN_TTL = TOKEN_TTL_BY_PURPOSE.reset;

/** How many reset or welcome emails one person can be sent in a day from the
 *  public forms. The welcome count is shared with `/api/welcome/resend`. */
const LINKS_PER_DAY = 3;
const DAY_SECONDS = 24 * 60 * 60;

/**
 * The purposes whose link sets a password. Every purpose shares this table, so
 * each door names the ones it opens for.
 *
 * 🛑 `verify` is NOT one. The free-year "confirm your email address" link lives
 * seven days and nobody sent it as a password link; opened at
 * `/reset-password/<token>` it must set nothing.
 */
export const PASSWORD_PURPOSES = ["reset", "set-password", "welcome", "restore"] as const satisfies readonly TokenPurpose[];

/** What a newer password link replaces: every link the person holds, `verify`
 *  included because it signs its opener in, but the one that only confirms an
 *  address, and `restore`.
 *
 *  🛑 A `restore` link is an archived record's only way in: no other link brings
 *  the record back. It works on nothing else (`resetPassword`), so leaving it
 *  once the record is back opens nothing. */
const linksReplacedFor = (memberId: string) => and(eq(passwordResetTokens.memberId, memberId), notInArray(passwordResetTokens.purpose, ["confirm-address", "restore"]));

const isPurpose = (value: string, among: readonly TokenPurpose[]): value is TokenPurpose => (among as readonly string[]).includes(value);

// "common" is distinct from "weak" on purpose: telling somebody their password
// is too SHORT when it is actually too GUESSABLE sends them to add a digit to
// "password", which fixes nothing.
export type ResetResult = "ok" | "invalid" | "weak" | "common" | "breached";

/**
 * The member id comes back on success so the caller can decide what happens
 * next. `/welcome` signs them straight in — they have just proved they hold the
 * link AND chosen the password, so sending them to a sign-in form to type it
 * again is a step that tests nothing.
 */
export type ResetOutcome = { result: ResetResult; memberId?: string; purpose?: TokenPurpose };

/**
 * Issue a reset link for the email if it maps to a person on file.
 * Always resolves (caller shows the same "if it exists, we've sent a link"
 * regardless). Emails the link via SES when configured; otherwise it's a
 * no-op beyond recording the token.
 *
 * 🛑 A PERSON WITH NO PASSWORD YET GETS THE SAME LINK, and it sets their first
 * one (`resetPassword` creates the credential). Somebody on file from a guest
 * booking, a mailing-list sign-up or a place alert has never had a password,
 * and "Forgot your password?" is the only way in the sign-in page offers them.
 * The link goes only to the address on file, so it proves the address as
 * every other reset does.
 *
 * 🛑 AN ARCHIVED RECORD IS SENT NOTHING it could not use: sign-in would refuse
 * what a reset link set. The one exception is somebody whose journal or
 * recording purchase may restore the record (`sendFreshRestoreLink`). The page answers the same for
 * every address.
 */
export async function requestPasswordReset(email: string, opts: { baseUrl: string }): Promise<void> {
  const normalised = email.trim().toLowerCase();
  if (!normalised) return;
  const [m] = await db.select({ id: members.id, firstName: members.firstName, filingState: members.filingState }).from(members).where(and(eq(members.email, normalised), isNull(members.deletedAt))).limit(1);
  if (!m) return;
  if (!canSignIn(m)) return sendFreshRestoreLink(m.id, normalised, opts);
  // Per person as well as per IP (the route's limit), so a stranger rotating
  // IPs cannot fill one inbox with reset emails. Silent, like the route's.
  if (!(await consume(`reset-to:${m.id}`, LINKS_PER_DAY, DAY_SECONDS))) return;

  // Anybody can ask for a reset for any address, so a request adds a link and
  // ends none: every live link already with the member keeps working, and past
  // the cap nothing more is sent (`addPublicLinkToken`).
  const token = await addPublicLinkToken(m.id, "reset");
  if (!token) return;

  const link = `${opts.baseUrl}/reset-password/${token}`;
  await sendSystemEmail("password-reset", normalised, { vars: { first_name: m.firstName }, ctaUrl: link });
}

/**
 * A paid, unrefunded purchase that may still restore this record
 * (`purchaseRestoreVerdict`, the rule the first link was sent under) sends a
 * fresh restoring link for the newest one: the first lasts seven days, and an
 * expired one sends its holder here. A repeat of something already held
 * (`secondPaymentOf`) is to be given back, so no link is tied to it. The send
 * goes on the record, as the first does. Any other archived record gets nothing;
 * the office was told at the purchase. Earlier links stay live, so a stranger
 * asking cannot end the one the buyer holds.
 */
async function sendFreshRestoreLink(memberId: string, email: string, opts: { baseUrl: string }): Promise<void> {
  const [bought] = await db
    .select({ id: contributions.id, type: contributions.type, metadata: contributions.metadata })
    .from(contributions)
    .where(and(eq(contributions.memberId, memberId), eq(contributions.status, "succeeded"), restorablePurchase(), sql`${contributions.metadata}->>'secondPaymentOf' is null`))
    .orderBy(desc(contributions.createdAt), desc(contributions.id))
    .limit(1);
  if (!bought || (await purchaseRestoreVerdict(memberId, bought.id)) !== "restore") return;
  if (!(await consume(`reset-to:${memberId}`, LINKS_PER_DAY, DAY_SECONDS))) return;
  const token = await addPublicLinkToken(memberId, "restore", { restores: { sentTo: email, contributionId: bought.id } });
  if (token) await sendPurchaseAccessEmail(email, `/reset-password/${token}`, opts, await restoreEmail(bought), { memberId, ref: `restore-link:${bought.id}:${randomUUID()}` });
}

/**
 * Issue a set-password token for a member directly (no email, no existing-
 * credential requirement) for account messages that replace earlier links.
 * Returns the path to link to.
 */
export async function issueSetPasswordToken(memberId: string, { keepEarlier = false } = {}): Promise<string> {
  if (!keepEarlier) await db.delete(passwordResetTokens).where(linksReplacedFor(memberId));
  const token = randomBytes(32).toString("base64url");
  await db.insert(passwordResetTokens).values({ id: tokenId(token), memberId, expiresAt: new Date(Date.now() + TOKEN_TTL_BY_PURPOSE["set-password"]), purpose: "set-password" });
  return `/reset-password/${token}`;
}

/** Does this person have a password to sign in with? */
export async function hasPassword(memberId: string): Promise<boolean> {
  const [cred] = await db
    .select({ id: authCredentials.id })
    .from(authCredentials)
    .where(and(eq(authCredentials.memberId, memberId), eq(authCredentials.type, "password")))
    .limit(1);
  return cred != null;
}

/**
 * The address on a person's record, while they have no password; null once they
 * have one. What /forgot-password shows and sends to when they are signed in:
 * read here, never from the request.
 */
export async function emailWithoutPassword(memberId: string): Promise<string | null> {
  if (await hasPassword(memberId)) return null;
  const [m] = await db.select({ email: members.email }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
  return m?.email ?? null;
}

/**
 * Has this person had the day's links from the public form? Read only: the count
 * itself is `requestPasswordReset`'s, on the queue.
 */
export async function linkRequestsSpent(memberId: string): Promise<boolean> {
  return isLimited(`reset-to:${memberId}`, LINKS_PER_DAY, DAY_SECONDS);
}

/**
 * Where an email's "Go to your account" takes a member: the account, or, while
 * they have no password, a set-password link (anybody who joined signed out:
 * `startJoin` takes no password). `setsPassword` says which,
 * so a caller that keeps a copy of the email can leave the link out of it.
 *
 * 🛑 Issuing the link REPLACES their outstanding tokens; the email carrying it
 * is the one they will open.
 */
export async function accountPathFor(memberId: string, opts: { keepEarlier?: boolean } = {}): Promise<{ path: string; setsPassword: boolean }> {
  if (await hasPassword(memberId)) return { path: "/account", setsPassword: false };
  return { path: await issueSetPasswordToken(memberId, opts), setsPassword: true };
}

/** After the email carrying `keptPath` went: the links made before it end. */
export async function endEarlierLinks(memberId: string, keptPath: string): Promise<void> {
  const kept = tokenId(keptPath.split("/").pop() ?? "");
  // Compared in the database: a JavaScript date drops the microseconds.
  await db.delete(passwordResetTokens).where(and(linksReplacedFor(memberId), sql`${passwordResetTokens.createdAt} < (select created_at from password_reset_tokens where id = ${kept})`));
}

/**
 * The cut-over welcome link. Ninety days, single-use, and it lands on
 * `/welcome/<token>` rather than the reset screen, because what follows setting
 * the password is the wizard rather than a sign-in form.
 *
 * It goes beside whatever the member holds. A send ends the older welcome links
 * only once SES has confirmed its own email (`endWelcomeTokens`), keeps both
 * while that is unanswered, and drops this one when it certainly has not left.
 */
export async function issueWelcomeToken(memberId: string, tx: Pick<typeof db, "insert"> = db): Promise<{ id: string; path: string }> {
  const token = randomBytes(32).toString("base64url");
  const id = tokenId(token);
  await tx.insert(passwordResetTokens).values({ id, memberId, expiresAt: new Date(Date.now() + TOKEN_TTL_BY_PURPOSE.welcome), purpose: "welcome" });
  return { id, path: `/welcome/${token}` };
}

/** After the email carrying `keptId` was sent, the welcome links made before it
 *  end: never a password reset, nor a link asked for since. Held back instead,
 *  the new one does. */
export async function endWelcomeTokens(memberId: string, keptId: string, heldBack: boolean): Promise<void> {
  // Compared in the database: a JavaScript date drops the microseconds.
  const older = sql`${passwordResetTokens.createdAt} < (select created_at from password_reset_tokens where id = ${keptId})`;
  await db.delete(passwordResetTokens).where(heldBack ? eq(passwordResetTokens.id, keptId) : and(eq(passwordResetTokens.memberId, memberId), eq(passwordResetTokens.purpose, "welcome"), older));
}

/** How many unexpired links of one kind a member can hold at once from the public doors. */
const LIVE_LINKS_MAX = 5;

/**
 * A further link for a member, added beside the ones they already hold. Used by
 * the public doors, where the person asking is not known to be the member.
 * Every other unexpired link on the account keeps working, and only a spent
 * or expired link of the same kind is cleared. At `LIVE_LINKS_MAX` live links
 * of the kind nothing is added (null):
 * the member already holds working ones. Whichever link is used first ends the
 * others (`resetPassword`).
 *
 * Runs under the member's advisory lock, the one `resetPassword` takes, so
 * concurrent requests cannot pass the cap, and `requireNoPassword` is judged
 * after any password was set rather than before.
 */
async function addPublicLinkToken(memberId: string, purpose: "reset" | "welcome" | "set-password" | "restore", opts: { requireNoPassword?: boolean; restores?: { sentTo: string; contributionId: string } } = {}): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${memberId}, 0))`);
    if (opts.requireNoPassword || purpose === "set-password") {
      const [cred] = await tx.select({ id: authCredentials.id }).from(authCredentials).where(and(eq(authCredentials.memberId, memberId), eq(authCredentials.type, "password"))).limit(1);
      if (cred) return null;
    }
    const ofKind = and(eq(passwordResetTokens.memberId, memberId), eq(passwordResetTokens.purpose, purpose))!;
    const live = and(isNull(passwordResetTokens.usedAt), gt(passwordResetTokens.expiresAt, sql`now()`))!;
    if (purpose === "set-password") {
      // A link they were sent to get in with. Not a `reset`: anybody can ask for
      // one, or staff copy one, and it lasts an hour. Senders of these two drop
      // the link when its email does not leave (`discardPasswordLink`).
      const [held] = await tx.select({ id: passwordResetTokens.id }).from(passwordResetTokens)
        .where(and(eq(passwordResetTokens.memberId, memberId), inArray(passwordResetTokens.purpose, ["welcome", "set-password"]), live)).limit(1);
      if (held) return null;
    }
    await tx.delete(passwordResetTokens).where(and(ofKind, not(live)));
    const held = await tx.select({ id: passwordResetTokens.id }).from(passwordResetTokens).where(and(ofKind, live));
    if (held.length >= LIVE_LINKS_MAX) return null;
    const token = opts.restores ? newRestoreToken(opts.restores.contributionId) : randomBytes(32).toString("base64url");
    await tx.insert(passwordResetTokens).values({ id: tokenId(token), memberId, sentTo: opts.restores?.sentTo, expiresAt: new Date(Date.now() + TOKEN_TTL_BY_PURPOSE[purpose]), purpose });
    return token;
  });
}

/**
 * The link a buyer whose record is archived is emailed: setting a
 * password with it brings the record back (`resetPassword`). It is for the
 * address it was sent to only, and for the purchase it was sent for: the token
 * opens with that contribution's id, which the stored hash of the whole token
 * vouches for.
 */
export async function issueRestoreToken(memberId: string, sentTo: string, contributionId: string): Promise<string> {
  const token = newRestoreToken(contributionId);
  await db.insert(passwordResetTokens).values({ id: tokenId(token), memberId, sentTo, expiresAt: new Date(Date.now() + TOKEN_TTL_BY_PURPOSE.restore), purpose: "restore" });
  return `/reset-password/${token}`;
}

const newRestoreToken = (contributionId: string) => contributionId.replaceAll("-", "") + randomBytes(32).toString("base64url");

/** The purchase a `restore` token was issued for, or null. */
function purchaseOf(token: string): string | null {
  const id = token.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return UUID_RE.test(id) ? id : null;
}

/** End the one link at `path` (`/reset-password/<token>`, `/welcome/<token>`): its email did not leave. */
export async function discardPasswordLink(path: string, tx: Pick<typeof db, "delete"> = db): Promise<void> {
  await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.id, tokenId(path.slice(path.lastIndexOf("/") + 1))));
}

/**
 * Which email carries a restoring link for this purchase: the journal's, or for
 * an event recording its own.
 */
export async function restoreEmail(c: { type: string; metadata: Record<string, unknown> | null }): Promise<AccessEmail> {
  if (c.type !== "event_ticket") return JOURNAL_ACCESS;
  const eventId = typeof c.metadata?.eventId === "string" && UUID_RE.test(c.metadata.eventId) ? c.metadata.eventId : null;
  const [ev] = eventId ? await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1) : [];
  return { key: "recording-access", vars: { event_title: ev?.title ?? "the event" } };
}

type AccessEmail = { key: "purchase-access" | "recording-access"; vars: Record<string, string> };
const JOURNAL_ACCESS: AccessEmail = { key: "purchase-access", vars: {} };

/**
 * A journal purchase emails a password link to a buyer who can sign in, has no
 * password and holds no link already sent to them. A link whose email did not leave is
 * dropped, so their next purchase sends one.
 */
export async function sendPurchaseAccessLink(memberId: string, email: string, opts: { baseUrl: string }): Promise<void> {
  // An archived record cannot sign in, so a password would open nothing. The
  // browser they paid in still reads what they bought (purchase-grant.ts).
  const [m] = await db.select({ filingState: members.filingState }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m || !canSignIn(m)) return;
  const token = await addPublicLinkToken(memberId, "set-password");
  if (token) await sendPurchaseAccessEmail(email, `/reset-password/${token}`, opts);
}

/** Send the access email carrying `path`; a link that did not leave is
 *  dropped. With `log`, the send goes on that member's record, without the
 *  link, which opens the account (services/email-claim.ts). */
async function sendPurchaseAccessEmail(email: string, path: string, opts: { baseUrl: string }, mail: AccessEmail = JOURNAL_ACCESS, log?: { memberId: string; ref: string }): Promise<void> {
  const url = `${opts.baseUrl}${path}`;
  let left = false;
  try {
    const claim = log && (await claimEmail({ memberId: log.memberId, kind: log.ref, subject: (await resolveSystemEmail(mail.key, { vars: mail.vars, ctaUrl: url })).subject, externalRef: log.ref }));
    const { result, text } = await sendSystemEmail(mail.key, email, { vars: mail.vars, ctaUrl: url });
    left = !surelyNotSent(result) && !(result.ok && result.withheld === true);
    if (claim) await settleClaim(claim, result, text.replaceAll(url, ""));
  } finally {
    if (!left) await discardPasswordLink(path);
  }
}

/**
 * Staff-initiated reset from the member record. Two routes, ONE token:
 * `send` emails the link to the address on file and never returns it
 * (`emailSignInLink`, which also sets its lifetime); `copy` returns it, always
 * with the ordinary reset hour, for the office to carry by whatever channel
 * works, and sends nothing.
 *
 * 🛑 This is the ONLY staff password control. There is deliberately no way for
 * staff to SET a member's password: a staff-set password the member must change
 * is the same one-time secret as this link, carried by voice, and costs a schema
 * flag and a sign-in interception to make safe (docs/next.md).
 *
 * Unlike `requestPasswordReset` this does NOT require an existing credential.
 * A member who has never signed in is exactly who staff are most often ringing
 * about.
 *
 * No enumeration guard here, deliberately: the caller already holds the member
 * record, so the route answers nothing the screen has not.
 */
export async function issueAdminResetLink(actor: Actor, memberId: string, opts: { baseUrl: string; route: "send" | "copy" }): Promise<{ link: string | null; emailed: boolean; withheld?: boolean; unconfirmed?: boolean; suppressed?: "bounce" | "complaint" | "manual" | null; email: string; purpose: "reset" | "set-password" }> {
  assertSuperadmin(actor);
  if (opts.route === "send") {
    const sent = await emailSignInLink(actor, memberId, { baseUrl: opts.baseUrl });
    return { link: null, emailed: sent.emailed, withheld: sent.withheld, unconfirmed: sent.unconfirmed, suppressed: sent.suppressed, email: sent.email, purpose: sent.purpose };
  }
  const [m] = await db
    .select({ id: members.id, email: members.email })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");

  await db.delete(passwordResetTokens).where(linksReplacedFor(m.id));
  const token = randomBytes(32).toString("base64url");
  await db.insert(passwordResetTokens).values({ id: tokenId(token), memberId: m.id, expiresAt: new Date(Date.now() + TOKEN_TTL), purpose: "reset" });
  const link = `${opts.baseUrl}/reset-password/${token}`;

  // Copying is the more serious of the two and the audit line is the whole of
  // its safety story: it puts something that opens the account on a staff
  // screen, where emailing it reaches only the member. Both are recorded, and
  // the trail says WHICH — "sent" and "copied" answer different questions when
  // a member disputes a change.
  //
  // 🛑 The TOKEN is never in `detail`, and must never be: an audit row an admin
  // can read would otherwise be a live credential for however long it lives.
  await recordAudit({
    actor,
    action: "member.password_reset_link",
    subjectId: m.id,
    subjectLabel: "reset link copied by staff",
    detail: { route: "copy", emailed: false },
  });

  return { link, emailed: false, email: m.email, purpose: "reset" };
}

/**
 * Email a member the link to set or reset their password, to the address on
 * file, and nothing else: the link is returned to nobody. The one rule behind
 * the staff "Send password reset link" and the agent tool `send_sign_in_link`.
 *
 * 🛑 THE LIFETIME FOLLOWS WHAT THE MEMBER HAS. Somebody who has never set a
 * password (an invited member still owing their welcome, which may be sitting in
 * a junk folder) gets a `set-password` link, seven days, in the email that says
 * so. Somebody who has one gets the ordinary reset hour. Who may call this is
 * the caller's gate (`assertSuperadmin`, or the key's own in
 * services/agent-sign-in-link.ts), not this function's.
 *
 * 🛑 NEITHER THE LINK NOR THE TOKEN IS RETURNED, LOGGED OR AUDITED: the answer
 * says where it went and when it runs out.
 */
export async function emailSignInLink(
  actor: Actor,
  memberId: string,
  opts: { baseUrl: string; /** The address the caller checked: refused if the record's has moved since. */ expectedEmail?: string },
): Promise<{ emailed: boolean; unconfirmed: boolean; withheld: boolean; suppressed: "bounce" | "complaint" | "manual" | null; email: string; expiresAt: Date; purpose: "reset" | "set-password" }> {
  const [m] = await db
    .select({ id: members.id, email: members.email, firstName: members.firstName })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");
  if (opts.expectedEmail !== undefined && opts.expectedEmail !== m.email) throw new ServiceError("invalid", "Their address changed while this was being sent. Nothing was sent; try again.");

  const purpose = (await hasPassword(m.id)) ? "reset" : "set-password";
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + TOKEN_TTL_BY_PURPOSE[purpose]);
  await db.insert(passwordResetTokens).values({ id: tokenId(token), memberId: m.id, expiresAt, purpose });

  const { result } = await sendSystemEmail(purpose === "reset" ? "password-reset" : "set-password-link", m.email, {
    vars: { first_name: m.firstName },
    ctaUrl: `${opts.baseUrl}/reset-password/${token}`,
  });
  const withheld = result.ok && result.withheld === true;
  const emailed = result.ok && !withheld;
  // SES did not answer: the person may hold it, so its link has to work.
  const unconfirmed = !result.ok && !surelyNotSent(result);
  const suppressed = !result.ok && result.detail === SUPPRESSED_DETAIL ? (await serviceBlockFor(m.email))?.reason ?? null : null;
  // 🛑 The older links die only once a new one has really left: a failed or
  // withheld send must not destroy a live welcome link in the member's inbox,
  // and its own unsent token is no use to anyone.
  if (emailed) await db.delete(passwordResetTokens).where(and(linksReplacedFor(m.id), ne(passwordResetTokens.id, tokenId(token))));
  else if (!unconfirmed) await db.delete(passwordResetTokens).where(eq(passwordResetTokens.id, tokenId(token)));

  await recordAudit({
    actor,
    action: "member.password_reset_link",
    subjectId: m.id,
    subjectLabel: `${purpose === "reset" ? "reset" : "set-password"} link ${emailed ? "emailed to" : unconfirmed ? "possibly sent to" : "not sent to"} ${m.email}`,
    detail: { route: "send", emailed, ...(unconfirmed ? { unconfirmed: true } : {}), ...(withheld ? { withheld: true } : {}), purpose },
  });

  return { emailed, unconfirmed, withheld, suppressed, email: m.email, expiresAt, purpose };
}

export type ResetTokenState = "live" | "expired" | "used" | "unknown";

export type ResetTokenLookup = {
  state: ResetTokenState;
  /** Present for every state but `unknown` — an expired token still says who it was for. */
  member?: { id: string; name: string; email: string };
  expiresAt?: Date;
  purpose?: TokenPurpose;
};

/**
 * Read a token WITHOUT consuming it.
 *
 * `/welcome/<token>` answers every state with something the member can act on,
 * including an expired token: the expired page offers one button that mails a
 * fresh link to the address on file. Never to a typed address, because a form
 * that emails wherever it is told is an enumeration oracle and a phishing
 * surface.
 *
 * `/reset-password/<token>` wants the expiry so it states the real lifetime: a
 * set-password link lives far longer than a reset link.
 *
 * 🛑 `purposes` names the links this door opens for. A token of any other
 * purpose answers `unknown`, so no page reports on, resends or acts on a link
 * meant for a different door.
 */
export async function lookupResetToken(token: string, purposes: readonly TokenPurpose[]): Promise<ResetTokenLookup> {
  if (!token) return { state: "unknown" };
  const [row] = await db
    .select({
      usedAt: passwordResetTokens.usedAt,
      expiresAt: passwordResetTokens.expiresAt,
      purpose: passwordResetTokens.purpose,
      id: passwordResetTokens.id,
      sentTo: passwordResetTokens.sentTo,
      memberId: members.id,
      email: members.email,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(passwordResetTokens)
    .innerJoin(members, eq(members.id, passwordResetTokens.memberId))
    .where(and(eq(passwordResetTokens.id, tokenId(token)), isNull(members.deletedAt)))
    .limit(1);
  if (!row || !isPurpose(row.purpose, purposes)) return { state: "unknown" };
  if ((row.purpose === "verify" || row.purpose === "confirm-address" || row.purpose === "restore") && !(await linkStillForAddress(row))) return { state: "unknown" };
  const member = { id: row.memberId, name: nameOf(row), email: row.email };
  const base = { member, expiresAt: row.expiresAt, purpose: row.purpose };
  if (row.usedAt) return { state: "used", ...base };
  if (row.expiresAt.getTime() < Date.now()) return { state: "expired", ...base };
  return { state: "live", ...base };
}

/**
 * Is a `verify`, `confirm-address` or `restore` link still for the address on the record?
 * The link proves the inbox it went to and no other, however the address was
 * changed since. One with no address was made by the previous app version: good
 * only while no address change has been recorded since it was made.
 */
export async function linkStillForAddress(link: { id: string; memberId: string; email: string; sentTo: string | null }): Promise<boolean> {
  if (link.sentTo != null) return link.sentTo.toLowerCase() === link.email.toLowerCase();
  const [changed] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.subjectId, link.memberId), eq(auditLog.action, "member.email_changed"), sql`${auditLog.createdAt} > (select created_at from password_reset_tokens where id = ${link.id})`))
    .limit(1);
  return !changed;
}

/**
 * Email a welcome link to whoever owns this address, if anybody does.
 *
 * 🛑 It resolves the same way whether or not the address is a member, as
 * `requestPasswordReset` does. The caller shows one confirmation either way, so
 * the form is not a way to find out who belongs to the Society.
 *
 * Unlike `requestPasswordReset` it does NOT require an existing password
 * credential: a migrated member has none.
 *
 * Current members only, matching the send: somebody long lapsed typing their
 * address in should not be handed an account. And only those who have not set a
 * password yet (`resendWelcome`): the welcome is for the migrated, not for a
 * member who is already set up.
 *
 * 🛑 "Current member" is `hasCurrentMembership`'s to define, not this file's
 * (services/membership-check.ts): its archived clause matters here, since a late
 * Stripe payment can reactivate an archived record, and this gate would then
 * hand that person a working account link. The chokepoint suite lists this file.
 */
export async function requestWelcomeLink(email: string, opts: { baseUrl: string }): Promise<void> {
  const normalised = email.trim().toLowerCase();
  if (!normalised) return;
  const [m] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.email, normalised), isNull(members.deletedAt)))
    .limit(1);
  if (!m || !(await hasCurrentMembership(m.id))) return;
  // Somebody already set up is not sent a welcome and does not spend the count.
  if (await hasPassword(m.id)) return;
  // Per person as well as per IP, and the same count as a resend from the
  // expired page (api/welcome/resend.ts): either way it is a welcome email to
  // this member.
  if (!(await consume(`welcome-resend:${m.id}`, LINKS_PER_DAY, DAY_SECONDS))) return;
  await resendWelcome(m.id, opts);
}

/**
 * Send a fresh welcome link to the address a spent token names. The caller has
 * already established which member from the token, so nothing is typed and
 * nothing is revealed: an attacker holding an old link learns only that the mail
 * went to whoever it always went to.
 */
export async function resendWelcome(memberId: string, opts: { baseUrl: string }): Promise<boolean> {
  const [m] = await db
    .select({ id: members.id, email: members.email, firstName: members.firstName, filingState: members.filingState })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  // An archived record cannot sign in, so a welcome would open nothing.
  if (!m || !canSignIn(m)) return false;
  // 🛑 Only a member who has not yet set a password is sent a welcome; anyone
  // else uses /forgot-password. Both public doors end here (`requestWelcomeLink`
  // and the expired page).
  if (await hasPassword(m.id)) return false;
  const token = await addPublicLinkToken(m.id, "welcome", { requireNoPassword: true });
  if (!token) return false;
  const path = `/welcome/${token}`;
  const { welcomeVars } = await import("./onboarding.js");
  const { result } = await sendSystemEmail("member-welcome", m.email, {
    vars: { first_name: m.firstName, ...(await welcomeVars(opts.baseUrl)) },
    ctaUrl: `${opts.baseUrl}${path}`,
    needsTwoFactor: await mustSetUpTwoFactor(m.id),
  });
  if (surelyNotSent(result)) await discardPasswordLink(path);
  return result.ok;
}

/**
 * Consume a reset token and set the new password. Validates the token (exists,
 * a password purpose, unexpired, unused), then replaces the hash, marks the
 * token used, and revokes the member's sessions so any old session can't
 * outlive the reset.
 */
export async function resetPassword(token: string, newPassword: string): Promise<ResetOutcome> {
  if (!token) return { result: "invalid" };
  const [row] = await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.id, tokenId(token))).limit(1);
  if (!row || !isPurpose(row.purpose, PASSWORD_PURPOSES) || row.usedAt || row.expiresAt.getTime() < Date.now()) return { result: "invalid" };
  const problem = passwordProblem(newPassword);
  if (problem) return { result: problem === "common" ? "common" : "weak" };
  if (await isBreachedPassword(newPassword)) return { result: "breached" };

  const purpose = row.purpose;

  // Asked again at use: since the email went, the record may have been erased,
  // merged, asked to be erased, given another address, archived by hand or
  // already brought back, and the purchase may have been refunded.
  if (purpose === "restore") {
    const [m] = await db.select({ email: members.email }).from(members).where(and(eq(members.id, row.memberId), isNull(members.deletedAt))).limit(1);
    if (!m || !(await linkStillForAddress({ ...row, email: m.email }))) return { result: "invalid" };
    const purchase = purchaseOf(token);
    if (!purchase || (await purchaseRestoreVerdict(row.memberId, purchase)) !== "restore") return { result: "invalid" };
    // Before the token is spent: a failure after it would leave a password on a
    // record that sign-in refuses. Should the write below then fail, the record
    // is back and "Forgot your password?" sets one.
    await reinstateMemberForPurchase(row.memberId);
  }

  // One transaction: claim the token (conditional on it being unused, so of two
  // requests racing with one link only one goes on), write the credential, end
  // the sibling links and the sessions. A failure rolls the claim back and the
  // link still works.
  const existing = await db.transaction(async (tx): Promise<{ id: string } | null | "lost"> => {
    // Serialise per member before touching any token: two different links for one
    // member (welcome and reset) each claim their own token, and without this the
    // credential upsert and the sibling-token delete wait on each other (deadlock).
    // The loser waits here, then finds its token already deleted and is "lost".
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${row.memberId}, 0))`);
    const claimed = await tx
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(passwordResetTokens.id, row.id), isNull(passwordResetTokens.usedAt)))
      .returning({ id: passwordResetTokens.id });
    if (claimed.length === 0) return "lost";
    // Read first only to tell a first password from a replacement (the audit
    // line); the upsert below is what creates one for a guest-purchase or migrated
    // member with no credential yet.
    const [found] = await tx
      .select({ id: authCredentials.id })
      .from(authCredentials)
      .where(and(eq(authCredentials.memberId, row.memberId), eq(authCredentials.type, "password")))
      .limit(1);
    // Upsert on the one-password-per-member index: two links used together
    // (welcome and reset) leave one row, the later write winning.
    const hashedPassword = hashPassword(newPassword);
    await tx
      .insert(authCredentials)
      .values({ memberId: row.memberId, type: "password", hashedPassword })
      .onConflictDoUpdate({ target: authCredentials.memberId, targetWhere: sql`type = 'password'`, set: { hashedPassword } });
    // A reset can sit beside a live welcome link (`requestPasswordReset`); once
    // either has set the password, the other must not open the account again.
    // A `restore` link stays, as in `linksReplacedFor`.
    await tx
      .delete(passwordResetTokens)
      .where(and(eq(passwordResetTokens.memberId, row.memberId), ne(passwordResetTokens.id, row.id), isNull(passwordResetTokens.usedAt), inArray(passwordResetTokens.purpose, [...PASSWORD_PURPOSES]), ne(passwordResetTokens.purpose, "restore")));
    await tx.delete(sessions).where(eq(sessions.memberId, row.memberId));
    return found ?? null;
  });
  if (existing === "lost") return { result: "invalid" };
  // A member who reset their way past a run of strangers' guesses can sign in
  // with the new password at once (the per-account counter, api/auth/login.ts).
  const [owner] = await db.select({ email: members.email }).from(members).where(eq(members.id, row.memberId)).limit(1);
  if (owner) await clearAccountLimits(owner.email);
  // And past the code step's day cap (api/auth/login-2fa.ts): a reset proves the mailbox.
  await Promise.all([clearLimit(`2fa-day:${row.memberId}`), clearLimit(`2fa-member:${row.memberId}`)]);
  // The actor IS the subject: whoever held the emailed link acted as them, and
  // the audit line is what a member disputing "I never reset it" is answered
  // with. `existing` distinguishes a first password from a replacement, which
  // is the difference between an account being claimed and one being taken.
  await recordAudit({
    actor: { id: row.memberId, role: "member" } as Actor,
    action: "auth.password_set",
    subjectId: row.memberId,
    subjectLabel: existing ? "password reset by email link" : "first password set by email link",
    detail: { via: "reset-link", firstPassword: !existing, purpose },
  });
  if (purpose === "welcome") {
    const { markPasswordSet } = await import("./onboarding.js");
    await markPasswordSet(row.memberId);
  } else {
    const { markPasswordSetIfInvited } = await import("./onboarding.js");
    await markPasswordSetIfInvited(row.memberId);
  }
  return { result: "ok", memberId: row.memberId, purpose };
}
