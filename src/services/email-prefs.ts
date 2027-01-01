import { and, eq, gt, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog, members, memberEmailPrefs } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { SOURCE_JOIN, SOURCE_UNPROVEN_JOIN, allSubscribed, EMAIL_CATEGORIES, followedSubscription, isEmailCategory, optInKey, isMemberSelectable, MEMBER_EMAIL_CATEGORIES, type EmailCategory } from "../lib/email-prefs.js";

// 🛑 THE WRITE PATHS ITERATE THE MEMBER-FACING LIST, NOT EVERY KEY. These
// forms post every switch they DREW and the services treat an absent key as
// "unticked", so looping over every key would write a Direct messages opt-out
// row for every member who saved their preferences.
const MEMBER_EMAIL_CATEGORY_KEYS: EmailCategory[] = MEMBER_EMAIL_CATEGORIES.map((c) => c.key);
import { recordAuditIn } from "./audit.js";
import { assertCan, assertSection, type Actor } from "./authz.js";
import { recordUnsubscribe } from "./campaigns-tracking.js";
import { marketingOnSql, newsletterSql } from "./people-facets.js";
import { YEARLY_KEY, YEAR_SECONDS, isLimited, refreshBlock } from "./rate-limit.js";

// Per-member, per-category marketing preferences. Storage is opt-OUT rows in
// member_email_prefs (absence = subscribed); see lib/email-prefs.ts for the
// model. This service is the ONLY place those rows are read/written.

export type CategoryPrefs = Record<EmailCategory, boolean>;

/** A member's category prefs (subscribed=true unless an opt-out row exists).
 *  No authz — internal; callers below gate for self / staff. */
async function loadPrefs(memberId: string): Promise<CategoryPrefs> {
  const prefs = allSubscribed();
  const rows = await db.select({ category: memberEmailPrefs.category }).from(memberEmailPrefs).where(eq(memberEmailPrefs.memberId, memberId));
  const held = new Set(rows.map((r) => r.category));
  for (const key of Object.keys(prefs) as EmailCategory[]) if (held.has(key)) prefs[key] = false;
  // A category that follows another is read after it (the list names it second).
  for (const c of EMAIL_CATEGORIES) if (c.follows) prefs[c.key] = followedSubscription(c.key, held, prefs[c.follows]);
  return prefs;
}

/** Apply a single category on/off for a member (opt-out row = off). Idempotent. */
async function applyPref(memberId: string, category: EmailCategory, subscribed: boolean): Promise<void> {
  // A category that follows another records an explicit choice either way: an
  // opt-out row, or an opt-in row (`optInKey`). 🛑 `created_at` is the refusal
  // date the export shows. Applying what a row already says keeps it, so only the
  // OPPOSITE row is deleted and the insert does nothing; a person saying it again
  // themselves re-dates it (`dateNo`). One transaction, so two saves at once
  // cannot collide on the primary key.
  if (EMAIL_CATEGORIES.find((c) => c.key === category)?.follows) {
    const [keep, drop] = subscribed ? [optInKey(category), category] : [category, optInKey(category)];
    await db.transaction(async (tx) => {
      await tx.delete(memberEmailPrefs).where(and(eq(memberEmailPrefs.memberId, memberId), eq(memberEmailPrefs.category, drop)));
      await tx.insert(memberEmailPrefs).values({ memberId, category: keep }).onConflictDoNothing();
    });
    return;
  }
  if (subscribed) {
    await db.delete(memberEmailPrefs).where(and(eq(memberEmailPrefs.memberId, memberId), eq(memberEmailPrefs.category, category)));
  } else {
    await db.insert(memberEmailPrefs).values({ memberId, category }).onConflictDoNothing();
  }
}

/** The person has said this no again themselves, today: it beats a box ticked
 *  on the join form before now and not yet proved. Never for a staff change. */
async function dateNo(memberId: string, category: EmailCategory): Promise<void> {
  await db.update(memberEmailPrefs).set({ createdAt: new Date() }).where(and(eq(memberEmailPrefs.memberId, memberId), eq(memberEmailPrefs.category, category)));
}

/** The follower categories this member holds no choice for: they follow, and the
 *  page lets the box mirror the one it follows until they touch it. */
