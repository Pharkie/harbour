import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { db, withDatabaseSessionLock } from "../db/client.js";
import { emailSuppressions, extensionSettings, mailchimpCampaigns, mailchimpFormerAddresses, memberCommunications, memberNotes, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { consentingPeople, mailableSharedViews } from "./campaigns.js";
import { audienceForMembers } from "./campaigns-audience.js";
import { newsletterSql } from "./people-facets.js";
import { archiveRefusal, extensionDef, type HeldArchive } from "../lib/extensions.js";
import { SOURCE_JOIN } from "../lib/email-prefs.js";
import { MAILCHIMP_CLEANED } from "../lib/suppression.js";
import { extensionConfig, extensionLive, extensionStatus, recordExtensionSync } from "./extensions.js";
import { accountBillableContacts, archiveMember, audienceStats, campaignRecipients, contactStatus, deleteMemberPermanently, isMailchimpConfigured, listAudienceEmails, listSentCampaigns, MAILCHIMP_PLAN_LIMIT, planHeadroom, reviveMember, setMemberTags, upsertMember, verifyAudience, type McMemberInput, type McOk } from "./mailchimp.js";

// Harbour → Mailchimp projection (docs/extensions.md). services/mailchimp.ts is the
// dumb API client; this decides WHO to sync and WHICH tags they get.
//
// Harbour is the source of truth. Mailchimp holds a copy so the office can build
// newsletters in a tool it knows. The existing audience is read before adding
// contacts to keep the account inside its billing plan.

const KEY = "mailchimp";

/**
 * 🛑 The Society's LIVE Mailchimp audience: the office's working list, with the
 * contacts, tags and unsubscribe history it depends on. Only production writes
 * to it: anywhere else (the committee beta, a developer's machine) every write
 * path refuses this audience unless the caller passes an explicit
 * `confirmedLiveWrite`. Reads (the preview, the opt-out reconciliation) are
 * unaffected.
 *
 * Production is `HARBOUR_ENV=production`, the line cut-over writes into the
 * box's deploy/.env (docs/cut-over.md §5), so from then on the nightly sync and
 * each per-member update reach the live audience. Read on every call, not at
 * import, so the box's environment is the only switch. The bulk-add breaker
 * below holds in production too. Don't delete the guard.
 */
export const LIVE_AUDIENCE_ID = "0447d7df88";

const isProduction = (): boolean => process.env.HARBOUR_ENV === "production";

function refusesLiveWrite(audienceId: string, confirmed: boolean | undefined): boolean {
  return audienceId === LIVE_AUDIENCE_ID && !confirmed && !isProduction();
}

/**
 * Bulk-add circuit breaker. Mailchimp bills per contact and the Society sits close
 * to its plan's ceiling, so an unintended full sync (the nightly job firing
 * while the add-on is pointed somewhere for testing, say) would cost real money.
 *
 * A run that would CREATE more than this many contacts stops and records why,
 * rather than doing it. The cut-over sync passes `confirmedBulkAdd` deliberately.
 * 100 is comfortably above normal drift and far below "something has gone wrong".
 */
const MAX_UNCONFIRMED_NEW_CONTACTS = 100;
/**
 * The same kind of breaker for archives: a run that would take more than this
 * many contacts out of the audience takes none, says so, and waits for a person
 * (`confirmedBulkArchive`). Set by judgement, not from a measured run: a night's
 * new refusals are a handful (a save archives its own at once), while the
 * imported unsubscribes and dead addresses a first run can meet number about 170.
 */
export const MAX_UNCONFIRMED_ARCHIVES = 50;
const normalEmail = (email: string): string => email.trim().toLowerCase();

/** A single account-wide lock serialises Harbour's additions across nightly and
 * individual syncs. Opt-outs do not need the lock or the provider's contact counts. */
let pendingAdditions = Promise.resolve();
async function withAdditionLock<T>(run: () => Promise<T>): Promise<T> {
  // Queue locally first so a burst of profile updates needs only one dedicated
  // database connection waiting on the account-wide lock.
  const previous = pendingAdditions;
  const next = Promise.withResolvers<void>();
  pendingAdditions = next.promise;
  await previous;
  try {
    return await withDatabaseSessionLock("mailchimp-contact-additions", run);
  } finally {
    next.resolve();
  }
}

/**
 * Whether their yes was given at the address the record holds now: no earlier
 * than its last change (a paid or confirmed join tick has none to precede), and
 * not another record's, carried here by a merge (member-merge.ts).
 *
 * 🛑 Names `members.` in full: in a selected field Drizzle drops the table from
 * a column, and a subquery then reads its own.
 */
export const yesForThisAddressSql = () => sql<boolean>`(members.newsletter_opt_in_at >= coalesce((select max(a.created_at) from audit_log a where a.subject_id = members.id and a.action = 'member.email_changed'), '-infinity')
  and not exists (select 1 from members g where g.merged_into_id = members.id and g.newsletter_opt_in_at = members.newsletter_opt_in_at))`;

/** Whether their own yes is dated after the contact's last change in Mailchimp.
 *  Mailchimp dates no unsubscribe, and that change is never earlier than it, so
 *  a later yes is certainly later. Without either date the no wins. An imported
 *  yes has no date of its own (`newsletterOptInAt`). A yes given before the
 *  record had this address, or at another record's, says nothing about it. */
async function yesAfterUnsubscribe(contacts: { email: string; status: string; lastChanged?: string }[], people: { id: string; email: string }[]): Promise<Set<string>> {
  const unsubscribed = new Map(contacts.filter((c) => c.status === "unsubscribed").map((c) => [normalEmail(c.email), Date.parse(c.lastChanged ?? "")]));
  const candidates = people.filter((p) => unsubscribed.has(normalEmail(p.email)));
  if (!candidates.length) return new Set();
  const dated = await db
    .select({ id: members.id, yes: members.newsletterOptInAt })
    .from(members)
    .where(and(inArray(members.id, candidates.map((p) => p.id)), yesForThisAddressSql()));
  const yesAt = new Map(dated.map((d) => [d.id, d.yes?.getTime()]));
  return new Set(candidates.filter((p) => (yesAt.get(p.id) ?? 0) > unsubscribed.get(normalEmail(p.email))!).map((p) => normalEmail(p.email)));
}

async function additionPlan(audienceId: string, people: { id: string; email: string }[]): Promise<{ present: Set<string> | null; leftOff: Set<string>; leftUnsubscribed: Set<string>; readAt: Date; newCount: number; warning: string | null }> {
  const readAt = new Date();
  const existing = await listAudienceEmails(audienceId);
  if (!existing.ok) return { present: null, leftOff: new Set(), leftUnsubscribed: new Set(), readAt, newCount: 0, warning: "Could not count contacts in the target audience." };
  const present = new Set(existing.contacts.map((contact) => normalEmail(contact.email)));
  const leftOff = await staysArchived(audienceId, people, present);
  const newCount = new Set(people.map((person) => normalEmail(person.email)).filter((email) => !present.has(email) && !leftOff.has(email))).size;
  // Not written to: a write would move the contact's last change past their yes.
  const leftUnsubscribed = await yesAfterUnsubscribe(existing.contacts, people);
  const plan = { present, leftOff, leftUnsubscribed, readAt, newCount };
  if (!newCount) return { ...plan, warning: null };
  const account = await accountBillableContacts();
  if (!account.ok) return { ...plan, warning: "Could not read the account-wide Mailchimp contact count." };
  // The peak matters for billing, so planned archives cannot pay for additions.
  const peak = account.billable + newCount;
  return { ...plan, warning: peak > MAILCHIMP_PLAN_LIMIT ? `Adding ${newCount} contact(s) to ${account.billable} across all audiences would exceed the ${MAILCHIMP_PLAN_LIMIT} contact plan limit.` : null };
}

async function reportAdditionPause(warning: string, unsent = ""): Promise<void> {
  const error = `Mailchimp additions paused. ${warning} ${unsent || "Existing contacts can still be updated and opt-outs continue."}`;
  await recordExtensionSync(KEY, { ok: false, error });
  // The per-person path can run frequently. A continuing fault needs one notice,
  // rather than a separate email for every attempted addition.
  const { refreshBlock } = await import("./rate-limit.js");
  if (await refreshBlock("mailchimp-additions-paused", 3600)) {
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    await sendStaffNotice({ headline: "Mailchimp additions paused", what: `${error} Review the audience and plan in Mailchimp before the next sync.`, at: new Date() });
  }
}

/** Queue a check that archives this address if Harbour says it must go
 *  (`retryMailchimpArchive`). Never throws. */
async function queueArchiveCheck(email: string): Promise<void> {
  try {
    const { enqueueMailchimpArchiveCheck } = await import("./jobs.js");
    await enqueueMailchimpArchiveCheck(normalEmail(email));
  } catch (e) {
    console.error("[mailchimp] could not queue an archive check", e);
  }
}

/** Archive a current address and record that Harbour did it. */
async function archiveContact(audienceId: string, email: string): ReturnType<typeof archiveMember> {
  const before = await contactStatus(audienceId, email);
  const res = await archiveMember(audienceId, email);
  if (res.ok && !res.missing) await recordArchive(audienceId, normalEmail(email), before.ok ? before.status : null);
  return res;
}

/** Archive, queueing another try if Mailchimp does not take it. */
async function archiveOrRetry(audienceId: string, email: string): Promise<boolean> {
  const { ok } = await archiveContact(audienceId, email);
  if (!ok) await queueArchiveCheck(email);
  return ok;
}

/**
 * The queued half of an opt-out: archive the address if it must go now
 * (`shouldArchiveAddress`), and do nothing if not. Throws when Mailchimp refuses, so the queue
 * tries again; the last refusal is logged and shown on the add-on.
 */
export async function retryMailchimpArchive(email: string, lastAttempt: boolean): Promise<void> {
  const state = await ready();
  if (!state.ok || refusesLiveWrite(state.audienceId, undefined)) return;
  if (!(await shouldArchiveAddress(normalEmail(email)))) return;
  if ((await archiveContact(state.audienceId, email)).ok) return;
  if (lastAttempt) {
    const error = "An opt-out has not reached Mailchimp after several tries. Check the audience in Mailchimp.";
    console.error(`[mailchimp] ${error}`);
    await recordExtensionSync(KEY, { ok: false, error });
  }
  throw new Error("Mailchimp did not archive the contact");
}

/** Live = the extension is switched on AND the API key is present. */
async function ready(): Promise<{ ok: true; audienceId: string } | { ok: false }> {
  if (!(await isMailchimpConfigured())) return { ok: false };
  if (!(await extensionLive(KEY))) return { ok: false };
  const audienceId = (await extensionConfig(KEY)).audienceId;
  return audienceId ? { ok: true, audienceId } : { ok: false };
}

/**
 * A Harbour saved view's name → its Mailchimp tag, namespaced with "Harbour:".
 *
 * The prefix is a SAFETY boundary, not decoration. The sync sets every tag it
 * manages to an explicit active/inactive, so an un-prefixed tag sharing a name
 * with one the office created by hand ("Active Member", say) would be switched
 * OFF on every synced contact. The prefix means Harbour only touches its own tags.
 *
 * Mailchimp caps tags at 100 chars, so the view's name is trimmed to fit around it.
 */
export const TAG_PREFIX = "Harbour: ";
const tagName = (viewName: string): string => `${TAG_PREFIX}${viewName.trim()}`.slice(0, 100);

/** `leftArchived`: consenting people whose contact Mailchimp holds as archived,
 *  so they are not on the list. Neither synced nor failed. */
export type SyncResult = { synced: number; archived: number; leftArchived: number; failed: number; skipped: boolean };

/** The nightly job's one line. Counts only: it is kept in the job's output. */
export const syncSummary = (r: SyncResult): string =>
  `${r.synced} synced, ${r.archived} archived, ${r.failed} failed, ${r.leftArchived} left archived (not on the list)`;

/** Options for a BOUNDED run — proving the integration against a real audience
 *  without moving everyone's data. Unused by the nightly job, which syncs in full. */
export type SyncOptions = {
  /** Only these addresses (the safe way to test: you pick whose data moves). */
  onlyEmails?: string[];
  /** Or just the first N consenting people. */
  limit?: number;
  /** Override the configured audience (a one-off test target). */
  audienceId?: string;
  /** Required to write to the LIVE audience anywhere but production. Deliberate,
   *  per-run opt-in: see LIVE_AUDIENCE_ID. Without it, such a run is refused. */
  confirmedLiveWrite?: boolean;
  /** Required when a run would create more than MAX_UNCONFIRMED_NEW_CONTACTS
   *  contacts — the first full sync at cut-over. Contacts cost money. */
  confirmedBulkAdd?: boolean;
  /** Required when a run would archive more than MAX_UNCONFIRMED_ARCHIVES. */
  confirmedBulkArchive?: boolean;
};

/** Who Mailchimp holds a copy of: everybody who may be sent the newsletter, as
 *  the composer reads it (marketing on, Newsletter on, not suppressed, not
 *  archived). */
const newsletterAudience = () => consentingPeople("newsletter");

const recordedAs = (audienceId: string, email: string) => and(eq(mailchimpFormerAddresses.audienceId, audienceId), eq(mailchimpFormerAddresses.email, normalEmail(email)));

/** When the complaint now standing against this address was made, or null. */
async function complainedOfSpam(email: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: emailSuppressions.createdAt })
    .from(emailSuppressions)
    .where(and(eq(emailSuppressions.reason, "complaint"), sql`lower(trim(${emailSuppressions.email})) = ${normalEmail(email)}`))
    .limit(1);
  return row?.at ?? null;
}

