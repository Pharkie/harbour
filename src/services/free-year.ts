import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, membershipTiers, memberships, passwordResetTokens } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { fullDate } from "../lib/format.js";
import { freeYearStage, type FreeYearStage } from "../lib/free-year.js";
import { lastDayPaidKey } from "../lib/member-admin.js";
import { introductoryEnd } from "../lib/membership-tiers.js";
import { nameOf } from "../lib/member-name.js";
import { TOKEN_TTL_BY_PURPOSE } from "../lib/reset-links.js";
import { recordAudit } from "./audit.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { welcomeListingLine } from "./directory-eligibility.js";
import { staffToNotify } from "./staff-notifications.js";
import { surelyNotSent } from "./email.js";
import { sendSystemEmail } from "./system-emails.js";

/**
 * The free first year: applied for at /join, confirmed by email, approved by the
 * membership secretary.
 *
 * 🛑 It gives nothing until it is checked. `startJoin` writes the application (a
 * `pending` membership carrying `introductory_applied_at` and the applicant's
 * account of what they are studying) and calls `issueVerifyLink` below; this
 * file owns the two steps after it. `liveMembership` never counts `pending`, so
 * the archive, the journal paywall and the directory stay shut until a human
 * approves.
 */

const tokenId = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * Mint the "confirm your email address" link for a free-year application, and
 * send it.
 *
 * Same shape as `issueWelcomeToken` (services/password-reset.ts): a random
 * token, only its SHA-256 hash stored, single-use, and `purpose` on the row
 * deciding the lifetime. The one deliberate difference is that this token sets
 * no password (that comes from the welcome email once the office approves), so
 * consuming it neither creates a credential nor revokes sessions.
 *
 * 🛑 Issuing REPLACES the member's outstanding password and `verify` tokens:
 * the only other token a free-year applicant can hold is a reset link they
 * asked for seconds ago, and "apply again" must not keep an unused token warm.
 *
 * Returns the path so the caller can show it when sending is unconfigured — see
 * /join/check-your-email.
 */
export async function issueVerifyLink(
  args: { memberId: string; email: string; firstName: string; tierName: string; joinMarketing?: boolean; joinTickedAt?: Date },
  opts: { baseUrl: string },
  // 🛑 The caller's clock, not `Date.now()`: the join that mints this token
  // already has an instant, and the seven days are measured from it.
  now: Date = new Date(),
): Promise<{ path: string; emailed: boolean }> {
  await db.delete(passwordResetTokens).where(and(eq(passwordResetTokens.memberId, args.memberId), inArray(passwordResetTokens.purpose, ["reset", "set-password", "welcome", "verify"])));
  // A signed-out applicant's marketing box rides in the token, with when it was
  // ticked, recorded when the link is confirmed. The stored hash covers it, so
  // it cannot be altered.
  const suffix = args.joinMarketing === undefined ? "" : args.joinMarketing ? `.y${args.joinTickedAt?.getTime().toString(36) ?? ""}` : ".n";
  const token = randomBytes(32).toString("base64url") + suffix;
  await db.insert(passwordResetTokens).values({
    id: tokenId(token),
    memberId: args.memberId,
    expiresAt: new Date(now.getTime() + TOKEN_TTL_BY_PURPOSE.verify),
    purpose: "verify",
    sentTo: args.email,
  });
  const path = `/verify-email/${token}`;
  const { result } = await sendSystemEmail("membership-verify-email", args.email, {
    vars: { first_name: args.firstName, tier: args.tierName },
    ctaUrl: `${opts.baseUrl}${path}`,
  });
  return { path, emailed: result.ok };
}

function joinMarketingIn(token: string): { joinMarketing?: boolean; joinTickedAt?: Date } {
  const found = /\.(y|n)([0-9a-z]*)$/.exec(token);
  if (!found) return {};
  return { joinMarketing: found[1] === "y", ...(found[2] ? { joinTickedAt: new Date(parseInt(found[2], 36)) } : {}) };
}