export async function getFollowing(memberId: string): Promise<EmailCategory[]> {
  const rows = await db.select({ category: memberEmailPrefs.category }).from(memberEmailPrefs).where(eq(memberEmailPrefs.memberId, memberId));
  const held = new Set(rows.map((r) => r.category));
  return EMAIL_CATEGORIES.filter((c) => c.follows && !held.has(c.key) && !held.has(optInKey(c.key))).map((c) => c.key);
}

/** Whether they get the newsletter now: the switch and the category. */
async function getsNewsletter(memberId: string): Promise<boolean> {
  const [row] = await db.select({ on: newsletterSql() }).from(members).where(eq(members.id, memberId)).limit(1);
  return row?.on === true;
}

/** Date the member's own act if it is what turned the newsletter on (`was`: off
 *  before it). A box left as drawn turns nothing on, so it is dated nowhere:
 *  only this date can bring an archived mailing-list contact back. */
async function dateOwnYes(memberId: string, was: boolean): Promise<void> {
  if (!was && (await getsNewsletter(memberId))) await db.update(members).set({ newsletterOptInAt: new Date() }).where(eq(members.id, memberId));
}

/**
 * Set the master marketing switch, RECORDING WHEN AND HOW when it goes on.
 *
 * 🛑 Every write path stamps the date and the source, as `mailing-list.ts`
 * does. Without it a member who opts back in lands opted-in with no date and
 * still carrying the `import:wordpress:no-consent-record` source from when they
 * had not (`backfill-consent-provenance.ts` repaired the imported rows).
 *
 * Stamped on the TRANSITION to on, or when the record is missing one, not on
 * every save. A member re-saving a form they did not change has not consented
 * again, and moving the date would overstate what we can evidence.
 *
 * Turning OFF leaves the stamps alone deliberately. `unsubscribed_at` records
 * the withdrawal; the consent that preceded it still happened, and erasing when
 * it happened would destroy the evidence that the Society was entitled to email
 * them at the time.
 */
async function setMarketingMaster(memberId: string, optIn: boolean, source: string, opts?: { restamp?: boolean }): Promise<void> {
  if (!optIn) {
    await db.update(members).set({ marketingOptIn: false, unsubscribedAt: new Date() }).where(eq(members.id, memberId));
    return;
  }
  const [before] = await db
    .select({ optIn: members.marketingOptIn, at: members.marketingOptInAt, source: members.marketingOptInSource })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  const isNewConsent = opts?.restamp === true || !before?.optIn || before.at == null || before.source == null || before.source === SOURCE_UNPROVEN_JOIN;
  await db
    .update(members)
    .set({
      marketingOptIn: true,
      unsubscribedAt: null,
      ...(isNewConsent ? { marketingOptInAt: new Date(), marketingOptInSource: source } : {}),
    })
    .where(eq(members.id, memberId));
}

/**
 * A form's master switch drawn empty and left empty. A recorded no is said
 * again, dated today, so it beats a box ticked on the join form before it and
 * not yet proved. With no no recorded, nothing is written: the box may be empty
 * only because that tick is still waiting.
 */
async function repeatNo(memberId: string, optIn: boolean): Promise<boolean> {
  if (optIn) return false;
  const [drawn] = await db.select({ optIn: marketingOnSql() }).from(members).where(eq(members.id, memberId)).limit(1);
  if (drawn?.optIn) return false;
  await db.update(members).set({ unsubscribedAt: new Date() }).where(and(eq(members.id, memberId), isNotNull(members.unsubscribedAt)));
  return true;
}

/**
 * The cut-over welcome flow's consent moment: the master switch AND all four
 * categories, because the step asks about all five.
 *
 * 🛑 IT RESTAMPS, unlike the account pages. Members imported as
 * `import:wordpress:mailchimp-opt-in` carry a date that is a last-sync
 * timestamp, not a decision. Ticking a box on a form that names what the
 * Society will send is better evidence, and this is the one chance to collect
 * it from the whole membership at once.
 *
 * Turning it OFF behaves as everywhere else: the withdrawal is stamped, the
 * consent that preceded it is left alone.
 */
