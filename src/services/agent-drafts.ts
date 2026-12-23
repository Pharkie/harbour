import { count, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventProposals, events, eventTickets, sitePages } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { parsePageContent, type SitePageContent } from "../lib/site-blocks.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { createEvent, updateEvent, type EventUpdate } from "./events.js";
import { createPage, publishPage, saveDraft } from "./site-pages.js";

// WHAT AN AI AGENT'S KEY MAY DRAFT (services/mcp.ts): an event or a website page, made as a draft and changed only while it
// is one. Each is a thin call to the service the editor uses, as the key's
// actor, so the role and the key's own permissions (Events or Website at Edit)
// decide exactly as they do for a person.
//
// 🛑 THESE TOOLS CHANGE DRAFTS ONLY. An event that is on the site, cancelled,
// or has bookings or proposals (it was on the site, or is about to be), and a
// page that is on the site or ever has been, are a person's to change, signed
// in. Publishing a draft is the one way out, and it is held for the key's
// owner (lib/api-key-routes.ts), with what it would schedule shown beside it
// (services/api-key-targets.ts).
//
// 🛑 EVERY WRITE IS AUDITED "VIA KEY", by the services themselves
// (`createEvent`, `updateEvent`, `saveDraft`), so the REST routes are audited
// as these tools are, though a person's own drafts are not.

/** The event fields a key may set: the event's own details. Tickets and
 *  prices, pictures, files, guest speakers, organisers, the join link and
 *  publishing are a person's, signed in (speakers on file: `updateDraftEvent`). */
export type EventDraftFields = Pick<
  EventUpdate,
  | "title"
  | "category"
  | "description"
  | "startsAtLocal"
  | "endsAtLocal"
  | "format"
  | "venueId"
  | "onlinePlatform"
  | "capacity"
  | "recordingAvailable"
  | "catered"
  | "asksDietary"
  | "cpdHours"
  | "contactFormEnabled"
>;

const EVENT_DRAFT_FIELDS: readonly (keyof EventDraftFields)[] = [
  "title",
  "category",
  "description",
  "startsAtLocal",
  "endsAtLocal",
  "format",
  "venueId",
  "onlinePlatform",
  "capacity",
  "recordingAvailable",
  "catered",
  "asksDietary",
  "cpdHours",
  "contactFormEnabled",
];

/** Only the draft fields, whatever else came: a stray `published` or `tiers`
 *  never reaches the service. */
function draftFieldsOf(input: Record<string, unknown>): EventDraftFields {
  const out: Record<string, unknown> = {};
  for (const f of EVENT_DRAFT_FIELDS) if (input[f] !== undefined) out[f] = input[f];
  return out as EventDraftFields;
}

/** An event's and a page's own screens in Harbour, which an agent passes on. */
export const eventInHarbour = (id: string): string => `${baseUrl()}/admin/events/${id}`;
export const pageInHarbour = (id: string): string => `${baseUrl()}/admin/website/pages/${id}`;

/** What a draft event still needs in Harbour, signed in: none of it is a draft field. */
export const EVENT_STILL_TO_DO = ["Ticket types and prices", "Pictures", "Files", "Speakers", "Hosts"] as const;

export const notADraftEvent = (id: string): string => `This event is on the site, cancelled, or has bookings or proposals, so it is not a draft: change it with change_live_event, or in Harbour: ${eventInHarbour(id)}`;
export const notADraftPage = (id: string): string => `This page is on the site, or has been, so it is not a draft: change its words with change_live_page, or in Harbour: ${pageInHarbour(id)}`;
const NO_EVENT = "No such event.";
const NO_PAGE = "That page no longer exists";

/**
 * May `actor` change this event as a draft? Write access to it first, so a key
 * that may not change it learns nothing about it; then it must be unpublished,
 * not cancelled, and have no bookings or proposals: an event taken off the
 * site keeps the people who booked it, and is not a draft for a key.
 */
export async function assertDraftEvent(actor: Actor, id: string): Promise<{ title: string }> {
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", NO_EVENT);
  await assertEventAccess(actor, id, "write");
  const [e] = await db.select({ title: events.title, published: events.published, cancelledAt: events.cancelledAt }).from(events).where(eq(events.id, id)).limit(1);
  if (!e) throw new ServiceError("not_found", NO_EVENT);
  if (e.published || e.cancelledAt) throw new ServiceError("invalid", notADraftEvent(id));
  const [[booked], [proposed]] = await Promise.all([
    db.select({ n: count() }).from(eventTickets).where(eq(eventTickets.eventId, id)),
    db.select({ n: count() }).from(eventProposals).where(eq(eventProposals.eventId, id)),
  ]);
  if ((booked?.n ?? 0) > 0 || (proposed?.n ?? 0) > 0) throw new ServiceError("invalid", notADraftEvent(id));
  return { title: e.title };
}

/** A new event, born a draft (`createEvent` cannot publish, and files
 *  "Drafted an event" for a key). */
export async function createDraftEvent(actor: Actor, input: Record<string, unknown>): Promise<{ id: string }> {
  return createEvent(actor, draftFieldsOf(input));
}

