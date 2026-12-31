import { eq, sql, isNull, isNotNull, and, inArray, ne, not } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { EMPTY_PEOPLE_FILTERS, filterIsHandled, matchesPeopleFilter, normaliseStoredFilter } from "../lib/people-filter.js";
import { filterReadableBy, listFieldVisible } from "../lib/people-list.js";
import { contributions, erasureRequests, events, eventTickets, members, memberships, membershipTiers } from "../db/schema/index.js";
import { savedViews, type SavedViewFilter } from "../db/schema/saved-views.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { assertEventsReach } from "./event-access.js";
import { queryPeople, type MemberRecord } from "./members.js";
import { listSavedViews } from "./saved-views.js";
import { subscribedToCategory } from "./email-prefs.js";
import { marketingOnSql } from "./people-facets.js";
import type { EmailCategory } from "../lib/email-prefs.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";

// Campaign audiences: who a send may reach. Consent, suppression and open
// erasures, saved views and event bookers, the audience lists and reach counts.

// Audiences ARE the People saved views (system + shared + personal). A campaign
// targets a saved view; its filter is resolved to consenting PEOPLE here — not
// only members (docs/people-model.md): a subscriber, a speaker or an event
// attendee who has opted in is targetable, one who hasn't is not. Consent does
// all the gating; the audience shape does none.

// Not consent-opted-out AND not on the deliverability suppression list (bounces/
// complaints). Both are excluded from every send and from the audience counts.
const notSuppressed = sql`not exists (select 1 from email_suppressions s where s.email = ${members.email})`;

// ── Saved-view audiences ──────────────────────────────────────────────────────
//
// A saved view is a People-list filter, and its audience is resolved by running
// THE SAME predicate the People list runs (lib/people-filter.ts) over THE SAME
// payload (queryPeople), then applying the consent gate in SQL on the matched
// ids. So the picker count, the People list and the send set agree by
// construction.
//
// 🛑 A filter carrying a key the predicate doesn't know is REFUSED
// (filterIsHandled), never resolved minus the unknown dimension: an ignored key
// silently WIDENS the audience, and "Active members" mails lapsed members too.
//
// Two consequences:
//  · You cannot mail a list you cannot see. The People list shows every
//    non-deleted person, so an audience reaches a consenting non-member the
//    same way it reaches a consenting member. That is why a guest article
//    buyer, like a guest who books an event, starts NOT consenting
//    (services/members.ts, `findOrCreateMemberByEmail`), although
//    `marketing_opt_in` defaults to true. Archived people are out by the §29
//    hidden-by-default rule before consent is consulted (archiving also
//    revokes consent).
//  · A person with several membership rows matches if ANY row's derivation
//    matches, exactly what the People list shows (per-row, not best-row).
//    Change both sides together or neither.

/** Member ids of open (undischarged) erasure requests — the matcher keeps those
 *  records visible despite the §29 archived-hidden default, same as the People
 *  list. Direct query rather than the actor-gated service: audience resolution
 *  also runs with no actor at all (system sends / event reminders). */
async function openErasureMemberIds(): Promise<Set<string>> {
  const rows = await db.select({ memberId: erasureRequests.memberId }).from(erasureRequests).where(isNull(erasureRequests.dischargedAt));
  return new Set(rows.map((r) => r.memberId).filter((x): x is string => x != null));
}

/** People + open-erasure flags, fetched once and reused across per-view loops
 *  (the picker counts every offerable view in one request). */
type AudienceContext = { people: MemberRecord[]; openErasure: Set<string> };
async function audienceContext(): Promise<AudienceContext> {
  const [people, openErasure] = await Promise.all([queryPeople(), openErasureMemberIds()]);
  return { people, openErasure };
}

/** The member ids a saved-view filter selects — BEFORE consent. Fails closed on
 *  a filter with a key the shared predicate doesn't understand. */