export async function setOnboardingMarketing(actor: Actor, optIn: boolean, categories: Partial<CategoryPrefs>, touched?: FormChoice["touched"]): Promise<void> {
  if (!actor?.id) return;
  // The step draws each box as `master && stored`: a refuser saw them all empty.
  const drawnPrefs = await loadPrefs(actor.id);
  const [was] = await db.select({ optIn: marketingOnSql() }).from(members).where(eq(members.id, actor.id)).limit(1);
  const drawn = was?.optIn ? drawnPrefs : (Object.fromEntries(MEMBER_EMAIL_CATEGORY_KEYS.map((k) => [k, false])) as CategoryPrefs);
  // Empty boxes left empty are not a new answer (`repeatNo`).
  if (await repeatNo(actor.id, optIn)) return;
  const had = await getsNewsletter(actor.id);
  await setMarketingMaster(actor.id, optIn, "onboarding:welcome", { restamp: true });
  await applyFormCategories(actor.id, categories, { touched, drawn });
  await dateOwnYes(actor.id, had);
  if (!optIn || categories.newsletter !== true) await mirrorConsent(actor.id);
}

/**
 * The rejoin's consent moment: an archived person who has just paid to come
 * back, recording exactly what they ticked on the join form.
 *
 * 🛑 IT RESTAMPS. `archiveMember` turns this flag OFF and keeps no snapshot of
 * it (member-archive.ts §29: consent does not resume because a filing state
 * changed), and the reinstate does not put it back. So the only consent this
 * record has is the one they just gave, dated today.
 *
 * No actor: the webhook writes this, because the payment is what makes it real.
 */
export async function setRejoinMarketing(memberId: string, optIn: boolean): Promise<void> {
  const was = await getsNewsletter(memberId);
  await setMarketingMaster(memberId, optIn, "join:rejoin", { restamp: true });
  await dateOwnYes(memberId, was);
}

/**
 * A signed-out joiner's marketing box, recorded only once the payment or the
 * emailed link that carried it has proved it: a tick as consent, an empty box as
 * a no. A tick (`tickedAt`, when the box was pressed) beats a no given before
 * it, the old one kept in the audit trail; nothing else overturns a recorded
 * answer. A tick made before the record's address changed was for another
 * address, and records nothing. A tick on a record already on is a fresh yes
 * (`dateTick`). An unproven tick on an older row
 * (`SOURCE_UNPROVEN_JOIN`) is not a recorded answer.
 */
export async function setJoinMarketing(memberId: string, optIn: boolean, now: Date, tickedAt?: Date): Promise<void> {
  const later = optIn ? tickedAt : undefined;
  if (later && (await addressChangedSince(memberId, later))) return;
  // One transaction: the old dates survive only in the audit entry.
  const { written, restored } = await db.transaction(async (tx) => {
    const earlierNo = later ? await noBefore(tx, memberId, later) : null;
    const rows = await tx
      .update(members)
      .set(
        optIn
          ? { marketingOptIn: true, marketingOptInAt: now, marketingOptInSource: SOURCE_JOIN, unsubscribedAt: null }
          : { marketingOptIn: false, unsubscribedAt: now, marketingOptInSource: sql`nullif(${members.marketingOptInSource}, ${SOURCE_UNPROVEN_JOIN})` },
      )
      .where(and(eq(members.id, memberId), isNull(members.deletedAt), ne(members.filingState, "archived"), or(eq(members.marketingOptIn, false), eq(members.marketingOptInSource, SOURCE_UNPROVEN_JOIN)), later ? or(isNull(members.unsubscribedAt), lt(members.unsubscribedAt, later)) : isNull(members.unsubscribedAt)))
      .returning({ id: members.id });
    const written = rows.length > 0;
    // A newsletter unsubscribe alone leaves the master switch on.
    const restored = Boolean(earlierNo?.newsletterOff);
    if (restored) await tx.delete(memberEmailPrefs).where(and(eq(memberEmailPrefs.memberId, memberId), eq(memberEmailPrefs.category, "newsletter")));
    if (earlierNo && (restored || (written && earlierNo.unsubscribedAt))) {
      await recordAuditIn(tx, {
        actor: { id: memberId, role: "member" } as Actor,
        action: "member.marketing_resubscribed",
        subjectId: memberId,
        subjectLabel: "ticked the box when joining, after unsubscribing",
        detail: {
          ...(earlierNo.unsubscribedAt ? { unsubscribedOn: earlierNo.unsubscribedAt.toISOString() } : {}),
          ...(earlierNo.newsletterOff ? { newsletterOffOn: earlierNo.newsletterOff.toISOString() } : {}),
          ...(earlierNo.optInSource ? { optInSource: earlierNo.optInSource } : {}),
          tickedOn: later!.toISOString(),
        },
      });
    }
    return { written, restored };
  });
  const dated = later ? await dateTick(memberId, later) : false;
  if (written || restored || dated) await mirrorConsent(memberId);
}

