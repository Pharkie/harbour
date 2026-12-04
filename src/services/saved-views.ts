import { and, asc, count, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { auditLog, emailCampaigns, eventReminders, members, savedViews, type SavedViewFilter } from "../db/schema/index.js";
import { assertStaff, ServiceError, type Actor } from "./authz.js";
import { holdsRole } from "../lib/capabilities.js";
import { nameOf } from "../lib/member-name.js";
import { filterReadableBy, listFieldVisible } from "../lib/people-list.js";
import { EMPTY_PEOPLE_FILTERS, matchesSearch, normaliseStoredFilter } from "../lib/people-filter.js";
import { reaches } from "../lib/capabilities.js";
import { queryPeople } from "./members-list.js";
import { recordAudit } from "./audit.js";

// Persisted saved views (People list + email audiences). Three scopes: system
// (built-in, read-only), shared (every staff member sees it; a superadmin
// deletes it), personal (one staff member).

export type ViewScope = "system" | "shared" | "personal";
export type SavedViewRecord = {
  id: string;
  name: string;
  scope: ViewScope;
  ownerId: string | null;
  filter: SavedViewFilter;
  /** Its search reads place text, as the saver's list did. */
  searchReadsPlace: boolean;
  /** True when the acting user owns this personal view (so the UI offers delete). */
  mine: boolean;
};

const scopeRank = sql`case ${savedViews.scope} when 'system' then 0 when 'shared' then 1 else 2 end`;

const toRecord = (r: typeof savedViews.$inferSelect, actorId: string | null): SavedViewRecord => ({
  id: r.id,
  name: r.name,
  scope: r.scope as ViewScope,
  ownerId: r.ownerId,
  filter: r.filter,
  searchReadsPlace: r.searchReadsPlace,
  mine: r.scope === "personal" && r.ownerId === actorId,
});

/**
 * Saved views belong to People: the People list's own views and the audiences
 * built from them. A role that reaches no part of the People list (the Circular
 * editor, the Website editor) is refused as every People route refuses it; the
 * Emails admin reaches the audience's part of it, so it keeps its views.
 * Internal callers that resolve a send's audience (`listSavedViews`) are not
 * gated here: the send's own section gate decides.
 */
export function assertSavedViewsAccess(actor: Actor): void {
  assertStaff(actor);
  if (!reaches(actor, "people.list")) throw new ServiceError("forbidden", "You don't have access to this area");
}

/** System + shared views, plus the acting user's own personal views. Admin only. */
export async function listSavedViews(actor: Actor): Promise<SavedViewRecord[]> {
  assertStaff(actor);
  const actorId = actor?.id ?? null;
  const rows = await db
    .select()
    .from(savedViews)
    .where(or(ne(savedViews.scope, "personal"), actorId ? eq(savedViews.ownerId, actorId) : sql`false`))
    .orderBy(scopeRank, asc(savedViews.position), asc(savedViews.name));
  return rows.map((r) => toRecord(r, actorId));
}

/** A saved view as the People list gets it: with `searchIds` when this
 *  viewer's rows cannot answer its search as its saver's did. */
export type PeopleSavedView = SavedViewRecord & { searchIds?: string[] };

/**
 * 🛑 A SHARED VIEW GIVES ONE ANSWER TO EVERYONE. Its search is evaluated as
 * its saver's list evaluated it (`searchReadsPlace`), for every viewer, so the
 * list, the rail's count and the email audience agree whoever opens it. The
 * People list answers that itself when it can: a name-and-email search it
 * reads by stripping the place text it holds. When the view reads place text
 * or a place this viewer's rows do not carry (the Emails admin opening the
 * Membership secretary's "Cambridge"), the server answers the search part
 * here, as the ids it selects; the rail's ticks still narrow inside them.
 */
export async function listSavedViewsForPeople(actor: Actor): Promise<PeopleSavedView[]> {
  assertSavedViewsAccess(actor);
  const views: PeopleSavedView[] = await listSavedViews(actor);
  const readsText = listFieldVisible(actor, "searchText");
  const readsPoint = listFieldVisible(actor, "point");
  const needIds = views.filter((v) => {
    const f = normaliseStoredFilter(v.filter);
    return (f.place != null && !readsPoint) || (!f.place && (f.q ?? "").trim() !== "" && v.searchReadsPlace && !readsText);
  });
  if (!needIds.length) return views;
  const people = await queryPeople();
  for (const v of needIds) {
    const f = { ...EMPTY_PEOPLE_FILTERS, ...normaliseStoredFilter(v.filter) };
    v.searchIds = people.filter((p) => matchesSearch(p, f, v.searchReadsPlace)).map((p) => p.id);
  }
  return views;
}

/**
 * Save the People list's filters as a view.
 *
 * 🛑 ONLY A FILTER THE SAVER'S OWN LIST CAN ASK (`filterReadableBy`,
 * lib/people-list.ts). A view is also an email audience (services/campaigns.ts
 * resolves it over every field), so a view on a field the saver cannot read
 * would mail the people behind it and name them on the campaign: the Emails
 * admin "cannot filter by payments, donations or the UKCP file"
 * (docs/staff-permissions.md, note 6). A role with no People list saves no
 * view. Views already saved, the system ones included, stay offered as
 * audiences to whoever sends: that is how a donors' audience is handed over.
 */
export async function createSavedView(actor: Actor, input: { name: string; filter: SavedViewFilter; scope?: "shared" | "personal" }): Promise<SavedViewRecord | null> {
  assertSavedViewsAccess(actor);
  if (!filterReadableBy(actor, input.filter)) throw new ServiceError("forbidden", "This view filters on something you don't have access to.");
  const scope: "shared" | "personal" = input.scope === "shared" ? "shared" : "personal"; // never create system via API
  const ownerId = scope === "personal" ? (actor?.id ?? null) : null;
  const [row] = await db
    .insert(savedViews)
    .values({ name: input.name.trim() || "Untitled view", scope, ownerId, filter: input.filter, searchReadsPlace: listFieldVisible(actor, "searchText") })
    .returning();
  if (!row) return null;
  await recordAudit({ actor, action: "saved_view.saved", subjectLabel: row.name, detail: { scope, viewId: row.id } });
  return toRecord(row, actor?.id ?? null);
}

/**
 * Delete a view. System views are protected; personal views only by their
 * owner; shared views only by a superadmin.
 *
 * 🛑 A SHARED VIEW IS AN AUDIENCE OTHER PEOPLE'S SENDS POINT AT: a campaign, an
 * event's reminder to book, a journal call (`audience_view_id`). Deleting it
 * leaves those sends resolving to nobody, so it is not any staff role's to
 * delete. A shared view records no creator (`owner_id` is a personal view's),
 * and no screen offers to delete one.
 */
export async function deleteSavedView(actor: Actor, id: string): Promise<boolean> {
  assertSavedViewsAccess(actor);
  if (!UUID_RE.test(id)) return false;
  const [v] = await db.select().from(savedViews).where(eq(savedViews.id, id)).limit(1);
  if (!v || v.scope === "system") return false;
  if (v.scope === "personal" && v.ownerId !== (actor?.id ?? null)) return false;
  if (v.scope === "shared" && !holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Only a superadmin can delete a shared view.");
  const using = await scheduledSendsUsing(id);
  if (using > 0) throw new ServiceError("invalid", `"${v.name}" is the audience of ${using === 1 ? "a scheduled email" : `${using} scheduled emails`}. Choose another audience for ${using === 1 ? "it" : "them"} first.`);
  await db.delete(savedViews).where(eq(savedViews.id, id));
  await recordAudit({ actor, action: "saved_view.deleted", subjectLabel: v.name, detail: { scope: v.scope, filter: v.filter } });
  return true;
}

/**
 * Sends still to go that name this view as their audience: a scheduled
 * campaign (a journal or conference call is one) and an event's reminder to
 * book. A view deleted from under one would leave it nobody to send to.
 */
async function scheduledSendsUsing(viewId: string): Promise<number> {
  const [[campaigns], [reminders]] = await Promise.all([
    db
      .select({ n: count() })
      .from(emailCampaigns)
      .where(and(eq(emailCampaigns.audienceViewId, viewId), eq(emailCampaigns.status, "draft"), isNotNull(emailCampaigns.scheduledAt))),
    db
      .select({ n: count() })
      .from(eventReminders)
      .where(and(eq(eventReminders.audienceViewId, viewId), isNull(eventReminders.sentAt), gt(eventReminders.sendAt, sql`now()`))),
  ]);
  return (campaigns?.n ?? 0) + (reminders?.n ?? 0);
}

/**
 * Whose a view is, for a key's card: "a view Harbour comes with", "a view
 * shared with staff", or a person's own, "saved with key “K”" when a key saved
 * it (its audit row names the key). A view's name is anybody's words, a key's
 * among them, so a card quotes it as such and says this beside it.
 */
export async function viewWhose(viewId: string): Promise<string> {
  if (!UUID_RE.test(viewId)) return "a view since deleted";
  const [v] = await db
    .select({ scope: savedViews.scope, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, ownerId: savedViews.ownerId })
    .from(savedViews)
    .leftJoin(members, eq(members.id, savedViews.ownerId))
    .where(eq(savedViews.id, viewId))
    .limit(1);
  if (!v) return "a view since deleted";
  if (v.scope === "system") return "a view Harbour comes with";
  if (v.scope === "shared") return "a view shared with staff";
  const [saved] = await db
    .select({ key: sql<string | null>`${auditLog.detail}->>'viaKey'` })
    .from(auditLog)
    .where(and(eq(auditLog.action, "saved_view.saved"), sql`${auditLog.detail}->>'viewId' = ${viewId}`))
    .limit(1);
  const { keyWords } = await import("./agent-changes.js");
  const owner = v.ownerId ? `${keyWords(nameOf(v))}'s own view` : "a person's own view";
  return saved?.key ? `${owner}, saved with key “${keyWords(saved.key)}”` : owner;
}