/**
 * Send a fresh confirmation link to the address a spent or expired token names.
 *
 * The caller has already established which member from the token, so nothing is
 * typed and nothing is revealed — the same reasoning `resendWelcome` sets out.
 * Returns the new path, so the dormant-SES branch can show it exactly as the
 * join does.
 */
export async function resendVerify(memberId: string, opts: { baseUrl: string; spentToken?: string }): Promise<string | null> {
  const [m] = await db
    .select({ id: members.id, email: members.email, firstName: members.firstName, tierName: membershipTiers.name })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(members.id, memberId), isNull(members.deletedAt), isNotNull(memberships.introductoryAppliedAt), isNull(memberships.introductoryApprovedAt), isNull(memberships.introductoryDeclinedAt)))
    .limit(1);
  if (!m) return null;
  const { path } = await issueVerifyLink({ memberId: m.id, email: m.email, firstName: m.firstName, tierName: m.tierName, ...joinMarketingIn(opts.spentToken ?? "") }, opts);
  return path;
}

/**
 * After a sign-in address changes: an applicant still to confirm theirs gets a
 * fresh link at the new one, because the change ends the link sent to the old.
 * The marketing box the old link carried, held tick included, goes with it,
 * unrecorded. Never throws:
 * the address has already changed.
 *
 * True when they are such an applicant (or it could not be told): that email is
 * then the only confirmation to send them.
 */
export async function resendVerifyAfterAddressChange(memberId: string): Promise<boolean> {
  try {
    if ((await readApplication(memberId))?.stage !== "awaiting_verification") return false;
    const { withdrawJoinTick } = await import("./email-prefs.js");
    await withdrawJoinTick(memberId);
    await resendVerify(memberId, { baseUrl: baseUrl() });
  } catch (e: unknown) {
    console.error("[free-year] no new confirmation link after an address change", e);
  }
  return true;
}

export type VerifyOutcome =
  /** `signIn`: only the free-year application's link signs its opener in. */
  | { ok: true; memberId: string; stage: FreeYearStage | null; signIn: boolean }
  | { ok: false; reason: "invalid" | "expired" | "used" };

/**
 * Consume a `verify` token: the address is confirmed, and the application moves
 * into the membership secretary's queue. A `confirm-address` token
 * (services/email-change.ts) confirms the address and does nothing else.
 *
 * 🛑 It does not make anybody a member. The membership stays `pending` and the
 * free year's dates stay unstamped until `approveFreeYear`. The link proves the
 * address, not the course, which is what the office judges.
 *
 * Idempotent for the person, not for the token: a second click on a spent link
 * answers `used`, and the page offers to send a fresh one rather than
 * dead-ending — the same courtesy `/welcome` extends to an expired one.
 */