/** Date a join's yes when the box was ticked, not when it was proved: a no given
 *  in between stands. Somebody already on has said it again. */
async function dateTick(memberId: string, tickedAt: Date): Promise<boolean> {
  if (!(await getsNewsletter(memberId))) return false;
  const rows = await db
    .update(members)
    .set({ newsletterOptInAt: sql`greatest(${members.newsletterOptInAt}, ${tickedAt.toISOString()}::timestamptz)` })
    .where(and(eq(members.id, memberId), isNull(members.deletedAt), ne(members.filingState, "archived")))
    .returning({ id: members.id });
  return rows.length > 0;
}

async function addressChangedSince(memberId: string, at: Date): Promise<boolean> {
  const [changed] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), eq(auditLog.action, "member.email_changed"), gt(auditLog.createdAt, at)))
    .limit(1);
  return Boolean(changed);
}

/** The noes this record gave before `at`: the master unsubscribe and the
 *  Newsletter opt-out. Null when there is none, when a later one stands, or for
 *  a record a join writes nothing to. */
async function noBefore(tx: DbOrTx, memberId: string, at: Date): Promise<{ unsubscribedAt: Date | null; newsletterOff: Date | null; optInSource: string | null } | null> {
  const [m] = await tx.select({ no: members.unsubscribedAt, optInSource: members.marketingOptInSource }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt), ne(members.filingState, "archived"))).limit(1);
  if (!m || (m.no && m.no >= at)) return null;
  const [off] = await tx.select({ at: memberEmailPrefs.createdAt }).from(memberEmailPrefs).where(and(eq(memberEmailPrefs.memberId, memberId), eq(memberEmailPrefs.category, "newsletter"))).limit(1);
  const newsletterOff = off && off.at < at ? off.at : null;
  return m.no || newsletterOff ? { unsubscribedAt: m.no, newsletterOff, optInSource: m.optInSource } : null;
}

/** The public newsletter form, once confirmed, turns the Newsletter switch back on. */
export async function restoreNewsletter(memberId: string): Promise<void> {
  await applyPref(memberId, "newsletter", true);
}

/** What the member changed themselves, and what the form drew (see below). */
type FormChoice = { touched?: Partial<Record<EmailCategory, boolean>>; drawn?: Partial<CategoryPrefs> };

/**
 * Save what a form posted: every switch it drew.
 *
 * 🛑 A SWITCH THAT FOLLOWS ANOTHER IS RECORDED ONLY WHEN THE MEMBER CHANGES THAT
 * BOX. Leaving it as drawn is not a choice, whatever happens to the box it
 * follows: untick Newsletter alone, or re-tick Newsletter over two empty boxes,
 * and Noticeboard stays following. The page's script mirrors the box while it is
 * untouched and posts `<key>_touched`; without it the server records only a box
 * posted differently from what the form drew (`drawn`, else the stored state
 * before this save).
 */
async function applyFormCategories(memberId: string, categories: Partial<CategoryPrefs>, choice: FormChoice = {}): Promise<void> {
  const before = await loadPrefs(memberId);
  for (const key of MEMBER_EMAIL_CATEGORY_KEYS) {
    const on = categories[key] === true;
    if (EMAIL_CATEGORIES.find((c) => c.key === key)?.follows) {
      const touched = choice.touched?.[key];
      const changed = touched ?? on !== (choice.drawn?.[key] ?? before[key]);
      if (!changed) continue;
    }
    await applyPref(memberId, key, on);
    if (key === "newsletter" && !on) await dateNo(memberId, key);
  }
}

// ── Member self-service ──────────────────────────────────────────────────────

/** The master marketing switch + per-category prefs, for the account page. */
export type OwnMarketing = { optIn: boolean; categories: CategoryPrefs };