/**
 * Whether Harbour may bring an archived contact back, for somebody who may be
 * sent the newsletter now (the callers have just asked). Never while a spam
 * complaint stands. Either Harbour archived it while it was subscribed, with no
 * complaint, and nobody but them has opted them in since; or their own yes is later than the contact's
 * last change in Mailchimp and than Harbour's last archive of it, was given at
 * the address they hold now (`yesForThisAddressSql`), and that address is shown
 * to be theirs or was on their record when they said it. A join's yes needs the
 * address shown to be theirs: anybody can type one and pay.
 * Once Mailchimp has refused, only a yes later than that tries again.
 */
async function mayReviveArchivedContact(audienceId: string, memberId: string, email: string, lastChanged: string | undefined): Promise<boolean> {
  const [row] = await db.select().from(mailchimpFormerAddresses).where(recordedAs(audienceId, email));
  if (await complainedOfSpam(email)) return false;
  const refused = row?.reviveRefusedAt?.getTime();
  if (refused !== undefined) {
    const [said] = await db.select({ yes: members.newsletterOptInAt }).from(members).where(eq(members.id, memberId));
    if (!said?.yes || said.yes.getTime() <= refused) return false;
  }
  if (row?.memberId === memberId && row.harbourArchivedSubscribed && !row.complained) return true;
  const changed = Date.parse(lastChanged ?? "");
  const [m] = await db
    .select({
      yes: members.newsletterOptInAt,
      source: members.marketingOptInSource,
      proved: provedSql(memberId),
      here: yesForThisAddressSql(),
      createdAt: members.createdAt,
    })
    .from(members)
    .where(eq(members.id, memberId));
  const yes = m?.yes?.getTime();
  if (!m || yes === undefined || Number.isNaN(changed)) return false;
  if (yes <= changed || (row?.harbourArchivedAt && yes <= row.harbourArchivedAt.getTime())) return false;
  return m.here && (m.proved || (m.source !== SOURCE_JOIN && yes >= m.createdAt.getTime()));
}

/** Harbour has just archived this current address. `before` is what it was then;
 *  one archived already keeps its record, for the nightly run archives again. */
async function recordArchive(audienceId: string, email: string, before: string | null): Promise<void> {
  const complaint = await complainedOfSpam(email);
  const complained = complaint !== null;
  const already = before === "archived";
  if (already && !complaint) return;
  const [holder] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(isNull(members.deletedAt), sql`lower(trim(${members.email})) = ${email}`))
    .limit(1);
  if (!holder) return;
  const archive = { harbourArchivedAt: new Date(), harbourArchivedSubscribed: before === "subscribed" };
  await db
    .insert(mailchimpFormerAddresses)
    .values({ memberId: holder.id, audienceId, email, complained, ...(already ? { harbourArchivedAt: complaint } : archive) })
    .onConflictDoUpdate({
      target: onSameAddress.target,
      set: {
        memberId: holder.id,
        theirs: sql`${mailchimpFormerAddresses.theirs} and ${mailchimpFormerAddresses.memberId} = excluded.member_id`,
        // A later yes must follow the complaint. Subscribed again since, the old
        // one is spent; another person's is not theirs.
        complained: before === "subscribed" ? complained : sql`excluded.complained or (${mailchimpFormerAddresses.complained} and ${mailchimpFormerAddresses.memberId} = excluded.member_id)`,
        ...(already ? { harbourArchivedAt: sql`greatest(${mailchimpFormerAddresses.harbourArchivedAt}, excluded.harbour_archived_at)` } : archive),
      },
    });
}

export async function blockStaffRevival(memberId: string): Promise<void> {
  await db.update(mailchimpFormerAddresses).set({ harbourArchivedSubscribed: false }).where(eq(mailchimpFormerAddresses.memberId, memberId));
}

/** Whether the office has been told this address was left archived. */
export async function isLeftArchived(email: string): Promise<boolean> {
  const [row] = await db
    .select({ id: mailchimpFormerAddresses.id })
    .from(mailchimpFormerAddresses)
    .where(and(eq(mailchimpFormerAddresses.email, normalEmail(email)), isNotNull(mailchimpFormerAddresses.leftOffNoteId)))
    .limit(1);
  return Boolean(row);
}

/** Of the people not in the listing, the addresses that will stay archived:
 *  they are no new contact, and the plan count must not say they are. A listing
 *  of the archived that cannot be read counts them all, the safe way for money. */
async function staysArchived(audienceId: string, people: { id: string; email: string }[], listed: Set<string>): Promise<Set<string>> {
  const left = new Set<string>();
  const missing = people.filter((person) => !listed.has(normalEmail(person.email)));
  if (!missing.length) return left;
  const archived = await listAudienceEmails(audienceId, "archived");
  if (!archived.ok) return left;
  const lastChanged = new Map(archived.contacts.filter((c) => c.status === "archived").map((c) => [normalEmail(c.email), c.lastChanged]));
  for (const person of missing) {
    const email = normalEmail(person.email);
    if (lastChanged.has(email) && !(await mayReviveArchivedContact(audienceId, person.id, email, lastChanged.get(email)))) left.add(email);
  }
  return left;
}

/** Mailchimp would not take an archived contact back: leave it alone. */
async function rememberRefused(audienceId: string, memberId: string, email: string): Promise<void> {
  const reviveRefusedAt = new Date();
  await db
    .insert(mailchimpFormerAddresses)
    .values({ memberId, audienceId, email: normalEmail(email), reviveRefusedAt })
    .onConflictDoUpdate({ target: onSameAddress.target, set: { reviveRefusedAt } });
}

/** Tell the office, once, that a person was left archived despite their yes. */
async function noteLeftOff(audienceId: string, memberId: string, email: string): Promise<void> {
  const [row] = await db.select().from(mailchimpFormerAddresses).where(recordedAs(audienceId, email));
  if (row?.memberId === memberId && row.leftOffNoteId) return;
  const former = await db
    .select({ email: mailchimpFormerAddresses.email })
    .from(mailchimpFormerAddresses)
    .where(and(eq(mailchimpFormerAddresses.audienceId, audienceId), eq(mailchimpFormerAddresses.memberId, memberId), eq(mailchimpFormerAddresses.theirs, true), ne(mailchimpFormerAddresses.email, normalEmail(email))));
  const still: string[] = [];
  for (const old of former) {
    const contact = await contactStatus(audienceId, old.email);
    if (contact.ok && contact.status === "subscribed") still.push(old.email);
  }
  const body = leftOffNote(normalEmail(email), still);
  // Another person's evidence stays theirs, so this note is remembered by its words.
  if (row && row.memberId !== memberId && row.theirs) {
    const [said] = await db.select({ id: memberNotes.id }).from(memberNotes).where(and(eq(memberNotes.memberId, memberId), eq(memberNotes.body, body))).limit(1);
    if (!said) await addNote(memberId, body);
    return;
  }
  await dropNote(row?.leftOffNoteId ?? null);
  const leftOffNoteId = await addNote(memberId, body);
  await db
    .insert(mailchimpFormerAddresses)
    .values({ memberId, audienceId, email: normalEmail(email), leftOffNoteId })
    .onConflictDoUpdate({ target: onSameAddress.target, set: { memberId, theirs: sql`${mailchimpFormerAddresses.theirs} and ${mailchimpFormerAddresses.memberId} = excluded.member_id`, complained: onSameAddress.set.complained, leftOffNoteId } });
}

/** The listing leaves archived contacts out, so whatever it holds is no longer
 *  as Harbour left it: take the note away. An archive made since the listing was
 *  read (`readAt`) is not in it, and stands. */
async function forgetListed(audienceId: string, listed: Set<string>, readAt: Date): Promise<void> {
  const rows = await db
    .select()
    .from(mailchimpFormerAddresses)
    .where(and(eq(mailchimpFormerAddresses.audienceId, audienceId), or(eq(mailchimpFormerAddresses.harbourArchivedSubscribed, true), isNotNull(mailchimpFormerAddresses.leftOffNoteId))));
  for (const row of rows) {
    if (!listed.has(row.email) || (row.harbourArchivedAt && row.harbourArchivedAt >= readAt)) continue;
    await dropNote(row.leftOffNoteId);
    await db.update(mailchimpFormerAddresses).set({ harbourArchivedSubscribed: false, leftOffNoteId: null, reviveRefusedAt: null }).where(eq(mailchimpFormerAddresses.id, row.id));
  }
}