export async function filterMemberIds(filter: SavedViewFilter, ctx?: AudienceContext, searchReadsPlace = false): Promise<string[]> {
  if (!filterIsHandled(filter)) throw new ServiceError("invalid", "This saved view filters by a dimension the audience builder doesn't know, so it can't be mailed — see lib/people-filter.ts.");
  const f = { ...EMPTY_PEOPLE_FILTERS, ...normaliseStoredFilter(filter) };
  const { people, openErasure } = ctx ?? (await audienceContext());
  const ids = new Set<string>();
  // 🛑 THE SEARCH READS WHAT THE SAVER'S LIST READ. Place text (town,
  // postcode, practice) only when their role reads it (`searchReadsPlace`,
  // stored with the view); otherwise name and email, as their list matched.
  for (const p of people) if (matchesPeopleFilter(p, f, openErasure.has(p.id), undefined, searchReadsPlace)) ids.add(p.id);
  return [...ids];
}

// filterMemberIds above is the only implementation of the People filter;
// never add a second one in SQL here.

const audienceBase = () =>
  db
    .select({ id: members.id, email: members.email, first: members.firstName, last: members.lastName })
    .from(members)
    .leftJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId));

/**
 * Every person Harbour considers reachable for marketing: opted in, not suppressed,
 * not deleted. THE canonical audience rule.
 *
 * Exported so the Mailchimp extension syncs exactly the people the Harbour composer
 * would send to. If these two ever diverged, one sender would mail someone the other
 * considers opted out — the precise failure the integration exists to prevent
 * (docs/extensions.md).
 */
export async function consentingPeople(category?: EmailCategory): Promise<{ id: string; email: string; first: string; last: string }[]> {
  return audienceForFilter({}, category);
}

/** Consenting people matching a saved-view filter: the shared-predicate id set,
 *  then the SAME consent gate as a hand-picked audience (membersSendWhere). */
export async function audienceForFilter(filter: SavedViewFilter, category?: EmailCategory, searchReadsPlace = false): Promise<{ id: string; email: string; first: string; last: string }[]> {
  const ids = await filterMemberIds(filter, undefined, searchReadsPlace);
  if (!ids.length) return [];
  const rows = await audienceBase().where(membersSendWhere(ids, true, category));
  const seen = new Map<string, { id: string; email: string; first: string; last: string }>();
  for (const r of rows) if (!seen.has(r.id)) seen.set(r.id, r);
  return [...seen.values()];
}

/** The WHERE for an ad-hoc set of hand-picked member ids. `respectOptOut` (the
 *  norm) applies the SAME consent gate as a saved view — marketing master opt-in
 *  + the per-category subscription — so picking people can't bypass an
 *  unsubscribe. With `respectOptOut: false` (essential/transactional notices,
 *  e.g. a renewal reminder to three named people) the consent gate is dropped,
 *  BUT deliverability suppression (hard bounces / complaints) is ALWAYS applied —
 *  we must never send to a bounced or complained address. Deleted people are
 *  always excluded. */
function membersSendWhere(ids: string[], respectOptOut: boolean, category?: EmailCategory, listed = false) {
  const conds = [isNull(members.deletedAt), inArray(members.id, ids), listed ? not(notSuppressed) : notSuppressed];
  if (respectOptOut) {
    conds.push(marketingOnSql());
    if (category) conds.push(subscribedToCategory(category));
  }
  return and(...conds);
}

/** People an ad-hoc campaign would actually reach (deduped) — see membersSendWhere. */
export async function audienceForMembers(ids: string[], respectOptOut: boolean, category?: EmailCategory): Promise<{ id: string; email: string; first: string; last: string }[]> {
  if (!ids.length) return [];
  const rows = await audienceBase().where(membersSendWhere(ids, respectOptOut, category));
  const seen = new Map<string, { id: string; email: string; first: string; last: string }>();
  for (const r of rows) if (!seen.has(r.id)) seen.set(r.id, r);
  return [...seen.values()];
}

/** Whether `consentingPerson` leaves this person out ONLY because their address
 *  is on the do-not-email list, for the office's notice. */