export async function getOwnMarketing(actor: Actor): Promise<OwnMarketing | null> {
  if (!actor?.id) return null;
  const [m] = await db.select({ optIn: marketingOnSql() }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!m) return null;
  return { optIn: m.optIn, categories: await loadPrefs(actor.id) };
}

/** Save the member's marketing preferences from the account form. `optIn` is the
 *  master switch (off = no marketing at all, mirrors a full unsubscribe; on clears
 *  the unsubscribe stamp). Categories are a full map — the form posts every one,
 *  so any absent key is treated as unsubscribed. */
export async function setOwnMarketing(actor: Actor, optIn: boolean, categories: Partial<CategoryPrefs>, touched?: FormChoice["touched"]): Promise<OwnMarketing | null> {
  if (!actor?.id) return null;
  const was = await getsNewsletter(actor.id);
  if (!(await repeatNo(actor.id, optIn))) await setMarketingMaster(actor.id, optIn, "account:email-preferences");
  await applyFormCategories(actor.id, categories, { touched });
  await dateOwnYes(actor.id, was);
  await mirrorConsent(actor.id);
  return getOwnMarketing(actor);
}

// ── Admin (people section) ───────────────────────────────────────────────────

/** A member's marketing master switch + category prefs, for the admin panel:
 *  Emails and preferences (`person.comms`), which the Emails admin reads and
 *  the Events admin does not. */
export async function getMemberMarketing(actor: Actor, memberId: string): Promise<OwnMarketing | null> {
  assertCan(actor, "person.comms", "read");
  if (!UUID_RE.test(memberId)) return null;
  const [m] = await db.select({ optIn: marketingOnSql() }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return null;
  return { optIn: m.optIn, categories: await loadPrefs(memberId) };
}

/** Toggle one category on/off for a member from the admin record. People (write).
 *  Returns the updated marketing state. */
export async function setMemberEmailPref(actor: Actor, memberId: string, category: string, subscribed: boolean): Promise<OwnMarketing | null> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId) || !isEmailCategory(category)) return null;
  await applyPref(memberId, category, subscribed);
  if (subscribed && category === "newsletter") await staffOptedIn(memberId);
  // 🛑 AN OPT-OUT ONLY is mirrored to the mailing list: a refusal recorded by
  // staff must reach it too, and a staff opt-in never re-adds anybody there
  // (opting in is the member's own act).
  if (!subscribed) await mirrorConsent(memberId);
  return getMemberMarketing(actor, memberId);
}

/** Toggle a member's marketing master switch from the admin record. People
 *  (write). Off = no marketing at all (stamps unsubscribedAt); on clears it. */
export async function setMemberMarketingMaster(actor: Actor, memberId: string, optIn: boolean): Promise<OwnMarketing | null> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) return null;
  // Named for who acted, not just where. Staff switching a member back on is a
  // different provenance from the member doing it themselves, and an auditor
  // asking "how do you know they agreed" deserves to see which it was.
  await setMarketingMaster(memberId, optIn, "admin:member-record");
  if (optIn) await staffOptedIn(memberId);
  // An opt-out only, as above.
  if (!optIn) await mirrorConsent(memberId);
  return getMemberMarketing(actor, memberId);
}

// ── Token-authenticated preferences page (no session; caller verified the HMAC) ─

/** Master switch + category prefs for a member, keyed by id — for the no-sign-in
 *  preferences page. The caller MUST have verified the token first. */