/** Add a person who is not in the audience's listing. That listing leaves
 *  archived contacts out, so ask first: an archived one is written only if it
 *  may come back. */
async function addContact(audienceId: string, memberId: string, member: McMemberInput): Promise<McOk & { status?: string }> {
  const contact = await contactStatus(audienceId, member.email);
  let res: McOk & { status?: string };
  if (contact.ok && contact.status === "archived") {
    if (!(await mayReviveArchivedContact(audienceId, memberId, member.email, contact.lastChanged))) {
      await noteLeftOff(audienceId, memberId, member.email);
      return { ok: true, status: "archived" };
    }
    res = await reviveMember(audienceId, member.email);
    if (res.ok && res.status === "archived") {
      await rememberRefused(audienceId, memberId, member.email);
      await noteLeftOff(audienceId, memberId, member.email);
    }
  } else res = await upsertMember(audienceId, member);
  // `theirs` only when there was no such contact before.
  if (res.ok && res.status === "subscribed") await rememberAdded(audienceId, memberId, member.email, contact.ok && contact.status === null);
  return res;
}

/** Refresh a contact that exists. An archived one is never written: where the
 *  listing does not show it, ask first. A write moves the contact's last change,
 *  so none goes to one whose status can't be read, or whose owner has said yes
 *  since unsubscribing ("untouched"). */
async function updateContact(audienceId: string, memberId: string, member: McMemberInput, listed: boolean): Promise<McOk & { status?: string }> {
  if (!listed) {
    const contact = await contactStatus(audienceId, member.email);
    if (!contact.ok) return contact;
    if (contact.status === "archived") return { ok: true, status: "archived" };
    const held = { email: member.email, status: contact.status ?? "", lastChanged: contact.lastChanged };
    if ((await yesAfterUnsubscribe([held], [{ id: memberId, email: member.email }])).size) return { ok: true, status: "untouched" };
  }
  return upsertMember(audienceId, member, true);
}

/**
 * Push the current newsletter audience to Mailchimp, and tag each person with the
 * shared Harbour saved views they are in.
 *
 * Idempotent: every write is an upsert keyed on the email hash, so re-running is
 * safe and is the normal recovery path. No-ops entirely when the extension is off
 * or unconfigured, so it's safe to schedule unconditionally.
 */
export async function syncMailchimpAudience(opts: SyncOptions = {}): Promise<SyncResult> {
  const state = await ready();
  if (!state.ok) return { synced: 0, archived: 0, leftArchived: 0, failed: 0, skipped: true };
  const audienceId = opts.audienceId ?? state.audienceId;
  if (refusesLiveWrite(audienceId, opts.confirmedLiveWrite)) {
    await recordExtensionSync(KEY, { ok: false, error: "Refused: only production writes to the live Mailchimp audience." });
    return { synced: 0, archived: 0, leftArchived: 0, failed: 0, skipped: true };
  }

  try {
    // The SAME audience rule the Harbour composer uses, so the two senders can
    // never disagree about who's reachable.
    let people = await newsletterAudience();
    // A bounded first run against a REAL audience: prove the mechanics on a few
    // people before pushing everyone. `onlyEmails` beats a bare limit because you
    // choose exactly whose data moves — addresses you control.
    if (opts.onlyEmails?.length) {
      const wanted = new Set(opts.onlyEmails.map((e) => e.trim().toLowerCase()));
      people = people.filter((p) => wanted.has(p.email.toLowerCase()));
    } else if (opts.limit != null) {
      people = people.slice(0, Math.max(0, opts.limit));
    }
    const consenting = new Map(people.map((p) => [p.id, p]));

    // Which shared saved views each person is in → their tags. Evaluated once
    // per view rather than once per person.
    const tagsByPerson = new Map<string, Set<string>>();
    const allTags: string[] = [];
    for (const view of await mailableSharedViews()) {
      const tag = tagName(view.name);
      if (!tag) continue;
      allTags.push(tag);
      for (const id of view.memberIds) {
        if (!consenting.has(id)) continue; // a view can select people we may not mail
        if (!tagsByPerson.has(id)) tagsByPerson.set(id, new Set());
        tagsByPerson.get(id)!.add(tag);
      }
    }

    const writes = await withAdditionLock(async () => {
      if (!people.length) return { synced: 0, leftArchived: 0, failed: 0, warning: null, refused: null, newCount: 0 };
      const plan = await additionPlan(audienceId, people);
      if (plan.present) await forgetListed(audienceId, plan.present, plan.readAt);
      // The existing separate circuit breaker only permits large additions with
      // explicit confirmation; confirmation never overrides the plan ceiling.
      if (!plan.warning && !opts.confirmedBulkAdd && plan.newCount > MAX_UNCONFIRMED_NEW_CONTACTS) {
        return { synced: 0, leftArchived: 0, failed: 0, warning: null, refused: tooManyNew(plan.newCount), newCount: plan.newCount };
      }
      let synced = 0;
      let leftArchived = 0;
      let failed = 0;
      for (const p of people) {
        const present = plan.present?.has(normalEmail(p.email)) ?? false;
        const staysOff = plan.leftOff.has(normalEmail(p.email));
        if (!staysOff && !present && plan.present && plan.warning) {
          failed += 1;
          continue;
        }
        // PATCH cannot accidentally recreate a contact archived since the read.
        // If membership is unknown we can still attempt updates, but never add.
        // Consent or the address may have changed while the run waited or while
        // earlier contacts were being processed. Use the same live audience gate.
        const [current] = await audienceForMembers([p.id], true, "newsletter");
        if (!current || normalEmail(current.email) !== normalEmail(p.email)) continue;
        const member = { email: current.email, firstName: current.first, lastName: current.last };
        if (staysOff) {
          await noteLeftOff(audienceId, p.id, p.email);
          leftArchived += 1;
          continue;
        }
        if (plan.leftUnsubscribed.has(normalEmail(p.email))) continue;
        const adding = !present && !plan.warning;
        const res = adding ? await addContact(audienceId, p.id, member) : await updateContact(audienceId, p.id, member, present);
        // An opt-out can arrive while the PUT is in flight. Undo a new addition
        // if Harbour now says the address must go, even when
        // the PUT reports failure: Mailchimp may have applied it.
        if (adding && await shouldArchiveAddress(normalEmail(p.email))) {
          if (!(await archiveOrRetry(audienceId, p.email))) failed += 1;
          continue;
        }
        if (!res.ok) {
          failed += 1;
          continue;
        }
        if (res.status === "untouched") continue;
        // Archived, so not on the list (a PATCH answers this too).
        if (res.status === "archived") {
          leftArchived += 1;
          continue;
        }
        if (adding && res.status !== "subscribed") continue;
        // Send each managed tag with an explicit active/inactive state.
        const mine = tagsByPerson.get(p.id) ?? new Set<string>();
        if (allTags.length) await setMemberTags(audienceId, p.email, allTags.map((t) => ({ name: t, active: mine.has(t) })));
        // An unsubscribed or cleaned contact is updated, and is not on the list.
        if (res.status === "subscribed") synced += 1;
      }
      return { synced, leftArchived, failed, warning: plan.warning, refused: null, newCount: plan.newCount };
    });
    const { synced, leftArchived, failed } = writes;

    // Anyone Mailchimp holds who has said no in Harbour gets archived. Somebody
    // never asked about email stays as they are.
    // We only archive people we know about (previously synced or suppressed) — we
    // never enumerate and prune the whole Mailchimp audience, because that would
    // delete contacts the office added by other means.
    //
    // A bounded run only writes the contacts the caller chose to sync.
    const bounded = Boolean(opts.onlyEmails?.length || opts.limit != null);
    // A refused run adds nobody, and still archives those who have said no.
    const sweep: Awaited<ReturnType<typeof archiveRefusals>> = bounded ? { archived: 0, failed: 0 } : await archiveRefusals(audienceId, opts.confirmedBulkArchive, writes.newCount, opts.confirmedBulkAdd);
    const { archived } = sweep;
    // A refused run has said why already, with its own count.
    const unsent = [sweep.refused, sweep.unread, writes.refused ? "" : sweep.movesRefused, sweep.failed ? `${sweep.failed} opt-out${sweep.failed === 1 ? "" : "s"} did not reach Mailchimp and will be retried.` : ""].filter(Boolean).join(" ");
    if (sweep.refused) {
      const { sendStaffNotice } = await import("./staff-change-notice.js");
      await sendStaffNotice({ headline: "Mailchimp archiving stopped", what: `${sweep.refused} To go ahead, a superadmin confirms it in Harbour under Settings, then Add-ons.`, at: new Date() });
    }
    if (writes.refused) {
      await recordExtensionSync(KEY, { ok: false, error: [writes.refused, unsent].filter(Boolean).join(" ") });
      return { synced: 0, archived, leftArchived, failed: sweep.failed, skipped: true };
    }

    // A run where contacts failed is not a clean run: recording ok regardless
    // would show a fresh green lastSyncAt on a night every upsert failed.
    const errors = [failed > 0 ? `${failed} of ${people.length} contacts failed to sync — they'll be retried on the next run.` : "", unsent].filter(Boolean).join(" ");
    // A move held back by the plan limit is a pause too.
    const paused = writes.warning ?? sweep.movesPaused;
    if (paused) await reportAdditionPause(paused, unsent);
    else await recordExtensionSync(KEY, errors ? { ok: false, error: errors } : { ok: true });
    return { synced, archived, leftArchived, failed: failed + sweep.failed, skipped: false };
  } catch (e) {
    const error = e instanceof Error ? e.message : "Mailchimp sync failed";
    await recordExtensionSync(KEY, { ok: false, error });
    return { synced: 0, archived: 0, leftArchived: 0, failed: 0, skipped: false };
  }
}

// ── Who is archived ──────────────────────────────────────────────────────────
// ONE rule, for the nightly run, one person, the queued retry and the preview:
// an address goes only when its person has said no. A recorded unsubscribe, the
// Newsletter switch off, an archived record, or an address on the failed list
// (`email_suppressions`). Somebody merely never asked (staff-added, a speaker,
// an event booker, an imported person the old site held no answer for) stays,
// and a Mailchimp signup is not copied into Harbour.

/** A record that says no. `newsletterSql`, read beside it, wins. */
export const saidNoSql = () => sql<boolean>`(${members.unsubscribedAt} is not null
  or ${members.filingState} = 'archived'
  or exists (select 1 from member_email_prefs p where p.member_id = members.id and p.category = 'newsletter'))`;

/** Must this address leave the audience? An address nobody holds any more
 *  (changed, or erased) goes too: only Harbour's own writes ask about one. */