/** Change a draft event's own details and its speakers (the whole list,
 *  checked as `change_live_event` checks it): refused once it is published. */
export async function updateDraftEvent(
  actor: Actor,
  id: string,
  input: Record<string, unknown>,
  // Set by Undo alone, no argument of the tool: how the speakers it puts back
  // are billed. Nobody it puts back is filled from a past guest billing.
  undoing?: { billing: { memberId: string; shownName: string }[] },
): Promise<{ id: string; title: string }> {
  await assertDraftEvent(actor, id);
  const fields = draftFieldsOf(input);
  const { planSpeakers } = await import("./agent-events-changes.js");
  const speakers = await planSpeakers(actor, id, input);
  if (Object.keys(fields).length === 0 && !speakers) throw new ServiceError("invalid", "Name at least one field to change.");
  // `updateEvent` files "Changed a draft event" for a key.
  const people = speakers ? { people: speakers.after.map(({ memberId }) => ({ memberId, role: "speaker" as const })), ...(undoing?.billing.length ? { personCards: undoing.billing } : {}) } : {};
  const saved = await updateEvent(actor, id, { ...fields, ...people }, { draftOnly: notADraftEvent(id) });
  if (!saved) throw new ServiceError("not_found", NO_EVENT);
  if (speakers?.added.length && !undoing) await (await import("./event-people.js")).fillFromPastGuest(actor, speakers.added);
  return { id, title: saved.title };
}

/** Publish a draft event: what the owner allowed (lib/api-key-routes.ts holds
 *  it). `updateEvent` files "Published an event" and schedules its reminders. */
export async function publishDraftEvent(actor: Actor, id: string): Promise<{ id: string; title: string; published: boolean }> {
  await assertDraftEvent(actor, id);
  // 🛑 A SPEAKER SAVED BETWEEN THE EMAIL CHECK AND THE PUBLISH would be
  // emailed at once: the people are marked, checked, then held to the mark.
  const [{ programmeMark }, { assertNoSoonEmail, briefingTimes }] = await Promise.all([import("./event-people.js"), import("./agent-soon-email.js")]);
  const sameProgramme = await programmeMark(id);
  assertNoSoonEmail(await briefingTimes(id, { publishing: true }), "Events, on the event");
  const saved = await updateEvent(actor, id, { published: true }, { sameProgramme });
  if (!saved) throw new ServiceError("not_found", NO_EVENT);
  return { id, title: saved.title, published: true };
}

/** The page words a key may set. Named fields (the homepage's) are not offered. */
export type PageDraftFields = Partial<Pick<SitePageContent, "title" | "heading" | "description" | "body">>;
const PAGE_FIELDS = ["title", "heading", "description", "body"] as const;

/** May `actor` change this page as a draft? Website at Edit first; then it must
 *  never have been on the site. */
export async function assertDraftPage(actor: Actor, id: string): Promise<typeof sitePages.$inferSelect> {
  assertSection(actor, "website", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", NO_PAGE);
  const [row] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", NO_PAGE);
  if (row.published != null || row.publishedAt != null) throw new ServiceError("invalid", notADraftPage(id));
  return row;
}

/** A new page, unpublished and in no menu, with its words. `createPage` files
 *  "Created a page", and refuses a key an address that forwards
 *  (`assertKeyKeepsForward`): a tool that says "not on the site" would
 *  otherwise change what the site does. */
export async function createDraftPage(actor: Actor, input: { slug: string } & PageDraftFields): Promise<{ id: string; slug: string }> {
  assertSection(actor, "website", "write");
  const heading = input.heading ?? "";
  const page = await createPage(actor, { slug: input.slug, title: input.title ?? "", heading });
  const rest = PAGE_FIELDS.filter((f) => f !== "title" && f !== "heading" && input[f] !== undefined);
  if (rest.length > 0) {
    await saveDraft(actor, page.id, { content: { ...page.draft, ...Object.fromEntries(rest.map((f) => [f, input[f]])) } });
  }
  return { id: page.id, slug: page.slug };
}

/** Change a draft page's words: only the fields given. Refused once the page
 *  has been on the site. */
export async function updateDraftPage(actor: Actor, id: string, input: PageDraftFields): Promise<{ id: string; slug: string }> {
  const row = await assertDraftPage(actor, id);
  const given = PAGE_FIELDS.filter((f) => input[f] !== undefined);
  if (given.length === 0) throw new ServiceError("invalid", "Name at least one field to change.");
  const current = parsePageContent(row.draft);
  // `saveDraft` files "Changed a draft page" for a key.
  const saved = await saveDraft(actor, id, { content: { ...current, ...Object.fromEntries(given.map((f) => [f, input[f]])) }, expectedUpdatedAt: row.updatedAt.toISOString() });
  return { id, slug: saved.slug };
}

/** Publish a draft page: what the owner allowed. `publishPage` files
 *  "Published a page". */
export async function publishDraftPage(actor: Actor, id: string): Promise<{ id: string; slug: string; published: boolean }> {
  await assertDraftPage(actor, id);
  const page = await publishPage(actor, id, "draft");
  return { id, slug: page.slug, published: true };
}