export async function consentingButListed(memberId: string, category: EmailCategory): Promise<boolean> {
  return (await audienceBase().where(membersSendWhere([memberId], true, category, true))).length > 0;
}

/**
 * ONE person, if they may be sent marketing under `category` today; else null.
 *
 * The same gate as every campaign and the reminder to book, because it IS
 * `membersSendWhere`: marketing consent on, the category not turned off, the
 * address not suppressed, the record not archived. For a one-off email to one
 * person that nobody asked for ("still want to come?" after an unpaid hold,
 * services/event-seat-hold.ts), which must not have a consent rule of its own.
 */
export async function consentingPerson(memberId: string, category: EmailCategory): Promise<{ id: string; email: string; first: string } | null> {
  const [p] = await audienceForMembers([memberId], true, category);
  return p ? { id: p.id, email: p.email, first: p.first } : null;
}

/** Size of an ad-hoc audience. `sendable` = who would actually be emailed (honours
 *  respectOptOut + suppression); `!sendable` = the raw denominator (every picked,
 *  non-deleted person) used to derive the suppressed/skipped count. */
export async function audienceCountForMembers(ids: string[], sendable: boolean, respectOptOut: boolean, category?: EmailCategory): Promise<number> {
  if (!ids.length) return 0;
  const where = sendable ? membersSendWhere(ids, respectOptOut, category) : and(isNull(members.deletedAt), inArray(members.id, ids));
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${members.id})::int` })
    .from(members)
    .leftJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(where);
  return row?.n ?? 0;
}

export async function audienceCount(filter: SavedViewFilter, consent: boolean, category?: EmailCategory, ctx?: AudienceContext, searchReadsPlace = false): Promise<number> {
  const ids = await filterMemberIds(filter, ctx, searchReadsPlace);
  return audienceCountForMembers(ids, consent, true, category);
}

/**
 * How many people the People list shows under `filter` (or a saved view's), as
 * its count reads: a number only, never who. Asked as the list is, so a filter
 * on something the reader's own list can't show is refused, as saving it as a
 * view is (`filterReadableBy`). A saved `view` is counted as the list counts
 * it (`listSavedViewsForPeople`): its search read as its saver's was, and
 * answered by the server when this reader's rows can't (`searchIds`), so only
 * its other keys need be readable.
 */
export async function countPeopleByFilter(
  actor: Actor,
  filter: SavedViewFilter,
  view?: { searchReadsPlace: boolean; searchIds?: string[] },
): Promise<number> {
  assertCan(actor, "people.list", "read");
  if (!filterIsHandled(filter)) throw new ServiceError("invalid", "This filter names something the People list doesn't filter by.");
  const asked = view?.searchIds ? { ...filter, q: "", place: null } : filter;
  if (!filterReadableBy(actor, asked)) throw new ServiceError("forbidden", "This filter asks about something you don't have access to.");
  return audienceCount(filter, false, undefined, undefined, view ? view.searchReadsPlace : listFieldVisible(actor, "searchText"));
}

// ── Event audiences: "Booked <event>" ──────────────────────────────────────
//
// The next conference and its early rate go first to the people who came to
// the last one, so the composer offers every PAST event as an audience of its
// own, beside the saved views, and a draft keeps the event
// (`email_campaigns.audience_event_id`).
//
// WHO:
//  · a place that is not cancelled, on an event that was not called off, whose
//    contribution was not refunded in full;
//  · linked to a PERSON. A booking without an account find-or-creates one
//    (docs/people-model.md) with marketing consent OFF, because booking is not
//    consent; so a guest is reached exactly when they have opted in since,
//    which is the rule every campaign applies. A place with no person at all
//    (before migration 0093, or after an erasure hard-deleted the record) has
//    no consent to consult and is never reached;
//  · then the SAME consent gate as every other audience (`membersSendWhere`:
//    not deleted, opted in, subscribed to the campaign's category, not
//    suppressed), and archived people out, as the saved views leave them out
//    (§29: archiving takes somebody out of every mailing).
//
// Past only: `coalesce(ends_at, starts_at) < now()`, the rule `eventHasPassed`
// uses (lib/event-attendance.ts). An upcoming event's bookers are the event's
// own business, reached from its record ("Send a quick note to all
// attendees…"), not a marketing audience.

type EventBookers = { id: string; title: string; startsAt: Date; category: string | null; memberIds: string[] };

/** Past events with at least one person holding a live place, newest first,
 *  each with those people's ids (BEFORE consent). `eventId` narrows to one. */
async function pastEventBookers(eventId?: string): Promise<EventBookers[]> {
  if (eventId !== undefined && !UUID_RE.test(eventId)) return [];
  const rows = await db
    .select({ id: events.id, title: events.title, startsAt: events.startsAt, category: events.category, memberId: eventTickets.memberId })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(
      and(
        isNotNull(eventTickets.memberId),
        isNull(eventTickets.cancelledAt),
        isNull(events.cancelledAt),
        sql`coalesce(${events.endsAt}, ${events.startsAt}) < now()`,
        sql`${contributions.status} is distinct from 'refunded'`,
        ...(eventId ? [eq(events.id, eventId)] : []),
      ),
    );
  const byEvent = new Map<string, { id: string; title: string; startsAt: Date; category: string | null; memberIds: Set<string> }>();
  for (const r of rows) {
    if (!r.memberId) continue;
    const e = byEvent.get(r.id) ?? { id: r.id, title: r.title, startsAt: r.startsAt, category: r.category, memberIds: new Set<string>() };
    e.memberIds.add(r.memberId);
    byEvent.set(r.id, e);
  }
  return [...byEvent.values()].map((e) => ({ ...e, memberIds: [...e.memberIds] })).sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime());
}

/** The consent gate for an event audience: `membersSendWhere`'s, plus archived
 *  people out (see the note above `pastEventBookers`). */
const eventSendWhere = (ids: string[], category: EmailCategory) => and(membersSendWhere(ids, true, category), ne(members.filingState, "archived"));

/** The name an event audience goes by, in the picker, on the draft and in the
 *  Emails list. */
const bookedName = (title: string) => `Booked ${title}`;

/** Every past event as a pickable audience, sized for `category`. One query for
 *  the bookers and one for which of them may be mailed, however many events. */
async function eventAudiences(category: EmailCategory): Promise<AudienceSummary[]> {
  const evs = await pastEventBookers();
  if (!evs.length) return [];
  const all = [...new Set(evs.flatMap((e) => e.memberIds))];
  const sendable = new Set((await db.selectDistinct({ id: members.id }).from(members).where(eventSendWhere(all, category))).map((r) => r.id));
  return evs.map((e): AudienceSummary => ({
    key: `event:${e.id}`,
    kind: "event",
    name: bookedName(e.title),
    scope: "event",
    count: e.memberIds.filter((id) => sendable.has(id)).length,
    event: { title: e.title, startsAt: e.startsAt.toISOString(), conference: e.category === CONFERENCE_CATEGORY },
  }));
}

/** The people a campaign to "Booked <event>" reaches (deduped), and the raw
 *  denominator the suppressed count is derived from. Refuses an event that is
 *  not a past one with bookers, rather than resolving it to nobody in silence. */
export async function audienceForEvent(eventId: string, category: EmailCategory): Promise<{ recips: { id: string; email: string; first: string; last: string }[]; total: number; name: string }> {
  const [ev] = await pastEventBookers(eventId);
  if (!ev) throw new ServiceError("invalid", "That event has no bookings to send to. Choose another audience.");
  const rows = await audienceBase().where(eventSendWhere(ev.memberIds, category));
  const seen = new Map<string, { id: string; email: string; first: string; last: string }>();
  for (const r of rows) if (!seen.has(r.id)) seen.set(r.id, r);
  return { recips: [...seen.values()], total: await audienceCountForMembers(ev.memberIds, false, true), name: bookedName(ev.title) };
}

// An audience the composer can pick: a saved view or a past event's bookers,
// keyed so the draft stores which. `key` = "view:<id>" | "event:<id>". `event`
// is set on an event audience only, for the picker to group and date it.
export type AudienceSummary = {
  key: string;
  kind: "view" | "event";
  name: string;
  scope: string;
  count: number;
  event?: { title: string; startsAt: string; conference: boolean };
};

/**
 * Saved views that must NEVER be offered as an email audience.
 *
 * A saved view is a People-LIST filter; being offerable as a mailing list is a
 * different question:
 *
 *  · **Archived**: §29 takes somebody out of every mailing when they are
 *    archived. Consent already blocks the send, so the menu item could only
 *    mislead.
 *  · **Everyone**: sweeps in lapsed members and non-member contacts, and no
 *    message is genuinely for all of them. `listReminderAudiences` below
 *    refuses a blanket "All members" for the same reason.
 *
 * "Former members" STAYS: chasing renewals is the whole point of that cohort,
 * and it is the most routine bulk mail the office sends.
 *
 * Scoped to the shipped system views (migrations 0043, 0049, 0119). A view
 * somebody creates themselves is their own business.
 *
 * 🛑 Matched by WHAT THE FILTER SELECTS, with the names as a second key. The
 * system views have no stable id or slug, so a name-only test turns a renamed
 * "Archived" row back into a mailing audience.
 */
const NOT_EMAILABLE = new Set(["Everyone", "Archived"]);

export function notEmailableView(v: { scope: string; name: string; filter: SavedViewFilter }): boolean {
  if (v.scope !== "system") return false;
  if (NOT_EMAILABLE.has(v.name)) return true;
  const f = normaliseStoredFilter(v.filter);
  // Explicitly selects archived people.
  if (f.filing?.includes("Archived")) return true;
  // Narrows nothing, so it means "everyone" whatever it is called. A view that
  // sets only `categories` counts as narrowing (`viewNarrowsNothing`).
  return viewNarrowsNothing(v.filter);
}

/** Whether a saved view's filter narrows nothing: "Everyone" by another name.
 *  A key may not send to one, shared or system (services/agent-wide-changes.ts
 *  `assertCampaignSend`). */
export function viewNarrowsNothing(filter: SavedViewFilter): boolean {
  const f = normaliseStoredFilter(filter);
  const narrows =
    [f.statuses, f.tiers, f.renewal, f.directory, f.countries, f.nations, f.filing, f.approval, f.spokeAt, f.donated, f.committee, f.newsletter, f.attended, f.ukcp, f.welcome].some((xs) => (xs?.length ?? 0) > 0) ||
    Boolean(f.q?.trim()) ||
    (f.categories?.length ?? 0) > 0;
  return !narrows;
}

/** The system and shared saved views a campaign may go to, each with the ids
 *  it selects BEFORE consent: one Mailchimp tag per view
 *  (services/mailchimp-sync.ts). Personal views stay one person's own. */
export async function mailableSharedViews(): Promise<{ name: string; memberIds: string[] }[]> {
  const rows = await db.select({ name: savedViews.name, scope: savedViews.scope, filter: savedViews.filter, searchReadsPlace: savedViews.searchReadsPlace }).from(savedViews).where(ne(savedViews.scope, "personal"));
  const views = rows.filter((v) => !notEmailableView(v) && filterIsHandled(v.filter));
  if (!views.length) return [];
  const ctx = await audienceContext();
  return Promise.all(views.map(async (v) => ({ name: v.name, memberIds: await filterMemberIds(v.filter, ctx, v.searchReadsPlace) })));
}

/**
 * The offered size of each audience, FOR A GIVEN CATEGORY.
 *
 * 🛑 The category is not optional. Without it the dropdown and the "Send live
 * email to N people" button read high by the people who unsubscribed from that
 * category, while `saveDraft` and `sendCampaign` use the real, smaller number:
 * one figure defined twice (docs/reports.md). The send button's figure moving
 * with the category is the explanation, so there is no note under the picker.
 */
async function audiencesFor(actor: Actor, category: EmailCategory, opts: { includeEvents?: boolean } = {}): Promise<AudienceSummary[]> {
  const [allViews, ctx] = await Promise.all([listSavedViews(actor), audienceContext()]);
  // Offer only views the shared predicate can honour in full — a view carrying
  // a key it doesn't know is withheld (fail closed), not resolved more widely.
  const views = allViews.filter((v) => !notEmailableView(v) && filterIsHandled(v.filter));
  const viewAuds = await Promise.all(
    views.map(async (v): Promise<AudienceSummary> => ({ key: `view:${v.id}`, kind: "view", name: v.name, scope: v.scope, count: await audienceCount(v.filter, true, category, ctx, v.searchReadsPlace) })),
  );
  // Only where the caller asks: the composer. An event reminder is ABOUT one
  // event and a journal call is about an issue; neither picker offers another
  // event's bookers (see `listAudiences`).
  const eventAuds = opts.includeEvents ? await eventAudiences(category) : [];
  return [...viewAuds, ...eventAuds];
}

/** The audiences the campaign composer offers, sized for the category it is
 *  currently composing under. Emails section. */
export async function listAudiences(actor: Actor, category: EmailCategory): Promise<AudienceSummary[]> {
  assertSection(actor, "emails", "read");
  // 🛑 PAST EVENTS HERE ONLY, NOT IN THE EVENT-REMINDER PICKER. A reminder goes
  // at most four weeks before its event (lib/event-reminders.ts), so it cannot
  // carry an early announcement. And older releases' `audienceRecipientsFor`
  // read a reminder row with no view and no segment as "every consenting
  // person", so a reminder row carrying only an event would mail everybody
  // after a rollback. The campaign's own fallback is the opposite ("Choose an
  // audience before sending").
  return audiencesFor(actor, category, { includeEvents: true });
}

/** The audiences the event-reminder editor offers (pick only — no creating new).
 *  Deliberately NO blanket "All members" option: emailing every former member /
 *  non-contact is a footgun, and "members" mustn't label ex-members — staff pick a
 *  named saved view ("Active members", …). Events-write AND Emails-write. */
export async function listReminderAudiences(actor: Actor): Promise<AudienceSummary[]> {
  // Somebody who writes to events: the list is the same for every event, and
  // adding a reminder asks about the event itself.
  assertEventsReach(actor);
  // 🛑 AND THE EMAILS SECTION. Every audience here is a saved view: people the
  // event has never met, which is the Emails admin's work. The Events admin and
  // the Conference organiser email their event's own people and send the call
  // for proposals to its fixed audience (services/conference-calls.ts), and
  // nothing wider (#741). `addEventReminder` asks the same.
  assertCan(actor, "emails", "edit");
  // Reminders always send under this category (event-reminders.ts
  // REMINDER_CATEGORY), so the offered count is sized for it.
  return audiencesFor(actor, "event-reminders");
}

/** The audiences an issue's call for contributions may go to (pick only — no
 *  creating new), sized for the category the calls send under. Journal-write,
 *  because the editor choosing this is the one setting the issue's deadline.
 *  Same refusals as everywhere else: "Everyone" and "Archived" are not offered. */
export async function listJournalCallAudiences(actor: Actor, category: EmailCategory): Promise<AudienceSummary[]> {
  assertSection(actor, "journal", "write");
  return audiencesFor(actor, category);
}

/** Resolve a STORED saved-view audience to its opted-in, category-subscribed
 *  recipients — for system sends with no actor (event reminders, journal
 *  calls). The view filter is read straight from the row (it was chosen by an
 *  authorised actor at configure time).
 *
 *  🛑 NO VIEW IS A REFUSAL, NOT "EVERYONE": nobody chose to mail every
 *  consenting person, so nothing goes, loudly. */
export async function audienceRecipientsFor(
  audience: { viewId: string | null },
  category: EmailCategory,
): Promise<{ id: string; email: string; first: string; last: string }[]> {
  if (!audience.viewId) throw new ServiceError("invalid", "This send has no saved view as its audience. Choose one.");
  const [v] = await db.select({ filter: savedViews.filter, name: savedViews.name, scope: savedViews.scope, searchReadsPlace: savedViews.searchReadsPlace }).from(savedViews).where(eq(savedViews.id, audience.viewId)).limit(1);
  // 🛑 A DELETED VIEW IS A REFUSAL TOO, not "nobody": a reminder that quietly
  // sends to no one looks sent. `audience_view_id` has no foreign key, and
  // deleting a view a scheduled send uses is refused (`deleteSavedView`), so
  // this is the older row or the race.
  if (!v) throw new ServiceError("invalid", "The saved view this email goes to has been deleted. Choose another audience.");
  // Same refusal as sendCampaign: a stored reminder can outlive the decision
  // that a view is not mailable. Fail loudly — a reminder silently mailing
  // "Everyone" is the exact outcome NOT_EMAILABLE exists to prevent.
  if (notEmailableView(v)) throw new ServiceError("invalid", `"${v.name}" is not a mailable audience.`);
  return audienceForFilter(v.filter, category, v.searchReadsPlace);
}

/**
 * How many a send to a saved view would reach if it went now: the number of
 * people the send itself resolves (`audienceRecipientsFor`). A scheduled
 * email's stored count dates from when it was scheduled, and the audience
 * moves under it as people join, lapse and unsubscribe, so every screen that
 * shows an UNSENT scheduled email asks this instead.
 *
 * Null when the view can no longer be sent to (deleted, or not mailable),
 * which the send refuses as well; the caller keeps its stored figure. `cache`
 * lets one screen ask for many rows on a few views without resolving a view
 * twice.
 */
export function liveViewReach(viewId: string, category: EmailCategory, cache?: Map<string, Promise<number | null>>): Promise<number | null> {
  const key = `${viewId}|${category}`;
  const known = cache?.get(key);
  if (known) return known;
  const reach = audienceRecipientsFor({ viewId }, category).then(
    (people) => people.length,
    (err: unknown) => {
      if (err instanceof ServiceError) return null;
      throw err;
    },
  );
  cache?.set(key, reach);
  return reach;
}

/** Parse a composite audience key into (kind, id), or null. */
export function parseAudienceKey(key: string | null | undefined): { kind: "view" | "event"; id: string } | null {
  if (!key) return null;
  const [kind, id] = key.split(":");
  if ((kind === "view" || kind === "event") && id) return { kind, id };
  return null;
}

/** The resolved audience of a campaign — a saved view, a past event's bookers,
 *  or an ad-hoc member list. */
export type ResolvedAudience =
  | { kind: "view"; id: string }
  | { kind: "event"; id: string }
  | { kind: "members"; memberIds: string[]; respectOptOut: boolean };
type StoredAudience = { audienceViewId: string | null; audienceMemberIds: string[] | null; audienceEventId: string | null };
// The event is read LAST. `saveDraft` writes one source and nulls the others,
// but a release without `audience_event_id` can re-target a draft and leave
// an old event beside the view it chose; the view must win.
export function audienceOf(c: StoredAudience & { respectOptOut: boolean }): ResolvedAudience | null {
  if (c.audienceMemberIds && c.audienceMemberIds.length) return { kind: "members", memberIds: c.audienceMemberIds, respectOptOut: c.respectOptOut };
  if (c.audienceViewId) return { kind: "view", id: c.audienceViewId };
  if (c.audienceEventId) return { kind: "event", id: c.audienceEventId };
  return null;
}

/** A campaign's stored audience → the composite key the composer uses
 *  ("view:<id>" | "event:<id>" | "members"). */
export function audienceKeyOf(c: StoredAudience): string | null {
  if (c.audienceMemberIds && c.audienceMemberIds.length) return "members";
  if (c.audienceViewId) return `view:${c.audienceViewId}`;
  if (c.audienceEventId) return `event:${c.audienceEventId}`;
  return null;
}