async function shouldArchiveAddress(email: string): Promise<boolean> {
  // The member email key is case-sensitive. Consider any historical spelling
  // that Mailchimp maps to this same subscriber, in a single database snapshot.
  const holders = db
    .select({ subscribed: newsletterSql(), saidNo: saidNoSql(), failed: sql<boolean>`false` })
    .from(members)
    .where(and(isNull(members.deletedAt), sql`lower(trim(${members.email})) = ${email}`));
  const failedList = db
    .select({ subscribed: sql<boolean>`false`, saidNo: sql<boolean>`true`, failed: sql<boolean>`true` })
    .from(emailSuppressions)
    .where(sql`lower(trim(${emailSuppressions.email})) = ${email}`);
  const states = await holders.unionAll(failedList);
  if (states.some((state) => state.failed)) return true;
  // One record that subscribes keeps a shared address.
  if (states.some((state) => state.subscribed)) return false;
  return !states.length || states.some((state) => state.saidNo);
}

/** Every address worth asking `shouldArchiveAddress` about: those whose record
 *  says no, and the failed list. */
async function refusedAddresses(): Promise<Set<string>> {
  const refused = db
    .select({ email: members.email })
    .from(members)
    .where(and(isNull(members.deletedAt), saidNoSql()));
  const failedList = db.select({ email: emailSuppressions.email }).from(emailSuppressions);
  const rows = await refused.unionAll(failedList);
  return new Set(rows.map(({ email }) => normalEmail(email)));
}

/** The addresses of a listing that are not already archived. */
const unarchived = (contacts: { email: string; status: string }[]): Set<string> =>
  new Set(contacts.filter((c) => c.status !== "archived").map((c) => normalEmail(c.email)));

/** Every address the rule says must go. */
async function addressesToArchive(): Promise<string[]> {
  const due: string[] = [];
  for (const email of await refusedAddresses()) if (await shouldArchiveAddress(email)) due.push(email);
  return due;
}

const tooManyNew = (count: number): string =>
  `Refused: would create ${count} new Mailchimp contacts (limit ${MAX_UNCONFIRMED_NEW_CONTACTS} without confirmation). Contacts are billed.`;

/** `adding`: the new contacts this run has already counted, which moves join
 *  under the same stop. */
async function archiveRefusals(audienceId: string, confirmed: boolean | undefined, adding = 0, confirmedBulkAdd?: boolean): Promise<{ archived: number; failed: number; refused?: string; unread?: string; movesRefused?: string; movesPaused?: string }> {
  const due = await addressesToArchive();
  // The breaker counts those still in the audience, as the preview does;
  // without a list of it, every one of them.
  const listed = await listAudienceEmails(audienceId);
  const present = listed.ok ? unarchived(listed.contacts) : null;
  const former = await formerAddressesDue(audienceId);
  const all = [...due, ...former.map((row) => row.email)];
  const held = [...new Set(present ? all.filter((email) => present.has(email)) : all)];
  // A superadmin's confirmation covers the contacts they were shown, in the
  // audience they were shown for, and no others: those go, and anyone more waits
  // to be asked about.
  const stored = await storedHeldArchive();
  const covered = new Set(stored?.audienceId === audienceId ? [...(stored.confirmed ? stored.emails : []), ...(stored.agreed ?? [])] : []);
  let waiting = new Set<string>();
  if (!confirmed && held.length > MAX_UNCONFIRMED_ARCHIVES) {
    const extra = held.filter((email) => !covered.has(email));
    if (extra.length) {
      // Without Mailchimp's list nobody knows who is still on it, so there is
      // no list to show or to keep.
      if (!present) return { archived: 0, failed: 0, unread: "Couldn’t read the Mailchimp list, so nobody was archived." };
      if (extra.length === held.length) {
        await storeHeldArchive({ at: new Date().toISOString(), audienceId, emails: held, confirmed: false });
        return { archived: 0, failed: 0, refused: archiveRefusal(held.length, MAX_UNCONFIRMED_ARCHIVES) };
      }
      waiting = new Set(extra);
    }
  }
  let archived = 0;
  let failed = 0;
  const settled = new Set<string>();
  for (const email of due) {
    if (waiting.has(email)) continue;
    // Earlier requests may have taken long enough for this address to change
    // hands or for its consent or suppression to change. Check at each write.
    if (!(await shouldArchiveAddress(email))) {
      settled.add(email);
      continue;
    }
    if (await archiveOrRetry(audienceId, email)) {
      archived += 1;
      settled.add(email);
    } else failed += 1;
  }
  const moves = former.filter((row) => row.move && !waiting.has(row.email)).length;
  const movesRefused = !confirmedBulkAdd && moves && adding + moves > MAX_UNCONFIRMED_NEW_CONTACTS ? tooManyNew(adding + moves) : undefined;
  let movesPaused: string | undefined;
  for (const row of former) {
    if (waiting.has(row.email) || (row.move && movesRefused)) continue;
    const done = await archiveFormer(audienceId, row, new Date());
    if (done === null) continue;
    if (typeof done === "object") movesPaused = done.paused;
    else if (done) {
      archived += 1;
      settled.add(row.email);
    } else failed += 1;
  }
  // A yes stays for whoever it covered and has not been archived yet.
  const agreed = held.filter((email) => covered.has(email) && !settled.has(email));
  if (waiting.size) await storeHeldArchive({ at: new Date().toISOString(), audienceId, emails: [...waiting], confirmed: false, agreed });
  else if (agreed.length) await storeHeldArchive({ at: stored!.at, audienceId, emails: agreed, confirmed: true });
  else if (stored) await storeHeldArchive(null);
  return { archived, failed, movesRefused, movesPaused };
}

// ── A stopped bulk archive ───────────────────────────────────────────────────

async function storedHeldArchive() {
  const [row] = await db.select({ held: extensionSettings.heldArchive }).from(extensionSettings).where(eq(extensionSettings.key, KEY));
  return row?.held ?? null;
}

async function storeHeldArchive(held: Awaited<ReturnType<typeof storedHeldArchive>>): Promise<void> {
  await db.update(extensionSettings).set({ heldArchive: held }).where(eq(extensionSettings.key, KEY));
}

/** The stored list if it still asks a question: unconfirmed, the add-on on, and
 *  made for the audience it is set to now. */
async function askingHeldArchive() {
  const stored = await storedHeldArchive();
  if (!stored || stored.confirmed || !stored.emails.length) return null;
  const status = await extensionStatus(KEY);
  return status?.enabled && status.settings.audienceId === stored.audienceId ? stored : null;
}

/** The stopped archive still waiting for a superadmin, with who each address
 *  belongs to where Harbour knows. Null when none waits. */
export async function heldArchive(): Promise<HeldArchive | null> {
  const stored = await askingHeldArchive();
  if (!stored) return null;
  const who = { email: members.email, first: members.firstName, last: members.lastName };
  const former = await db
    .select({ email: mailchimpFormerAddresses.email, first: members.firstName, last: members.lastName })
    .from(mailchimpFormerAddresses)
    .innerJoin(members, eq(members.id, mailchimpFormerAddresses.memberId))
    .where(inArray(mailchimpFormerAddresses.email, stored.emails));
  const current = await db
    .select(who)
    .from(members)
    .where(and(isNull(members.deletedAt), inArray(sql`lower(trim(${members.email}))`, stored.emails)));
  // A current holder's name wins over whoever had the address before.
  const names = new Map([...former, ...current].map((p) => [normalEmail(p.email), `${p.first} ${p.last}`.trim()]));
  const contacts = stored.emails.map((email) => ({ email, name: names.get(email) || null }));
  contacts.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email, "en-GB"));
  return { at: stored.at, contacts };
}

/** How many contacts wait, for an agent: no names, no addresses. */
export async function heldArchiveCount(): Promise<number> {
  return (await askingHeldArchive())?.emails.length ?? 0;
}

/** Take an erased person's addresses out of the stored list. */
export async function forgetHeldAddresses(addresses: string[]): Promise<void> {
  const stored = await storedHeldArchive();
  if (!stored) return;
  const gone = new Set(addresses.map(normalEmail));
  const emails = stored.emails.filter((email) => !gone.has(email));
  const agreed = (stored.agreed ?? []).filter((email) => !gone.has(email));
  if (emails.length === stored.emails.length && agreed.length === (stored.agreed ?? []).length) return;
  await storeHeldArchive(emails.length || agreed.length ? { ...stored, emails, agreed } : null);
}

/** A superadmin says yes to the list they were shown (`at` names it). The next
 *  sync does it; the caller queues one. Never with an API key. */
export async function confirmHeldArchive(actor: Actor, at: string): Promise<void> {
  assertSuperadmin(actor);
  const stored = await askingHeldArchive();
  const [row] =
    stored && stored.at === at
      ? await db
          .update(extensionSettings)
          .set({ heldArchive: { ...stored, confirmed: true } })
          .where(and(eq(extensionSettings.key, KEY), sql`${extensionSettings.heldArchive}->>'at' = ${at}`))
          .returning({ key: extensionSettings.key })
      : [];
  if (!row) throw new ServiceError("invalid", "The list has changed. Reload the page and check it again.");
  await recordAudit({
    actor,
    action: "extension.bulk_archive_confirmed",
    subjectLabel: extensionDef(KEY)!.name,
    detail: { extension: KEY, count: stored!.emails.length },
  });
}

// ── Former addresses ─────────────────────────────────────────────────────────
// A changed sign-in email leaves the old contact subscribed. It is archived
// only on evidence that the contact is this person's: a link emailed to the
// address was used, or Harbour itself put it on the list for them. A mistyped
// address has neither, so it is left alone and noted for the office. It is also
// never archived before the person's new address is on the list, unless their
// record says no. Somebody never asked about the newsletter is not in the
// nightly additions, so their subscription is moved here (`moveSubscription`),
// once a link emailed to the new address has been used (`provedSql`), from an
// address proved theirs or the one they had before the office first changed it
// (`mayMove`). Until then the old address keeps it, and no consent is
// recorded, by the nightly run only: a save must not wait for the
// addition lock. Tried at the change and every night; the office is told
// when that has failed for a week. The row stays, so erasure can still reach
// the address. It is recorded whenever an audience id is set; Mailchimp is
// called only while the add-on is on and may write.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type FormerAddress = typeof mailchimpFormerAddresses.$inferSelect;

const NOTE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const leftOffNote = (email: string, former: string[]): string =>
  [`${email} is archived in Mailchimp, so the newsletter is not reaching it. Harbour has not put it back: they may have unsubscribed there. If they want it, restore the contact in Mailchimp.`, ...former.map((old) => `Their former address ${old} is still on the list.`)].join(" ");
const formerAddressNote = (email: string): string =>
  `Mailchimp has not archived the former address ${email} after a week of tries. Harbour is still trying each night. Check the audience in Mailchimp.`;
const leftAloneNote = (email: string): string =>
  `The former address ${email} is still on the Mailchimp list, and Harbour has left it alone. If it was theirs, archive it in Mailchimp.`;
const waitingNote = (email: string): string => `The newsletter still goes to ${email}, and moves once they use a link sent to their new address.`;