export async function getMarketingByMember(memberId: string): Promise<(OwnMarketing & { firstName: string }) | null> {
  if (!UUID_RE.test(memberId)) return null;
  const [m] = await db.select({ optIn: marketingOnSql(), firstName: members.firstName }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return null;
  return { optIn: m.optIn, categories: await loadPrefs(memberId), firstName: m.firstName };
}

/** A staff opt-in never brings an archived mailing-list contact back. */
async function staffOptedIn(memberId: string): Promise<void> {
  const { blockStaffRevival } = await import("./mailchimp-sync.js");
  await blockStaffRevival(memberId);
}

/** Mirror a consent change out to any enabled extension (Mailchimp). Best-effort
 *  and a no-op when nothing is enabled — an integration must never be able to break
 *  a member saving their own preferences, or hold them behind a nightly run
 *  (`deferAdditions`). An archive is still sent before this returns. */
async function mirrorConsent(memberId: string): Promise<void> {
  try {
    const { syncMailchimpMember } = await import("./mailchimp-sync.js");
    await syncMailchimpMember(memberId, { deferAdditions: true });
  } catch {
    /* best-effort */
  }
}

/** Save a member's marketing prefs from the token page (no session; token-verified). */
export async function setMarketingByMember(memberId: string, optIn: boolean, categories: Partial<CategoryPrefs>, touched?: FormChoice["touched"]): Promise<boolean> {
  if (!UUID_RE.test(memberId)) return false;
  const [m] = await db.select({ id: members.id }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return false;
  const was = await getsNewsletter(memberId);
  if (!(await repeatNo(memberId, optIn))) await setMarketingMaster(memberId, optIn, "email-preferences:token");
  await applyFormCategories(memberId, categories, { touched });
  await dateOwnYes(memberId, was);
  await mirrorConsent(memberId);
  return true;
}

// ── Unsubscribe-link driven (token-verified by the caller, no session) ────────

/** Opt a member out of ONE category (a category-scoped unsubscribe link). The
 *  caller must have verified the HMAC token. Idempotent; returns the member's
 *  first name for the confirmation page. */
export async function optOutCategory(memberId: string, category: EmailCategory, opts: { mirror?: boolean; pressed?: boolean } = {}): Promise<{ ok: boolean; name?: string }> {
  const [m] = await db.select({ first: members.firstName }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return { ok: false };
  await applyPref(memberId, category, false);
  // An unsubscribe link used is a no given today, whatever date a row held.
  if (opts.pressed) await dateNo(memberId, category);
  if (opts.mirror !== false) await mirrorConsent(memberId);
  return { ok: true, name: m.first };
}

/**
 * An unsubscribe link opened, by the person or by a mail scanner (the token is
 * the caller's to verify). Its first opening unsubscribes. Opening the same one
 * again changes nothing, so it cannot move the date of the no or undo a yes
 * given since; `off` says whether they are still unsubscribed. `sent` is the
 * link's stamp (`marketingFooterLinks`): a later email's link is a new answer.
 */
export async function openUnsubscribeLink(memberId: string, category: EmailCategory | null, sent: string): Promise<{ ok: boolean; name?: string; off: boolean }> {
  if (!UUID_RE.test(memberId)) return { ok: false, off: false };
  const key = `${YEARLY_KEY}unsubscribe:${memberId}:${category ?? "all"}:${sent.slice(0, 16)}`;
  if (await isLimited(key, 1, YEAR_SECONDS)) {
    const now = await getMarketingByMember(memberId);
    if (!now) return { ok: false, off: false };
    return { ok: true, name: now.firstName, off: category ? !now.categories[category] : !now.optIn };
  }
  const done = category ? await optOutCategory(memberId, category, { pressed: true }) : await recordUnsubscribe(memberId);
  // Marked only once it has taken, so a failed first opening is tried again.
  if (done.ok) await refreshBlock(key, YEAR_SECONDS);
  return { ...done, off: done.ok };
}

// ── Send-path filter ─────────────────────────────────────────────────────────

/**
 * SQL fragment: this member has NOT opted out of `category`, for the audience
 * query alongside the marketing-consent and suppression conditions.
 *
 * 🛑 A CATEGORY THE MEMBER IS NOT OFFERED CANNOT SUPPRESS. `ad-hoc`, a direct
 * message from staff, is transactional. Opt-out rows recorded for it are kept
 * as consent evidence but do not gate a send: the alternative is an invisible
 * preference the member can neither see nor change. `TRUE` rather than a
 * narrower clause so the query planner drops it entirely.
 */
export function subscribedToCategory(category: EmailCategory): SQL {
  if (!isMemberSelectable(category)) return sql`true`;
  const notOptedOut = sql`not exists (select 1 from member_email_prefs p where p.member_id = ${members.id} and p.category = ${category})`;
  const follows = EMAIL_CATEGORIES.find((c) => c.key === category)?.follows;
  if (!follows) return notOptedOut;
  // The same rule as `followedSubscription`: an explicit choice wins, else follow.
  return sql`(${notOptedOut} and (exists (select 1 from member_email_prefs p where p.member_id = ${members.id} and p.category = ${optInKey(category)}) or ${subscribedToCategory(follows)}))`;
}