export async function verifyEmailToken(token: string, now: Date = new Date()): Promise<VerifyOutcome> {
  if (!token) return { ok: false, reason: "invalid" };
  const [row] = await db
    .select({ id: passwordResetTokens.id, memberId: passwordResetTokens.memberId, purpose: passwordResetTokens.purpose, usedAt: passwordResetTokens.usedAt, expiresAt: passwordResetTokens.expiresAt, sentTo: passwordResetTokens.sentTo, email: members.email })
    .from(passwordResetTokens)
    .innerJoin(members, eq(members.id, passwordResetTokens.memberId))
    .where(and(eq(passwordResetTokens.id, tokenId(token)), isNull(members.deletedAt)))
    .limit(1);
  // A reset or welcome token presented here is `invalid` rather than "expired":
  // it is a live token for a different door, and answering anything else would
  // let this page report on the state of one.
  if (!row || (row.purpose !== "verify" && row.purpose !== "confirm-address")) return { ok: false, reason: "invalid" };
  // Imported lazily: password-reset.ts reaches far, and this module is imported
  // from inside what it reaches.
  const { linkStillForAddress } = await import("./password-reset.js");
  if (!(await linkStillForAddress(row))) return { ok: false, reason: "invalid" };
  if (row.usedAt) return { ok: false, reason: "used" };
  if (row.expiresAt.getTime() < now.getTime()) return { ok: false, reason: "expired" };

  // Claimed conditionally, with the confirmation, in one transaction: of two
  // clicks racing on one link only one confirms, and the other answers `used`.
  const claimed = await db.transaction(async (tx) => {
    const won = await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(and(eq(passwordResetTokens.id, row.id), isNull(passwordResetTokens.usedAt)))
      .returning({ id: passwordResetTokens.id });
    if (won.length === 0) return false;
    // The office's link leaves the column alone: nothing clears it at a later
    // change, and it is read as proof of the address on file. The audit row
    // below is what the mailing list needs.
    if (row.purpose === "confirm-address") return true;
    // Only if it is not already set: a member who confirms a second address years
    // later has not un-confirmed the first, and the column records WHEN the
    // address was first proved rather than when a link was last clicked.
    await tx
      .update(members)
      .set({ emailVerifiedAt: now, updatedAt: now })
      .where(and(eq(members.id, row.memberId), isNull(members.emailVerifiedAt)));
    return true;
  });
  if (!claimed) return { ok: false, reason: "used" };

  // The actor IS the subject, as it is for a password set by emailed link:
  // whoever held the link acted as them, and this row is what answers a member
  // who says they never confirmed anything.
  await recordAudit({
    actor: { id: row.memberId, role: "member" } as Actor,
    action: "member.email_verified",
    subjectId: row.memberId,
    subjectLabel: "email address confirmed by link",
    detail: { via: row.purpose === "verify" ? "verify-link" : "address-link" },
  });
  if (row.purpose === "confirm-address") return { ok: true, memberId: row.memberId, stage: null, signIn: false };

  // After the audit row, which is the mailing list's proof of the address.
  // A link asked for signed in (applying again) carries no box: the tick held on
  // the record since the join is the one this proves.
  const { joinMarketing, joinTickedAt } = joinMarketingIn(token);
  const { setJoinMarketing, setWaitingJoinMarketing } = await import("./email-prefs.js");
  if (joinMarketing === undefined) await setWaitingJoinMarketing(row.memberId, now);
  else await setJoinMarketing(row.memberId, joinMarketing, now, joinTickedAt);

  const application = await readApplication(row.memberId);
  await notifyIfQueued(application);
  return { ok: true, memberId: row.memberId, stage: application ? application.stage : null, signIn: true };
}

/**
 * The office is told the moment there is something to decide, and not before.
 *
 * An application whose address is unconfirmed is not in anybody's queue
 * (`awaitsApproval`), and a paid or decided row is not an application at all —
 * `freeYearStage` settles both. Best-effort: a failed email must not undo the
 * confirmation, or the application, that produced it.
 */
const notifyIfQueued = async (application: FreeYearApplication | null): Promise<void> => {
  if (application?.stage === "awaiting_approval") await notifyStaffOfApplication(application).catch(() => {});
};

/**
 * Tell the office about an application that entered the queue WITHOUT a
 * confirmation link being clicked.
 *
 * A declined applicant may apply again, and `startJoin` writes a fresh
 * application; their address is already confirmed, so the row is
 * `awaiting_approval` the instant it is written. The rule is the STAGE, not the
 * door: whichever path puts an application into `awaiting_approval` notifies.
 * Called by `startJoin` after the application is written; a no-op for a
 * first-time applicant, whose address is unconfirmed and who reaches the queue
 * through the link.
 */
export async function notifyStaffIfQueued(memberId: string): Promise<void> {
  await notifyIfQueued(await readApplication(memberId));
}

/**
 * Email the staff who asked to be told that an application needs approving.
 *
 * 🛑 Only those who asked, and only those who may act. `staffToNotify` re-reads
 * the role rather than trusting the subscription row, because this email
 * carries an applicant's name, address and stated course. Nobody is subscribed
 * by default, the membership secretary included.
 *
 * One send to the list rather than one per person: they are all staff of the
 * same office reading the same queue, and the CTA is the same screen.
 */