/** A link emailed to the address the record holds now was used, since staff last
 *  changed it. A password set within an hour of staff copying a reset link (and
 *  no link emailed since the copy) proves nothing: the link never went there. */
export const provedSql = (memberId: string) => sql<boolean>`exists (
  select 1 from audit_log a where a.subject_id = ${memberId}
    and (a.action = 'member.email_verified'
      or (a.action = 'auth.password_set' and a.detail->>'via' = 'reset-link'
        and coalesce((select l.detail->>'route' from audit_log l where l.subject_id = ${memberId} and l.action = 'member.password_reset_link'
          and l.created_at between a.created_at - interval '1 hour' and a.created_at order by l.created_at desc limit 1), '') <> 'copy')
      or (a.action = 'member.email_changed' and a.detail->>'via' = 'confirm-link'))
    and a.created_at > coalesce((select max(s.created_at) from audit_log s where s.subject_id = ${memberId}
      and s.action = 'member.email_changed' and coalesce(s.detail->>'via', '') <> 'confirm-link'), '-infinity'))`;

/** Never asked about the newsletter, at an address the office has not changed
 *  before: asked before the change being made is audited. */
const mayMoveFromSql = (memberId: string) => sql<boolean>`exists (
  select 1 from ${members} where ${members.id} = ${memberId} and not ${saidNoSql()} and not ${newsletterSql()})
  and not exists (select 1 from audit_log a where a.subject_id = ${memberId}
    and a.action = 'member.email_changed' and coalesce(a.detail->>'via', '') <> 'confirm-link')`;

/** Evidence already held for this person stands; another person's does not. */
const onSameAddress = {
  target: [mailchimpFormerAddresses.audienceId, mailchimpFormerAddresses.email],
  set: {
    memberId: sql`excluded.member_id`,
    theirs: sql`excluded.theirs or (${mailchimpFormerAddresses.memberId} = excluded.member_id and ${mailchimpFormerAddresses.theirs})`,
    archivedFrom: null,
    firstFailedAt: null,
    mayMove: sql`excluded.may_move or (${mailchimpFormerAddresses.memberId} = excluded.member_id and ${mailchimpFormerAddresses.mayMove})`,
    complained: sql`${mailchimpFormerAddresses.complained} and ${mailchimpFormerAddresses.memberId} = excluded.member_id`,
    harbourArchivedSubscribed: false,
  },
};

/** Harbour has just put this address on the list for this person. */
async function rememberAdded(audienceId: string, memberId: string, email: string, created: boolean): Promise<void> {
  const [row] = await db.select().from(mailchimpFormerAddresses).where(recordedAs(audienceId, email));
  await dropNote(row?.leftOffNoteId ?? null);
  await db
    .insert(mailchimpFormerAddresses)
    .values({ memberId, audienceId, email: normalEmail(email), theirs: created })
    .onConflictDoUpdate({ target: onSameAddress.target, set: { ...onSameAddress.set, leftOffNoteId: null, reviveRefusedAt: null } });
}

/** The audience a change of address must be taken out of, or null when none was
 *  ever set, so nothing was synced. Asked before the change's transaction. */
export async function formerAddressAudience(previous: string, next: string): Promise<string | null> {
  if (normalEmail(previous) === normalEmail(next)) return null;
  return (await extensionConfig(KEY)).audienceId || null;
}

/** Record the old address in the change's own transaction, before the change is
 *  audited. `heldBy` is the record that had it, when a merge passes it on. */
export async function rememberFormerAddress(tx: Tx, audienceId: string, memberId: string, previous: string, heldBy: string = memberId): Promise<void> {
  await tx
    .insert(mailchimpFormerAddresses)
    .values({ memberId, audienceId, email: normalEmail(previous), theirs: provedSql(heldBy), mayMove: mayMoveFromSql(heldBy) })
    .onConflictDoUpdate(onSameAddress);
}

type FormerForErasure = { email: string; theirs: boolean; archived: boolean };

/** The former addresses recorded for these people, for erasure. */
export async function formerAddressesOf(memberIds: string[]): Promise<FormerForErasure[]> {
  const rows = await db
    .select({ email: mailchimpFormerAddresses.email, theirs: mailchimpFormerAddresses.theirs, archivedFrom: mailchimpFormerAddresses.archivedFrom })
    .from(mailchimpFormerAddresses)
    .where(inArray(mailchimpFormerAddresses.memberId, memberIds));
  return rows.map(({ email, theirs, archivedFrom }) => ({ email, theirs, archived: archivedFrom !== null }));
}

async function dropNote(noteId: string | null): Promise<void> {
  if (noteId) await db.delete(memberNotes).where(eq(memberNotes.id, noteId));
}

async function addNote(memberId: string, body: string): Promise<string> {
  const [note] = await db.insert(memberNotes).values({ memberId, author: "Mailchimp", body }).returning({ id: memberNotes.id });
  return note!.id;
}

async function failedToArchive(row: FormerAddress, now: Date): Promise<void> {
  const since = row.firstFailedAt ?? now;
  const noteId = row.noteId ?? (now.getTime() - since.getTime() >= NOTE_AFTER_MS ? await addNote(row.memberId, formerAddressNote(row.email)) : null);
  await db.update(mailchimpFormerAddresses).set({ firstFailedAt: since, noteId }).where(eq(mailchimpFormerAddresses.id, row.id));
}

/** Whether a never-asked person's subscription may be put at `email`, which
 *  Mailchimp now holds as `status`: an address it has never held, or one
 *  Harbour itself archived while it was subscribed (a move corrected back).
 *  Never one unsubscribed, cleaned or archived by anybody else, one Mailchimp
 *  has refused, or one Harbour says must be off the list. */
async function mayMoveTo(audienceId: string, memberId: string, email: string, status: string | null): Promise<boolean> {
  if (await shouldArchiveAddress(email)) return false;
  if (status !== null && status !== "archived") return false;
  const [row] = await db.select().from(mailchimpFormerAddresses).where(recordedAs(audienceId, email));
  if (row?.reviveRefusedAt) return false;
  if (status === null) return true;
  return row?.memberId === memberId && row.harbourArchivedSubscribed && !row.complained;
}

/** Whether a live record holds this address now. */
async function addressOnARecord(email: string): Promise<boolean> {
  const [holder] = await db.select({ id: members.id }).from(members).where(and(isNull(members.deletedAt), sql`lower(trim(${members.email})) = ${email}`)).limit(1);
  return Boolean(holder);
}

/** A write that may have added this address got no answer: should the contact be
 *  there next time, Harbour put it there (`claimAdded`). */
async function rememberUnanswered(audienceId: string, memberId: string, email: string): Promise<void> {
  const firstFailedAt = new Date();
  await db
    .insert(mailchimpFormerAddresses)
    .values({ memberId, audienceId, email, firstFailedAt })
    .onConflictDoUpdate({ target: onSameAddress.target, set: { memberId, firstFailedAt } });
}

async function claimAdded(audienceId: string, memberId: string, email: string): Promise<void> {
  const [row] = await db.select().from(mailchimpFormerAddresses).where(recordedAs(audienceId, email));
  if (row?.memberId === memberId && row.firstFailedAt) await rememberAdded(audienceId, memberId, email, true);
}

/** Put a never-asked person's subscription at the address on their record now,
 *  before the former one is archived. True once it is there, null when there is
 *  no longer a subscription to move, false to try again, and why when the plan
 *  limit holds it back. */
async function moveSubscription(audienceId: string, row: FormerAddress): Promise<boolean | null | { paused: string }> {
  return withAdditionLock(async () => {
    // Read again: the run may have waited, and either may have changed. A
    // former address somebody holds again, this person included, stays.
    if (await addressOnARecord(row.email)) return null;
    const old = await contactStatus(audienceId, row.email);
    if (!old.ok) return false;
    const [person] = await db.select({ email: members.email, first: members.firstName, last: members.lastName, saidNo: saidNoSql(), proved: provedSql(row.memberId) }).from(members).where(eq(members.id, row.memberId));
    // The office may have changed it again, to one not yet confirmed.
    if (old.status !== "subscribed" || !person || person.saidNo || !person.proved) return null;
    const email = normalEmail(person.email);
    const current = await contactStatus(audienceId, email);
    if (!current.ok) return false;
    if (current.status === "subscribed") return true;
    if (!(await mayMoveTo(audienceId, row.memberId, email, current.status))) return null;
    const account = await accountBillableContacts();
    if (!account.ok || account.billable >= MAILCHIMP_PLAN_LIMIT) {
      // A pause, reported as one, and no failure of the former address.
      const paused = account.ok ? `The account holds ${account.billable} contacts, at the ${MAILCHIMP_PLAN_LIMIT} contact plan limit.` : "Could not read the account-wide Mailchimp contact count.";
      await reportAdditionPause(paused);
      return { paused };
    }
    // Queued first, so the recheck below survives a restart.
    await queueArchiveCheck(email);
    const res = current.status === "archived" ? await reviveMember(audienceId, email) : await upsertMember(audienceId, { email, firstName: person.first, lastName: person.last });
    // Whatever the write reports: Mailchimp may have applied it.
    if (await shouldArchiveAddress(email)) {
      await archiveOrRetry(audienceId, email);
      return null;
    }
    // A permanent refusal is not tried again: the next night notes it.
    if (res.ok ? res.status === "archived" : res.permanent) await rememberRefused(audienceId, row.memberId, email);
    else if (!res.ok && current.status === null) await rememberUnanswered(audienceId, row.memberId, email);
    if (!res.ok) return res.permanent ? null : false;
    if (res.status !== "subscribed") return null;
    // Harbour put it there, so it is theirs at the next change.
    await rememberAdded(audienceId, row.memberId, email, current.status === null);
    return true;
  });
}

/** Put this note on the row's person, in place of any other the row has. One
 *  the office has deleted stays deleted. */
async function standingNote(row: FormerAddress, body: string): Promise<void> {
  if (row.noteId) {
    const [said] = await db.select({ body: memberNotes.body }).from(memberNotes).where(eq(memberNotes.id, row.noteId));
    if (!said || said.body === body) return;
    await dropNote(row.noteId);
  }
  await db.update(mailchimpFormerAddresses).set({ noteId: await addNote(row.memberId, body), firstFailedAt: null }).where(eq(mailchimpFormerAddresses.id, row.id));
}

/** Take the row's note away if it says this: it is no longer so. */
async function dropNoteSaying(row: FormerAddress, body: string): Promise<void> {
  if (!row.noteId) return;
  const [said] = await db.select({ body: memberNotes.body }).from(memberNotes).where(eq(memberNotes.id, row.noteId));
  if (said?.body !== body) return;
  await dropNote(row.noteId);
  await db.update(mailchimpFormerAddresses).set({ noteId: null }).where(eq(mailchimpFormerAddresses.id, row.id));
  row.noteId = null;
}

/** The former addresses to archive now. On the way it forgets those somebody
 *  else holds, and notes those it has no evidence for. */
async function formerAddressesDue(audienceId: string, memberId?: string, now: Date = new Date()): Promise<(FormerAddress & { move?: boolean })[]> {
  const rows = await db
    .select()
    .from(mailchimpFormerAddresses)
    // One already dealt with is looked at again while it has a note, which must
    // not outlive the address being theirs again.
    .where(and(or(sql`${mailchimpFormerAddresses.archivedFrom} is distinct from ${audienceId}`, isNotNull(mailchimpFormerAddresses.noteId)), memberId ? eq(mailchimpFormerAddresses.memberId, memberId) : undefined));
  const due: (FormerAddress & { move?: boolean })[] = [];
  for (const row of rows) {
    const own = eq(mailchimpFormerAddresses.id, row.id);
    const holders = await db
      .select({ id: members.id })
      .from(members)
      .where(and(isNull(members.deletedAt), sql`lower(trim(${members.email})) = ${row.email}`));
    // Their current address: the nightly rules for one apply.
    if (holders.some((h) => h.id === row.memberId)) {
      await dropNote(row.noteId);
      if (row.noteId) await db.update(mailchimpFormerAddresses).set({ noteId: null, firstFailedAt: null }).where(own);
      continue;
    }
    if (row.leftOffNoteId) {
      await dropNote(row.leftOffNoteId);
      await db.update(mailchimpFormerAddresses).set({ leftOffNoteId: null }).where(own);
    }
    if (holders.length) {
      await dropNote(row.noteId);
      await db.delete(mailchimpFormerAddresses).where(own);
      continue;
    }
    // A note that the address was left alone stands until it is off the list.
    if (row.noteId && !row.firstFailedAt) {
      const contact = await contactStatus(audienceId, row.email);
      if (contact.ok && contact.status !== "subscribed") {
        await dropNote(row.noteId);
        await db.update(mailchimpFormerAddresses).set({ archivedFrom: audienceId, noteId: null }).where(own);
        continue;
      }
    }
    if (row.archivedFrom === audienceId) continue;
    if (!row.theirs && !row.mayMove) {
      const contact = await contactStatus(audienceId, row.email);
      if (!contact.ok) continue;
      const noteId = contact.status === "subscribed" ? (row.noteId ?? (await addNote(row.memberId, leftAloneNote(row.email)))) : row.noteId;
      await db.update(mailchimpFormerAddresses).set({ archivedFrom: audienceId, noteId }).where(own);
      continue;
    }
    const [person] = await db.select({ email: members.email, saidNo: saidNoSql(), subscribed: newsletterSql(), proved: provedSql(row.memberId) }).from(members).where(eq(members.id, row.memberId));
    if (!person) continue;
    const neverAsked = !person.saidNo && !person.subscribed;
    // An answer since makes a left-alone note out of date.
    if (!neverAsked && row.noteId && !row.firstFailedAt) {
      await dropNote(row.noteId);
      await db.update(mailchimpFormerAddresses).set({ noteId: null }).where(own);
      row.noteId = null;
    }
    if (neverAsked) {
      const old = await contactStatus(audienceId, row.email);
      if (!old.ok) continue;
      // Nothing to move: dealt with, and no note of a failure outlives it.
      if (old.status !== "subscribed") {
        await dropNote(row.noteId);
        await db.update(mailchimpFormerAddresses).set({ archivedFrom: audienceId, noteId: null, firstFailedAt: null }).where(own);
        continue;
      }
      // The subscription follows them, once they have confirmed the new
      // address. A spam complaint from the former one is a no: only archived.
      if (!(await complainedOfSpam(row.email))) {
        if (!person.proved) {
          await standingNote(row, waitingNote(row.email));
          continue;
        }
        await dropNoteSaying(row, waitingNote(row.email));
        const email = normalEmail(person.email);
        const current = await contactStatus(audienceId, email);
        if (!current.ok) continue;
        if (current.status === "subscribed") await claimAdded(audienceId, row.memberId, email);
        else {
          if (await mayMoveTo(audienceId, row.memberId, email, current.status)) due.push({ ...row, move: true });
          else await standingNote(row, leftAloneNote(row.email));
          continue;
        }
      }
    } else if (!person.saidNo || person.subscribed) {
      const current = await contactStatus(audienceId, normalEmail(person.email));
      if (!current.ok) await failedToArchive(row, now);
      if (!current.ok || current.status !== "subscribed") continue;
    }
    due.push(row);
  }
  return due;
}

async function archiveFormer(audienceId: string, row: FormerAddress & { move?: boolean }, now: Date): Promise<boolean | null | { paused: string }> {
  if (row.move) {
    const moved = await moveSubscription(audienceId, row);
    // Nothing left to move is not a failure: the next night looks again.
    if (moved === null) return null;
    if (typeof moved === "object") return moved;
    if (!moved) {
      await failedToArchive(row, now);
      return false;
    }
  }
  const before = await contactStatus(audienceId, row.email);
  // Corrected back to, or taken by somebody else, since this run decided.
  if (await addressOnARecord(row.email)) return null;
  const res = await archiveMember(audienceId, row.email).catch(() => null);
  // "No such contact" means done only if the audience itself answers: a wrong
  // audience id says the same.
  if (res?.ok && (!res.missing || (await audienceStats(audienceId)).ok)) {
    await dropNote(row.noteId);
    // Corrected back to it later, it is Harbour's to put back.
    const archive = res.missing || (before.ok && before.status === "archived") ? {} : { harbourArchivedAt: new Date(), harbourArchivedSubscribed: before.ok && before.status === "subscribed" };
    await db.update(mailchimpFormerAddresses).set({ archivedFrom: audienceId, noteId: null, firstFailedAt: null, ...archive }).where(eq(mailchimpFormerAddresses.id, row.id));
    return true;
  }
  await failedToArchive(row, now);
  return false;
}

/** One person's former addresses, at their change. The nightly run takes
 *  everybody's, under its stop (`archiveRefusals`). Never throws. */
export async function archiveFormerAddresses(memberId: string): Promise<void> {
  try {
    const state = await ready();
    if (!state.ok || refusesLiveWrite(state.audienceId, undefined)) return;
    const now = new Date();
    for (const row of await formerAddressesDue(state.audienceId, memberId, now)) {
      // A move waits for the nightly run: it takes the addition lock.
      if (!row.move) await archiveFormer(state.audienceId, row, now);
    }
  } catch (e) {
    // The change is saved and the row is kept: the next night tries again.
    console.error("[mailchimp] could not archive former addresses", e);
  }
}

/** Whether erasing a person reaches Mailchimp (live extension, key, audience, and
 *  a write the audience rules allow). Unconfigured, as on dev, is quietly no. */
export async function mailchimpErasureApplies(): Promise<boolean> {
  const state = await ready();
  return state.ok && !refusesLiveWrite(state.audienceId, undefined);
}

/**
 * Permanently delete these addresses from the audience, for erasure. Returns
 * what is left to the office: `byHand`, theirs to delete, and `check`, which may
 * be somebody else's. Left are those Mailchimp refused, and all of
 * them where a contact may still exist but we may not or cannot reach it (the
 * add-on switched off after syncing, or the live audience off production).
 * A former address is deleted only with evidence it was theirs and while
 * Mailchimp still shows it archived: somebody may have joined with it again.
 * Of the others the audience holds, one is theirs to delete only with that
 * evidence and never archived here: once archived, whoever is on it now may not
 * be them.
 * No audience ever set means nothing was synced: nothing to do.
 * Never throws.
 */
export async function deleteFromMailchimpForErasure(emails: string[], former: FormerForErasure[] = []): Promise<{ byHand: string[]; check: string[] }> {
  const current = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const earlier = former.filter((f) => !current.has(f.email));
  const audienceId = (await extensionConfig(KEY)).audienceId;
  if (!audienceId) return { byHand: [], check: [] };
  const surelyTheirs = (f: FormerForErasure) => f.theirs && !f.archived;
  // An audience was set, so a contact may exist: a missing key is no reason to skip.
  if (!(await isMailchimpConfigured()) || !(await extensionLive(KEY)) || refusesLiveWrite(audienceId, undefined)) {
    return { byHand: [...current, ...earlier.filter(surelyTheirs).map((f) => f.email)], check: earlier.filter((f) => !surelyTheirs(f)).map((f) => f.email) };
  }
  const byHand: string[] = [];
  const check: string[] = [];
  const deletable = [...current];
  for (const former of earlier) {
    const { email, theirs } = former;
    const contact = await contactStatus(audienceId, email).catch(() => null);
    if (contact?.ok && contact.status === null) continue;
    if (theirs && contact?.ok && contact.status === "archived") deletable.push(email);
    else (surelyTheirs(former) ? byHand : check).push(email);
  }
  for (const email of deletable) {
    try {
      if (!(await deleteMemberPermanently(audienceId, email)).ok) byHand.push(email);
    } catch {
      byHand.push(email);
    }
  }
  return { byHand, check };
}

/** Sync one person immediately — for the moment their consent changes, so an
 *  opt-out reaches Mailchimp without waiting for the nightly run.
 *
 *  An archive takes no lock. Adding or updating a reachable person waits for the
 *  addition lock, which a nightly run holds throughout: a caller saving
 *  somebody's preferences passes `deferAdditions` to return without that wait.
 *  The write still happens afterwards, and rereads consent first. */