async function notifyStaffOfApplication(application: FreeYearApplication): Promise<void> {
  const to = await staffToNotify("membership-application");
  if (to.length === 0) return;
  const [applicant] = await db
    .select({ email: members.email, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(members)
    .where(eq(members.id, application.memberId))
    .limit(1);
  if (!applicant) return;
  const { result } = await sendSystemEmail(
    "membership-application-review",
    to.map((s) => s.email),
    {
      vars: {
        applicant: nameOf(applicant),
        applicant_email: applicant.email,
        tier: application.tierName,
        course: application.course ?? "",
        institution: application.institution ?? "",
        registry_email: application.registryEmail ?? "",
        applied_on: fullDate(application.appliedAt),
      },
      ctaUrl: `${baseUrl()}/admin/people/${application.memberId}/approve`,
    },
  );
  // Counted, never named: the log holds no addresses.
  if (!result.ok) console.error(`[free-year] staff not told of an application (${result.reason})`);
  else if (result.dropped?.length) console.error(`[free-year] ${result.dropped.length} of ${to.length} staff not told of an application (do-not-email list)`);
}

/**
 * The office declines a free first year, in its own words.
 *
 * 🛑 The row is STAMPED (`introductory_declined_at` and the reason), not
 * deleted, and stays `pending`. `expireStalePendingJoins` deletes an abandoned
 * checkout, which is nobody's decision; this is one the office may be rung up
 * about, and deleting the row would drop the applicant from People.
 *
 * A declined applicant can apply again — they may simply have named their course
 * badly — and the email tells them so. `isFirstTimeMember` still answers yes for
 * them, correctly: they have never been a member.
 *
 * The reason is REQUIRED. A decline nobody explained is a decision the applicant
 * cannot answer and the office cannot defend a year later.
 */
export async function declineFreeYear(actor: Actor, memberId: string, reason: string, now: Date = new Date()): Promise<void> {
  assertSection(actor, "people", "write");
  const said = reason.trim();
  if (!said) throw new ServiceError("invalid", "Say why, in a sentence the applicant will read.");

  const [row] = await db
    .select({
      membershipId: memberships.id,
      course: memberships.introductoryCourse,
      institution: memberships.introductoryInstitution,
      approvedAt: memberships.introductoryApprovedAt,
      declinedAt: memberships.introductoryDeclinedAt,
      email: members.email,
      firstName: members.firstName,
      tierName: membershipTiers.name,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(eq(memberships.memberId, memberId), isNotNull(memberships.introductoryAppliedAt)))
    .orderBy(desc(memberships.introductoryAppliedAt))
    .limit(1);

  if (!row) throw new ServiceError("not_found", "This person hasn't applied for a free first year.");
  if (row.approvedAt) throw new ServiceError("invalid", "That free year has already been approved.");
  if (row.declinedAt) throw new ServiceError("invalid", "That application has already been declined.");

  // The row stays `pending`, which is what a membership that never started is,
  // and nothing else about it moves: no dates, no tier change, no free year.
  await db
    .update(memberships)
    .set({ introductoryDeclinedAt: now, introductoryDeclinedReason: said, updatedAt: now })
    .where(eq(memberships.id, row.membershipId));

  await recordAudit({
    actor,
    action: "membership.free_year_declined",
    subjectId: memberId,
    subjectLabel: `${row.tierName} — application declined`,
    // What was claimed AND what was said back. The row carries both too; this is
    // the copy that survives the office changing its mind, which clears them.
    detail: { tier: row.tierName, course: row.course, institution: row.institution, reason: said, declinedAt: now.toISOString() },
  });

  await sendSystemEmail("membership-application-declined", row.email, {
    vars: { first_name: row.firstName, tier: row.tierName, reason: said },
  }).catch(() => {});
}

/** One free-year application, as the pages and the record read it. */
export type FreeYearApplication = {
  membershipId: string;
  memberId: string;
  stage: FreeYearStage;
  /** The applicant's own words: the course, where it is, and who could confirm
   *  it. An older row holds all of it in `course` alone (see the migration's
   *  note). */
  course: string | null;
  institution: string | null;
  registryEmail: string | null;
  appliedAt: Date;
  tierName: string;
  /**
   * Does the tier still offer a free first year, and is it still on sale?
   *
   * 🛑 The screen says so before the press. `approveFreeYear` re-reads both and
   * refuses, since the office may untick the offer or retire the rate between the
   * application and the decision; a button that cannot work is not drawn.
   */
  tierOffersFreeYear: boolean;
  tierArchived: boolean;
  /** Set once approved — the day the granted year ends. */
  freeUntil: Date | null;
  /** Set once declined — what the office said, which the applicant was emailed
   *  verbatim. */
  declinedReason: string | null;
};

/**
 * The member's free-year application, if they have one.
 *
 * Newest first, because a member who applied, was refused and applied again has
 * two rows and the live question is about the second. In practice there is one:
 * `startJoin` never writes a second application for somebody who already holds a
 * membership row.
 */
export async function readApplication(memberId: string): Promise<FreeYearApplication | null> {
  const [row] = await db
    .select({
      membershipId: memberships.id,
      status: memberships.status,
      introductoryAppliedAt: memberships.introductoryAppliedAt,
      introductoryApprovedAt: memberships.introductoryApprovedAt,
      introductoryDeclinedAt: memberships.introductoryDeclinedAt,
      declinedReason: memberships.introductoryDeclinedReason,
      course: memberships.introductoryCourse,
      institution: memberships.introductoryInstitution,
      registryEmail: memberships.introductoryRegistryEmail,
      freeUntil: memberships.introductoryUntil,
      tierName: membershipTiers.name,
      tierFreeMonths: membershipTiers.introductoryFreeMonths,
      tierArchivedAt: membershipTiers.archivedAt,
      emailVerifiedAt: members.emailVerifiedAt,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(eq(memberships.memberId, memberId), isNotNull(memberships.introductoryAppliedAt)))
    .orderBy(desc(memberships.introductoryAppliedAt))
    .limit(1);
  if (!row?.introductoryAppliedAt) return null;
  const stage = freeYearStage(row);
  if (!stage) return null;
  return {
    membershipId: row.membershipId,
    memberId,
    stage,
    course: row.course,
    institution: row.institution,
    registryEmail: row.registryEmail,
    appliedAt: row.introductoryAppliedAt,
    tierName: row.tierName,
    tierOffersFreeYear: (row.tierFreeMonths ?? 0) > 0,
    tierArchived: row.tierArchivedAt != null,
    freeUntil: row.freeUntil,
    declinedReason: row.declinedReason,
  };
}

/** Everything the review screen needs, read once. */
export type ApplicationReview = {
  memberId: string;
  name: string;
  email: string;
  emailVerifiedAt: Date | null;
  application: FreeYearApplication;
  /** Other records that look like the same person — same name, different
   *  address. Not a merge tool: it is the one check the office cannot do from
   *  the application alone. */
  possibleMatches: { id: string; name: string; email: string }[];
};

/**
 * The facts to check before approving, and nothing else.
 *
 * 🛑 A read of the membership (`person.membership`, whole): the free first
 * year, its course, registry address and decline reason are Membership rows in
 * the matrix, so Events and Emails admins do not read them. The two buttons are
 * refused at `people:write`.
 */
export async function reviewApplication(actor: Actor, memberId: string): Promise<ApplicationReview | null> {
  assertCan(actor, "person.membership", "read");
  const application = await readApplication(memberId);
  if (!application) return null;
  const [m] = await db
    .select({ id: members.id, email: members.email, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, emailVerifiedAt: members.emailVerifiedAt })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m) return null;

  const name = nameOf(m);
  // Same name, different record. Case-folded and trimmed, which is as far as a
  // name match honestly goes — anything cleverer would be the duplicate finder,
  // and this is a prompt to look rather than a claim that they ARE the same
  // person. Capped: a screen listing forty Smiths is a screen nobody reads.
  const matches = name
    ? await db
        .select({ id: members.id, email: members.email, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
        .from(members)
        .where(and(ne(members.id, memberId), isNull(members.deletedAt), sql`lower(trim(coalesce(${members.fullName}, ${members.firstName} || ' ' || ${members.lastName}))) = ${name.trim().toLowerCase()}`))
        .limit(5)
    : [];

  return {
    memberId,
    name,
    email: m.email,
    emailVerifiedAt: m.emailVerifiedAt,
    application,
    possibleMatches: matches.map((r) => ({ id: r.id, name: nameOf(r), email: r.email })),
  };
}

/**
 * The membership secretary approves a free first year. One press.
 *
 * 🛑 `people:write`: the membership secretary and superadmin (docs/roles.md,
 * "Approving a free first year"). Not a privilege grant, so the escalation
 * guards on role-setting and password-setting do not reach it.
 *
 * 🛑 The address must be confirmed first, or a year goes to whoever typed it.
 * The screen does not offer the button before then; this stops a hand-made
 * POST.
 *
 * The free year's dates start HERE, not at the join: an application that waits
 * a fortnight must not spend a fortnight of its year. `introductory_until` is
 * stamped from `now` and every later read (the account card, the year-one
 * reminder, the lapse job) takes it as the truth.
 */
export async function approveFreeYear(actor: Actor, memberId: string, now: Date = new Date()): Promise<FreeYearApplication> {
  assertSection(actor, "people", "write");

  const [row] = await db
    .select({
      membershipId: memberships.id,
      status: memberships.status,
      subscriptionId: memberships.stripeSubscriptionId,
      introductoryAppliedAt: memberships.introductoryAppliedAt,
      introductoryApprovedAt: memberships.introductoryApprovedAt,
      introductoryDeclinedAt: memberships.introductoryDeclinedAt,
      course: memberships.introductoryCourse,
      institution: memberships.introductoryInstitution,
      registryEmail: memberships.introductoryRegistryEmail,
      emailVerifiedAt: members.emailVerifiedAt,
      email: members.email,
      firstName: members.firstName,
      filingState: members.filingState,
      tierId: membershipTiers.id,
      tierName: membershipTiers.name,
      tierArchivedAt: membershipTiers.archivedAt,
      freeMonths: membershipTiers.introductoryFreeMonths,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .innerJoin(members, eq(members.id, memberships.memberId))
    // The newest application, whatever state it is in — an already-approved one
    // has to reach the refusal below rather than read as "never applied".
    //
    // 🛑 An erased record is excluded, as `reviewApplication` excludes it, so a
    // hand-made POST cannot start a membership on the losing side of a merge.
    .where(and(eq(memberships.memberId, memberId), isNull(members.deletedAt), isNotNull(memberships.introductoryAppliedAt)))
    .orderBy(desc(memberships.introductoryAppliedAt))
    .limit(1);

  if (!row?.introductoryAppliedAt) throw new ServiceError("not_found", "This person hasn't applied for a free first year.");
  if (row.introductoryApprovedAt) throw new ServiceError("invalid", "That free year has already been approved.");
  // 🛑 The row must still be the application it was. An applicant can pay
  // instead of waiting (a tab left open on /join, or a POST to
  // /api/membership/join), and `activate_membership` flips THIS row to `active`
  // with a subscription while `introductory_applied_at` stays set. Approving it
  // then would rewrite a bought year as a free one while Stripe went on billing.
  // Two conditions: a row that has left `pending` is no longer an application,
  // and a subscription on a pending row is money a free year must not overwrite.
  if (row.status !== "pending") throw new ServiceError("invalid", "This membership has already started, so there is no free year to approve.");
  if (row.subscriptionId) throw new ServiceError("invalid", "There is a payment subscription on this membership, so there is no free year to approve.");
  // Archived on both sides is a refusal rather than a silent activation. The
  // person's record is filed away — approving would reinstate them by side
  // effect, which is a decision about a person rather than about an application
  // (`communications.ts` refuses to write to one for the same reason) — and an
  // archived TIER accepts no joins at all, so approving somebody onto one would
  // strand them on a tier nothing renews.
  if (row.filingState === "archived") throw new ServiceError("invalid", "This record is archived. Reinstate it before approving a membership.");
  if (row.tierArchivedAt) throw new ServiceError("invalid", `${row.tierName} is archived, so nobody can be approved onto it.`);
  // 🛑 THE ADDRESS, ASKED DIRECTLY — not `awaitsApproval`, which is narrower
  // than it looks: it means "in the queue", and a DECLINED application has left
  // the queue while still being one the office may reconsider. Asking the column
  // says what this guard is actually for.
  if (!row.emailVerifiedAt) throw new ServiceError("invalid", "They haven't confirmed their email address yet.");
  // The offer is a fact about the tier and the office can withdraw it between
  // the application and the approval. Re-read rather than trusted: granting a
  // year the tier no longer offers would be honouring an offer that is off.
  if ((row.freeMonths ?? 0) <= 0) throw new ServiceError("invalid", `${row.tierName} no longer offers a free first year.`);

  const freeUntil = introductoryEnd(now, row.freeMonths!);

  const [approved] = await db
    .update(memberships)
    .set({
      status: "active",
      renewalType: "manual",
      startedAt: now,
      currentPeriodEnd: freeUntil,
      introductoryUntil: freeUntil,
      introductoryApprovedAt: now,
      introductoryApprovedBy: actor?.id ?? null,
      // The office changed its mind. Cleared rather than kept beside the
      // approval: two contradictory stamps on one row is a state
      // `freeYearStage` would have to arbitrate, and the audit trail already
      // holds both decisions in order.
      introductoryDeclinedAt: null,
      introductoryDeclinedReason: null,
      updatedAt: now,
    })
    .where(and(
      eq(memberships.id, row.membershipId),
      eq(memberships.memberId, memberId),
      eq(memberships.tierId, row.tierId),
      eq(memberships.status, "pending"),
      isNull(memberships.stripeSubscriptionId),
    ))
    .returning({ id: memberships.id });
  if (!approved) throw new ServiceError("invalid", "This membership has changed. Reload it before approving a free year.");

  await recordAudit({
    actor,
    action: "membership.free_year_approved",
    subjectId: memberId,
    // "To" the last day of it, the record's Paid to (`lastDayPaidKey`).
    subjectLabel: `${row.tierName} — free year to ${lastDayPaidKey(freeUntil)}`,
    // The applicant's own words are carried into the trail, because the whole
    // of what the secretary judged was that sentence: an approval with no
    // record of what was claimed cannot be reviewed afterwards.
    detail: { tier: row.tierName, course: row.course, institution: row.institution, registryEmail: row.registryEmail, freeUntil: freeUntil.toISOString() },
  });

  // Best-effort, and outside anything transactional on purpose: an email that
  // fails must not undo an approval the office has made. Dormant SES simply
  // reports not_configured, and the member sees the same state on /account.
  //
  // 🛑 The Find a therapist bullet is per tier (`welcomeListingLine`): a tier
  // that offers a free year may be one the register excludes.
  // A contact who applied online has no password yet, so their button sets one
  // (`accountPathFor`).
  const { accountPathFor, discardPasswordLink } = await import("./password-reset.js");
  const account = await accountPathFor(memberId).catch(() => ({ path: "/account", setsPassword: false }));
  const welcomed = await sendSystemEmail("membership-welcome", row.email, {
    vars: { first_name: row.firstName, listing: await welcomeListingLine(memberId) },
    ctaUrl: `${baseUrl()}${account.path}`,
  }).catch(() => null);
  if (account.setsPassword && (!welcomed || surelyNotSent(welcomed.result))) await discardPasswordLink(account.path);

  return {
    membershipId: row.membershipId,
    memberId,
    stage: "granted",
    course: row.course,
    institution: row.institution,
    registryEmail: row.registryEmail,
    appliedAt: row.introductoryAppliedAt,
    tierName: row.tierName,
    // Both were true a line ago or this would have thrown.
    tierOffersFreeYear: true,
    tierArchived: false,
    freeUntil,
    declinedReason: null,
  };
}