export async function syncMailchimpMember(memberId: string, opts: { confirmedLiveWrite?: boolean; deferAdditions?: boolean } = {}): Promise<void> {
  const state = await ready();
  if (!state.ok) return;
  // This fires from ordinary consent changes, so it's the path most likely to reach
  // Mailchimp without anyone deciding to — guard it too.
  if (refusesLiveWrite(state.audienceId, opts.confirmedLiveWrite)) return;
  try {
    const [m] = await db.select({ id: members.id, email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
    if (!m) return;
    const [reachable] = await audienceForMembers([m.id], true, "newsletter");
    if (!reachable) {
      // Somebody never asked is left as Mailchimp has them.
      if (await shouldArchiveAddress(normalEmail(m.email))) await archiveOrRetry(state.audienceId, m.email);
      await archiveFormerAddresses(m.id);
      return;
    }
    const add = async (): Promise<void> => {
      const warning = await withAdditionLock(async () => {
        const plan = await additionPlan(state.audienceId, [m]);
        const [current] = await audienceForMembers([m.id], true, "newsletter");
        if (!current || normalEmail(current.email) !== normalEmail(m.email)) return null;
        const member = { email: current.email, firstName: current.first, lastName: current.last };
        if (plan.leftOff.has(normalEmail(m.email))) {
          await noteLeftOff(state.audienceId, m.id, m.email);
          return null;
        }
        if (plan.leftUnsubscribed.has(normalEmail(m.email))) return plan.warning;
        if (!plan.warning && !plan.present?.has(normalEmail(m.email))) {
          // Queued first, so the recheck below survives a restart.
          await queueArchiveCheck(m.email);
          await addContact(state.audienceId, m.id, member);
          // Whatever the PUT reports: Mailchimp may have applied it.
          if (await shouldArchiveAddress(normalEmail(m.email))) await archiveOrRetry(state.audienceId, m.email);
        } else if (!plan.present || plan.present.has(normalEmail(m.email))) await updateContact(state.audienceId, m.id, member, Boolean(plan.present));
        return plan.warning;
      });
      if (warning) await reportAdditionPause(warning);
      // The current address may just have gone on the list, so an old one can go.
      await archiveFormerAddresses(m.id);
    };
    if (opts.deferAdditions) void add().catch(() => {});
    else await add();
  } catch {
    // Best-effort: a Mailchimp problem must never break the Harbour action that
    // triggered it (saving a profile, clicking unsubscribe).
  }
}

// ── Inbound: Mailchimp → Harbour ─────────────────────────────────────────────

export type MailchimpWebhookEvent = { type?: string; data?: { email?: string; reason?: string; new_email?: string; old_email?: string } };

/**
 * Apply one webhook from Mailchimp. This is the half that makes the integration
 * safe: an unsubscribe made INSIDE Mailchimp is written back to Harbour's own
 * consent record, so a person who opts out there is opted out everywhere. Without
 * it, the two systems drift and Harbour eventually mails someone who opted out.
 */
export async function applyMailchimpEvent(e: MailchimpWebhookEvent): Promise<{ applied: string }> {
  // `upemail` carries old_email/new_email and NO `email` field, so the address
  // guard has to look at all three or valid change-of-address events get dropped.
  const email = (e.data?.email || e.data?.old_email || "").trim().toLowerCase();
  if (!email) return { applied: "ignored:no-email" };

  switch (e.type) {
    case "unsubscribe": {
      // Scope it to the NEWSLETTER category, not the master switch. A Mailchimp
      // unsubscribe is a person leaving the newsletter the office sends from there;
      // it isn't a statement that they no longer want to hear about events or their
      // own membership, and flipping the master switch would throw away consent
      // they never withdrew.
      //
      // Revisit if the office ever sends announcements/events via Mailchimp too:
      // then a list-level unsubscribe WOULD mean more than newsletters.
      const [m] = await db.select({ id: members.id }).from(members).where(eq(members.email, email)).limit(1);
      if (!m) return { applied: "ignored:unknown-email" };
      const { optOutCategory } = await import("./email-prefs.js");
      await optOutCategory(m.id, "newsletter");
      return { applied: "unsubscribed-newsletter" };
    }
    case "cleaned": {
      // Mailchimp "cleaned" = hard bounce or repeated failure. Unlike an
      // unsubscribe this is NOT a consent choice, it's a fact about the address, so
      // it belongs in suppression (which blocks every category) rather than in
      // anyone's preferences.
      await db
        .insert(emailSuppressions)
        .values({ email, reason: "bounce", detail: `${MAILCHIMP_CLEANED}${e.data?.reason ? `: ${e.data.reason}` : ""}` })
        .onConflictDoNothing();
      return { applied: "suppressed" };
    }
    case "upemail": {
      // A member changed their address inside Mailchimp. Harbour does NOT follow it.
      //
      // Two reasons, and the second is the serious one:
      //
      //  1. Architecture. Mailchimp is a PROJECTION of Harbour (docs/extensions.md);
      //     letting the projection rewrite the source of truth inverts that, and on
      //     the one field where it matters most.
      //  2. Security. `members.email` IS the sign-in identity. This endpoint is
      //     authenticated by a secret in the URL — which lands in proxy access logs
      //     and sits in Mailchimp's stored webhook config — so anyone holding that
      //     URL could repoint a member's login at an address they control and then
      //     use "forgot password" to take the account. Following an email change is
      //     a small convenience; that is not a small risk.
      //
      // Instead: record it where staff work, so a human makes the change in Harbour
      // deliberately (and the next sync pushes it out correctly).
      const next = (e.data?.new_email ?? "").trim().toLowerCase();
      const prev = (e.data?.old_email ?? email).trim().toLowerCase();
      if (!next || !prev) return { applied: "ignored:no-new-email" };

      const [person] = await db.select({ id: members.id }).from(members).where(eq(members.email, prev)).limit(1);
      if (!person) return { applied: "ignored:unknown-email" };

      const clash = await db.select({ id: members.id }).from(members).where(eq(members.email, next)).limit(1);
      const note = clash.length
        ? `Mailchimp says this person changed their email to ${next} — but another Harbour record already uses that address. Needs a human: it may be a duplicate to merge.`
        : `Mailchimp says this person changed their email to ${next}. Harbour has NOT changed it: the email is their sign-in, so it's only ever changed here, by staff. Update it on this record if it's right — until then the next sync will push ${prev} back to Mailchimp, which may leave two contacts for them.`;

      // Once per pending change, not once per delivery — Mailchimp retries.
      const existing = await db
        .select({ id: memberNotes.id })
        .from(memberNotes)
        .where(and(eq(memberNotes.memberId, person.id), eq(memberNotes.body, note)))
        .limit(1);
      if (!existing.length) {
        await db.insert(memberNotes).values({ memberId: person.id, author: "Mailchimp", body: note });
      }
      return { applied: clash.length ? "flagged:email-already-in-use" : "flagged:email-change" };
    }
    default:
      // 'subscribe' deliberately does NOTHING: consent is granted in Harbour, and a
      // Mailchimp signup must not silently opt someone into our master switch.
      return { applied: `ignored:${e.type || "unknown"}` };
  }
}

// ── Campaign import: keeping the member timeline complete ────────────────────
// Campaigns are authored and sent entirely in Mailchimp, so Harbour never knows
// about one in advance — it DISCOVERS sent campaigns afterwards and writes a
// timeline row per recipient. Without this, a member's record silently omits
// everything the office sent from Mailchimp, and "what have we sent this person"
// stops being answerable in one place.

export type ImportResult = { campaigns: number; rows: number; skipped: boolean };

/**
 * The cut-over date, as an extension setting. Campaigns sent BEFORE this are
 * never imported: before cut-over Harbour was not the system of record, and a
 * back-filled timeline would look authoritative while covering only whatever
 * Mailchimp happened to retain.
 *
 * Returns null when unset or unparseable, which STOPS the import rather than
 * defaulting to "everything". A missing date is ambiguous, and the safe reading of
 * an ambiguous boundary is to import nothing: a skipped run is visible in the
 * admin and trivially fixed, whereas rows written across the boundary have to be
 * hunted down and deleted by hand.
 */
async function campaignCutover(): Promise<Date | null> {
  const raw = (await extensionConfig(KEY)).campaignsFrom?.trim();
  if (!raw) return null;
  // Strict YYYY-MM-DD only. A UK admin typing "01/09/2026" (1 September) would
  // otherwise parse as January 9th — moving the cut-over eight months earlier and
  // importing exactly the history the date exists to exclude. A wrong format is
  // treated as unset, which STOPS the import and says why, rather than guessing.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Pull recently-sent Mailchimp campaigns and log them against the members who
 * received them.
 *
 * Idempotent twice over: campaigns we've already imported are skipped, and the
 * per-member rows collide on a unique (member_id, external_ref) index, so even
 * overlapping runs can't double-log a send.
 */
export async function importMailchimpCampaigns(opts: { limit?: number } = {}): Promise<ImportResult> {
  const state = await ready();
  if (!state.ok) return { campaigns: 0, rows: 0, skipped: true };

  const cutover = await campaignCutover();
  if (!cutover) {
    await recordExtensionSync(KEY, {
      ok: false,
      error: "No cut-over date set (or not in YYYY-MM-DD form), so no campaigns were imported. Set 'Import campaigns from' in Settings → Add-ons → Mailchimp.",
    });
    return { campaigns: 0, rows: 0, skipped: true };
  }

  try {
    // Always list from CUT-OVER, not from the newest import: anchoring to the
    // newest import loses, for good, anything older-but-post-cutover that a
    // bounded run (--limit 10 of a newest-first list) left behind. The `seen`
    // check below makes re-listing idempotent, and post-cutover volume is small.
    const CAMPAIGN_LIST_CAP = 200;
    const list = await listSentCampaigns(cutover, opts.limit ?? CAMPAIGN_LIST_CAP);
    if (!list.ok) {
      await recordExtensionSync(KEY, { ok: false, error: `Couldn't list Mailchimp campaigns: ${list.detail ?? list.reason}` });
      return { campaigns: 0, rows: 0, skipped: false };
    }

    let campaigns = 0;
    let rows = 0;
    let recipientFailures = 0;
    // A full page means Mailchimp may be holding more than we asked for — say so
    // rather than silently importing a truncated set.
    const possiblyTruncated = list.campaigns.length >= (opts.limit ?? CAMPAIGN_LIST_CAP);
    const wanted = opts.limit != null ? list.campaigns.slice(0, opts.limit) : list.campaigns;
    for (const c of wanted) {
      // Re-check each campaign against cut-over rather than trusting the vendor's
      // date filter: `since_send_time` is Mailchimp's interpretation of a boundary,
      // and a campaign with no send time at all would otherwise slip through.
      if (!c.sentAt || new Date(c.sentAt) < cutover) continue;

      const [seen] = await db.select({ id: mailchimpCampaigns.id }).from(mailchimpCampaigns).where(eq(mailchimpCampaigns.id, c.id)).limit(1);
      if (seen) continue;

      const recipients = await campaignRecipients(c.id);
      // If the recipients call failed, do NOT record the campaign: a row with zero
      // recipients makes the `seen` check above skip it for ever. Left un-recorded,
      // the next run tries again.
      if (!recipients.ok) {
        recipientFailures += 1;
        continue;
      }
      const imported = await logCampaignToTimelines(c, recipients.emails);

      await db
        .insert(mailchimpCampaigns)
        .values({ id: c.id, recipientsImported: imported })
        .onConflictDoNothing();
      campaigns += 1;
      rows += imported;
    }

    const warnings: string[] = [];
    if (recipientFailures > 0) warnings.push(`${recipientFailures} campaign(s) couldn't fetch recipients and will be retried next run`);
    if (possiblyTruncated) warnings.push(`the campaign list hit its cap — run again (or raise the limit) to import the rest`);
    await recordExtensionSync(KEY, warnings.length ? { ok: false, error: `Imported ${campaigns} campaign(s); ${warnings.join("; ")}.` } : { ok: true });
    return { campaigns, rows, skipped: false };
  } catch (e) {
    const error = e instanceof Error ? e.message : "Mailchimp campaign import failed";
    await recordExtensionSync(KEY, { ok: false, error });
    return { campaigns: 0, rows: 0, skipped: false };
  }
}

/** Write one timeline row per recipient we can match to a person. Addresses we
 *  don't know (someone added directly in Mailchimp) are skipped rather than
 *  inventing a member record. */
async function logCampaignToTimelines(c: { id: string; title: string | null; subject: string | null; sentAt: string | null }, emails: string[]): Promise<number> {
  if (!emails.length) return 0;
  const known = await db
    .select({ id: members.id, email: members.email })
    .from(members)
    .where(inArray(members.email, emails.map((e) => e.toLowerCase())));
  if (!known.length) return 0;

  const sentAt = c.sentAt ? new Date(c.sentAt) : new Date();
  const subject = c.subject || c.title || "Mailchimp campaign";
  const inserted = await db
    .insert(memberCommunications)
    .values(
      known.map((m) => ({
        memberId: m.id,
        channel: "email",
        // Its own kind, so the timeline can label where it came from rather than
        // passing a Mailchimp send off as a Harbour one.
        kind: "mailchimp-campaign",
        subject,
        body: c.title && c.title !== subject ? `Mailchimp campaign: ${c.title}` : null,
        sentBy: "Mailchimp",
        externalRef: `mailchimp:${c.id}`,
        // 🛑 EXPLICITLY NULL, and it is one of only two places that says so.
        // `redirected_to` carries a column default that stamps whatever
        // EMAIL_REDIRECT_TO is set to, or the staff-only marker while
        // EMAIL_ONLY_TO=staff (src/db/schema/communications.ts), which
        // is right for every row Harbour's own send path writes and wrong here:
        // this send happened in Mailchimp, days or years ago, and reached the
        // member. Harbour's delivery mode had nothing to do with it.
        redirectedTo: null,
        sentAt,
      })),
    )
    // The unique (member_id, external_ref) index is the real guard; this just makes
    // a re-run quiet instead of an error.
    .onConflictDoNothing()
    .returning({ id: memberCommunications.id });
  return inserted.length;
}

// ── Dry run ──────────────────────────────────────────────────────────────────

export type SyncPreview = {
  audienceName: string;
  /** Contacts Mailchimp BILLS for = subscribed + unsubscribed. Cleaned contacts
   *  are held but not billed, which is why the raw member list overstates it. */
  audienceContacts: number;
  subscribed: number;
  unsubscribed: number;
  cleaned: number;
  /** ⚠️ Harbour-consenting people who are UNSUBSCRIBED or CLEANED in Mailchimp.
   *  Historical opt-outs Harbour never heard about — it would email these people.
   *  Needs a one-time reconciliation before go-live. */
  conflicting: number;
  conflictingSample: string[];
  /** People Harbour would sync: the newsletter audience. */
  consenting: number;
  /** Of those, how many Mailchimp already has — these cost nothing extra. */
  alreadyPresent: number;
  /** NEW contacts this sync would create. THIS is the number that costs money. */
  wouldAdd: number;
  /** People who have said no that we'd archive. Archived contacts don't count
   *  toward the plan limit, so this REDUCES the billable count. */
  wouldArchive: number;
  /** Projected billable contacts in this audience afterwards. */
  projectedContacts: number;
  /** Billable contacts across EVERY audience in the account (what Mailchimp bills). */
  accountContacts: number;
  accountAudiences: number;
  /** Account-wide billable contacts after this sync. */
  projectedAccountContacts: number;
  /** Account-wide billable contacts at the peak, before any archives. */
  peakAccountContacts: number;
  /** Plan limit minus peakAccountContacts; negative means additions are paused. */
  headroom: number;
};

/**
 * Measure a sync WITHOUT writing anything.
 *
 * Exists because the Society's Mailchimp plan is close to its contact ceiling and
 * overage is charged per 500 — so "how many contacts would this add?" is a real
 * money question that should be answered before the first sync, not discovered on
 * the next invoice.
 */
export async function previewMailchimpSync(audienceIdOverride?: string): Promise<{ ok: true; preview: SyncPreview } | { ok: false; error: string }> {
  if (!(await isMailchimpConfigured())) return { ok: false, error: "MAILCHIMP_API_KEY is not set." };
  const audienceId = audienceIdOverride || (await extensionConfig(KEY)).audienceId;
  if (!audienceId) return { ok: false, error: "No audience id — set one in Settings → Add-ons, or pass one." };

  const info = await verifyAudience(audienceId);
  if (!info.ok) return { ok: false, error: `Couldn't read that audience: ${info.detail ?? info.reason}` };

  const stats = await audienceStats(audienceId);
  if (!stats.ok) return { ok: false, error: `Couldn't read audience stats: ${stats.detail ?? stats.reason}` };

  // Mailchimp bills the whole account, so headroom needs every audience. Never guess.
  const account = await accountBillableContacts();
  if (!account.ok) return { ok: false, error: `Couldn't read the account-wide contact count (${account.detail ?? account.reason}), so headroom can't be worked out. Nothing was changed.` };

  const existing = await listAudienceEmails(audienceId);
  if (!existing.ok) return { ok: false, error: `Couldn't list the audience: ${existing.detail ?? existing.reason}` };
  const statusOf = new Map(existing.contacts.map((c) => [c.email, c.status]));
  const present = new Set(statusOf.keys());

  const people = await newsletterAudience();
  const reachable = new Set(people.map((p) => normalEmail(p.email)));
  let alreadyPresent = 0;
  // The compliance check: someone Harbour thinks consents, who has actually opted
  // out (or hard-bounced) inside Mailchimp. Harbour would email them.
  const conflicts: string[] = [];
  for (const p of people) {
    const e = p.email.toLowerCase();
    if (!present.has(e)) continue;
    alreadyPresent += 1;
    const st = statusOf.get(e);
    if (st === "unsubscribed" || st === "cleaned") conflicts.push(e);
  }

  // The real sync's rule, for those actually in the audience.
  const inAudience = unarchived(existing.contacts);
  const wouldArchive = (await addressesToArchive()).filter((email) => inAudience.has(email)).length;

  const leftOff = await staysArchived(audienceId, people, present);
  const wouldAdd = [...reachable].filter((email) => !present.has(email) && !leftOff.has(email)).length;
  return {
    ok: true,
    preview: {
      audienceName: stats.name || info.name,
      // Billable, NOT the raw member total — cleaned contacts are held free.
      audienceContacts: stats.billable,
      subscribed: stats.subscribed,
      unsubscribed: stats.unsubscribed,
      cleaned: stats.cleaned,
      conflicting: conflicts.length,
      conflictingSample: conflicts.slice(0, 5),
      consenting: people.length,
      alreadyPresent,
      wouldAdd,
      wouldArchive,
      projectedContacts: stats.billable + wouldAdd - wouldArchive,
      accountContacts: account.billable,
      accountAudiences: account.audiences,
      projectedAccountContacts: account.billable + wouldAdd - wouldArchive,
      peakAccountContacts: account.billable + wouldAdd,
      headroom: planHeadroom(account.billable, wouldAdd, 0),
    },
  };
}

// ── One-time reconciliation ──────────────────────────────────────────────────

export type ReconcileRow = { email: string; status: string; action: "opt-out-newsletter" | "suppress" };
export type ReconcileResult = { rows: ReconcileRow[]; applied: boolean };

/**
 * Import Mailchimp's HISTORICAL opt-outs into Harbour.
 *
 * The webhook only stops FUTURE drift; it can't fix what already diverged:
 * people Harbour holds as consenting who unsubscribed or hard-bounced in
 * Mailchimp, and whom Harbour would email once SES is live. That is a
 * compliance gap whether or not the integration is ever switched on.
 *
 * Same scoping as the webhook, for the same reasons:
 *   unsubscribed → opt out of the NEWSLETTER category (they left a newsletter, they
 *                  didn't withdraw all consent);
 *   cleaned      → suppression (undeliverable address, not a consent choice).
 *
 * Dry run by default: returns what it WOULD change and touches nothing.
 */
export async function reconcileMailchimpOptOuts(audienceId: string, opts: { commit?: boolean } = {}): Promise<{ ok: true; result: ReconcileResult } | { ok: false; error: string }> {
  if (!(await isMailchimpConfigured())) return { ok: false, error: "MAILCHIMP_API_KEY is not set." };
  const existing = await listAudienceEmails(audienceId);
  if (!existing.ok) return { ok: false, error: `Couldn't list the audience: ${existing.detail ?? existing.reason}` };

  // Only people Harbour currently believes it may email — those are the ones at
  // risk of being contacted against their wishes. An unsubscribe matters only
  // to somebody whose Newsletter is still on; a dead address to anybody.
  const byEmail = new Map((await consentingPeople()).map((p) => [p.email.toLowerCase(), p]));
  const onNewsletter = new Set((await newsletterAudience()).map((p) => p.email.toLowerCase()));

  // A yes of their own, given after the unsubscribe, stands.
  const saidYesSince = await yesAfterUnsubscribe(existing.contacts, [...byEmail.values()]);

  const rows: ReconcileRow[] = [];
  for (const c of existing.contacts) {
    if (c.status !== "unsubscribed" && c.status !== "cleaned") continue;
    const person = byEmail.get(c.email);
    if (!person || (c.status === "unsubscribed" && (!onNewsletter.has(c.email) || saidYesSince.has(c.email)))) continue; // already off in Harbour, unknown to us, or said yes since
    rows.push({ email: c.email, status: c.status, action: c.status === "cleaned" ? "suppress" : "opt-out-newsletter" });
  }

  if (opts.commit) {
    const { optOutCategory } = await import("./email-prefs.js");
    for (const r of rows) {
      const person = byEmail.get(r.email)!;
      if (r.action === "suppress") {
        await db
          .insert(emailSuppressions)
          .values({ email: r.email, reason: "bounce", detail: `${MAILCHIMP_CLEANED} (historical, imported at reconciliation)` })
          .onConflictDoNothing();
      } else {
        // Not archived here: the sync's sweep does that, under its limit.
        await optOutCategory(person.id, "newsletter", { mirror: false });
      }
    }
  }
  return { ok: true, result: { rows, applied: Boolean(opts.commit) } };
}

/**
 * The nightly inbound half: a lost unsubscribe webhook must not mean Harbour
 * retains consent someone withdrew, so the 04:00 job pulls opt-outs back from
 * Mailchimp instead of relying on webhooks alone.
 *
 * Consent truth only flows back from the LIVE audience. The demo/test audience
 * contains throwaway state (including a deliberately-unsubscribed test contact for
 * a real person), so reconciling from it would write fiction into real consent
 * records. This is the mirror of `refusesLiveWrite`: writes TO Mailchimp are gated
 * on the live audience being confirmed; consent reads FROM Mailchimp are gated on
 * the audience being the live one at all.
 */
export async function nightlyReconcileOptOuts(): Promise<{ applied: number; skipped: boolean }> {
  const state = await ready();
  if (!state.ok) return { applied: 0, skipped: true };
  if (state.audienceId !== LIVE_AUDIENCE_ID) return { applied: 0, skipped: true };

  const res = await reconcileMailchimpOptOuts(state.audienceId, { commit: true });
  if (!res.ok) {
    await recordExtensionSync(KEY, { ok: false, error: `Opt-out reconciliation failed: ${res.error}` });
    return { applied: 0, skipped: false };
  }
  return { applied: res.result.rows.length, skipped: false };
}
