import { createHash } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { keyHides } from "../lib/api-key-grants.js";
import { db } from "../db/client.js";
import { articleGalleys, committeeAppointments, committeePositions, emailCampaigns, events, members, memberships, membershipTiers, siteFiles, sitePages } from "../db/schema/index.js";
import { CONTACT_ARGS, type McpToolName } from "../lib/mcp-tools.js";
import { PERSON_ARGS } from "../lib/mcp-tools/people.js";
import { UUID_RE } from "../lib/ids.js";
import { renewalDayKey } from "../lib/member-admin.js";
import { STORED_STATUS_LABEL } from "../lib/member-status.js";
import { parsePageContent } from "../lib/site-blocks.js";
import { baseUrl } from "../lib/env.js";
import { ServiceError, type Actor } from "./authz.js";
import type { PastGuestFill } from "./event-people.js";
import { UNTRUSTED } from "./mcp-shared.js";

// UNDO FOR WHAT AN AGENT CHANGED (docs/agents.md §6, "By an agent"). Each tool
// whose change Harbour can put back has an entry: `before` reads what Undo
// needs ahead of the call, as the key's actor; `after` completes it from the
// record as the call left it; `undo` puts it back through the same services as
// the person pressing Undo, and is refused, naming what changed, when the
// record is no longer as the agent left it. The plan is kept on the change's
// row (`agent_changes.undo`), values included: services/agent-record.ts clears
// it 30 days on, and with an erasure of the person it names.
//
// Every other write is recorded without Undo: done again or put back in Harbour.

export type UndoPlan = Record<string, unknown> & { kind: string };
type FieldChange = { field: string; from: unknown; to: unknown };

type Undoable = {
  before: (actor: Actor, args: Record<string, unknown>) => Promise<UndoPlan | null>;
  after?: (actor: Actor, args: Record<string, unknown>, out: unknown, plan: UndoPlan) => Promise<UndoPlan | null>;
  undo: (actor: Actor, plan: UndoPlan) => Promise<void>;
};

/** "address_line_2" as "Address line 2". */
export const fieldLabel = (arg: string): string => (arg.charAt(0).toUpperCase() + arg.slice(1)).replace(/_/g, " ");

const empty = (v: unknown): boolean => v === null || v === undefined || v === "";
/** A list of people is the same list when it holds the same ids in the same
 *  order: the call gives ids, the record names them too. */
const compared = (v: unknown): unknown => (Array.isArray(v) ? v.map((x: unknown) => (x as { person_id?: unknown } | null)?.person_id ?? x) : v);
const same = (a: unknown, b: unknown): boolean => (empty(a) && empty(b)) || JSON.stringify(compared(a)) === JSON.stringify(compared(b));

/** The words "changed since", naming what changed, the refusal Undo gives. */
export const changedSince = (what: string): ServiceError => new ServiceError("invalid", `${what} changed since, so this can't be undone here. Change it in Harbour.`);

/** A record's fields, each given by the tool argument that sets it: before
 *  and after the call, put back field by field. */
function fieldEdit(o: {
  idArg: string;
  fields: Record<string, string>;
  read: (actor: Actor, id: string) => Promise<Record<string, unknown>>;
  write: (actor: Actor, id: string, values: Record<string, unknown>, plan: UndoPlan) => Promise<void>;
}): Undoable {
  return {
    before: async (actor, args) => {
      const id = args[o.idArg];
      if (typeof id !== "string") return null;
      const now = await o.read(actor, id);
      // A field the key may not read has no value to put back: no Undo.
      if (Object.entries(o.fields).some(([arg, field]) => args[arg] !== undefined && !(field in now))) return null;
      const changes: FieldChange[] = Object.entries(o.fields).flatMap(([arg, field]) => (args[arg] === undefined || same(now[field], args[arg]) ? [] : [{ field: arg, from: now[field] ?? null, to: args[arg] }]));
      return changes.length > 0 ? { kind: "fields", id, changes } : null;
    },
    after: async (actor, _args, _out, plan) => {
      // As the record holds it now: a service may tidy what it was given.
      const now = await o.read(actor, plan.id as string);
      return { ...plan, changes: (plan.changes as FieldChange[]).map((c) => ({ ...c, to: now[o.fields[c.field]!] ?? null })) };
    },
    undo: async (actor, plan) => {
      const id = plan.id as string;
      const changes = plan.changes as FieldChange[];
      const now = await o.read(actor, id);
      const moved = changes.filter((c) => !same(now[o.fields[c.field]!], c.to));
      if (moved.length > 0) throw changedSince(moved.map((c) => fieldLabel(c.field)).join(", "));
      await o.write(actor, id, Object.fromEntries(changes.map((c) => [c.field, empty(c.from) && typeof c.to === "string" ? "" : c.from])), plan);
    },
  };
}

const notFound = (what: string) => new ServiceError("not_found", `That ${what} no longer exists.`);

async function personRecord(actor: Actor, id: string): Promise<Record<string, unknown>> {
  const { getMemberForAdmin } = await import("./members.js");
  const r = await getMemberForAdmin(actor, id);
  if (!r) throw notFound("person");
  return r as unknown as Record<string, unknown>;
}

const personWrite = (fields: Record<string, string>) => async (actor: Actor, id: string, values: Record<string, unknown>) => {
  const { updateMember } = await import("./members.js");
  const patch = Object.fromEntries(Object.entries(values).map(([arg, v]) => [fields[arg]!, v]));
  if (!(await updateMember(actor, id, patch))) throw notFound("person");
};

const LISTED = { listed: "directoryOptIn" };

/** A draft event's fields, by tool argument (services/mcp-events.ts `EVENT_FIELD`). */
export const EVENT_UNDO_FIELDS: Record<string, string> = {
  title: "title",
  category: "category",
  description: "description",
  starts_at: "startsAtLocal",
  ends_at: "endsAtLocal",
  format: "format",
  venue_id: "venueId",
  online_platform: "onlinePlatform",
  capacity: "capacity",
  recording_available: "recordingAvailable",
  catered: "catered",
  asks_dietary: "asksDietary",
  cpd_hours: "cpdHours",
  contact_form_enabled: "contactFormEnabled",
  // Not a column: the speakers as `update_event_draft`'s undo reads them.
  speakers: "programme",
};

/** The agent names speakers by person only, and the save fills those it adds
 *  from their past guest billing (`fillFromPastGuest`): what that wrote on each
 *  is kept too, for Undo to take back. */
function withPastGuestFills(edit: Undoable): Undoable {
  return {
    ...edit,
    before: async (actor, args) => {
      const plan = await edit.before(actor, args);
      if (!plan || !Array.isArray(args.speakers)) return plan;
      const { peopleOn } = await import("./agent-events-changes.js");
      const { speakerGaps } = await import("./event-people.js");
      const { photoClock } = await import("./photo-bin.js");
      const on = new Set((await peopleOn(plan.id as string)).map((p) => p.memberId));
      const named = (args.speakers as { person_id?: unknown }[]).flatMap((s) => (typeof s.person_id === "string" && UUID_RE.test(s.person_id) && !on.has(s.person_id) ? [s.person_id] : []));
      const since = await photoClock();
      return { ...plan, gaps: await speakerGaps(named), since };
    },
    after: async (actor, args, out, plan) => {
      const { gaps, since, ...rest } = plan as UndoPlan & { gaps?: Awaited<ReturnType<typeof import("./event-people.js").speakerGaps>>; since?: string };
      const done = await edit.after!(actor, args, out, rest);
      if (!done || !gaps?.length) return done;
      const filled: PastGuestFill[] = [];
      for (const g of gaps) {
        const [now] = await db.select({ bio: members.speakerBio, photo: members.speakerPhotoPath }).from(members).where(eq(members.id, g.memberId)).limit(1);
        const bio = g.noBio ? now?.bio : null;
        const photo = g.noPhoto && now?.photo;
        if (bio || photo) filled.push({ memberId: g.memberId, ...(bio ? { bio } : {}), ...(photo ? { photoSince: since! } : {}) });
      }
      return { ...done, filled };
    },
  };
}

const PAGE_FIELDS = { heading: "heading", title: "title", description: "description", body: "body" };

/** A row as it stands, to tell an untouched draft from one changed since; null when it is gone. */
type Stamp = (id: string) => Promise<string | null>;
/** The whole row as it stands: any edit since, by anyone, changes it. */
const rowStamp =
  (table: typeof events | typeof sitePages | typeof emailCampaigns): Stamp =>
  async (id) => {
    const [row] = await db.select().from(table).where(eq(table.id, id)).limit(1);
    return row ? JSON.stringify(row) : null;
  };

/** A draft the agent made: Undo deletes it, while nobody has changed it since. */
function madeDraft(what: string, stamp: Stamp, remove: (actor: Actor, id: string) => Promise<void>): Undoable {
  return {
    before: async () => ({ kind: "made" }),
    after: async (_actor, _args, out, plan) => {
      const id = (out as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return null;
      return { ...plan, id, at: await stamp(id) };
    },
    undo: async (actor, plan) => {
      const at = await stamp(plan.id as string);
      if (at === null) throw notFound(what);
      if (at !== plan.at) throw changedSince(`The ${what}`);
      await remove(actor, plan.id as string);
    },
  };
}

async function membershipNow(memberId: string): Promise<{ status: string | null; renewal: string | null }> {
  const { shownMembership } = await import("./agent-member-changes.js");
  const ms = await shownMembership(memberId);
  if (!ms) throw notFound("membership");
  return { status: ms.status, renewal: ms.currentPeriodEnd ? renewalDayKey(ms.currentPeriodEnd) : null };
}

/** A person's current membership's tier and renewal date, as the tier move
 *  reads it (services/membership.ts `changeMembershipTier`). */
async function tierNow(memberId: string): Promise<{ membershipId: string; slug: string; name: string; asksStillTraining: boolean; periodEnd: string | null; subscriptionId: string | null; paymentOwed: boolean }> {
  const { currentMembershipFirst } = await import("./membership-check.js");
  const [row] = await db
    .select({
      membershipId: memberships.id,
      slug: membershipTiers.slug,
      name: membershipTiers.name,
      asksStillTraining: membershipTiers.asksStillTraining,
      periodEnd: memberships.currentPeriodEnd,
      subscriptionId: memberships.stripeSubscriptionId,
      failedAt: memberships.paymentFailedAt,
      actionAt: memberships.paymentActionRequiredAt,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(new Date()))
    .limit(1);
  if (!row) throw notFound("membership");
  const { failedAt, actionAt, ...rest } = row;
  return { ...rest, periodEnd: row.periodEnd ? row.periodEnd.toISOString() : null, paymentOwed: failedAt !== null || actionAt !== null };
}

const RENEWAL_BILLED = "A renewal has been billed since, so this can't be undone here. Change it in Harbour.";

/** 🛑 ANY INVOICE STRIPE RAISED ON THE SUBSCRIPTION SINCE `since` refuses a
 *  tier's Undo: paid with its webhook not yet in, or open and retrying, it is
 *  at the agent's price, and putting the tier back would leave Stripe
 *  collecting a price Harbour says it put back. Stripe out of reach refuses
 *  too: Undo never decides blind. */
async function assertNoInvoiceSince(subscriptionId: string | null, since: number): Promise<void> {
  const { getStripe, isStripeConfigured } = await import("./stripe-client.js");
  if (!subscriptionId || !isStripeConfigured()) return;
  let created: number | null;
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice"] });
    const inv = sub.latest_invoice;
    created = inv && typeof inv === "object" && typeof inv.created === "number" ? inv.created * 1000 : null;
  } catch {
    throw new ServiceError("invalid", "Stripe could not be asked whether a renewal has been billed since, so this can't be undone now. Try again, or change it in Harbour.");
  }
  // Stripe dates an invoice to the whole second, and `since` was read before
  // the move: a minute's slack, so one billed in the same second still
  // refuses. Refusing an Undo too often is the safe side.
  if (created !== null && created >= since - 60_000) throw new ServiceError("invalid", RENEWAL_BILLED);
}

async function appointmentOf(id: string) {
  const [row] = await db.select().from(committeeAppointments).where(eq(committeeAppointments.id, id)).limit(1);
  return row ?? null;
}

/** A post's appointments' ids, sorted. */
async function holdersOf(positionId: string): Promise<string[]> {
  const rows = await db.select({ id: committeeAppointments.id }).from(committeeAppointments).where(eq(committeeAppointments.positionId, positionId));
  return rows.map((r) => r.id).sort();
}

/** A page's live words, and its editor's conflict token (`updatedAt`, which
 *  a draft save moves; services/site-pages.ts `saveDraft`). */
async function livePageOf(id: string): Promise<{ published: string | null; updatedAt: string }> {
  const [row] = await db.select({ published: sitePages.published, updatedAt: sitePages.updatedAt }).from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!row) throw notFound("page");
  return { published: row.published ? JSON.stringify(parsePageContent(row.published)) : null, updatedAt: row.updatedAt.toISOString() };
}

/** The page as the call left it: its live words and conflict token. */
const pageAfter = async (plan: UndoPlan): Promise<UndoPlan> => {
  const now = await livePageOf(plan.id as string);
  return { ...plan, after: now.published, updatedAt: now.updatedAt };
};

/** Refused unless the page is as the call left it: the same words on the site,
 *  and no draft saved since. */
async function assertPageAsLeft(plan: UndoPlan): Promise<void> {
  const now = await livePageOf(plan.id as string);
  if (now.published !== plan.after) throw changedSince("The page on the site");
  if (now.updatedAt !== plan.updatedAt) throw changedSince("The page's draft");
}

/** The words that were live before the call go back on the site, as the
 *  editor's Publish of them; refused, by the editor's own conflict token, if
 *  anyone saves the page meanwhile. */
async function putLiveBack(actor: Actor, plan: UndoPlan): Promise<void> {
  await assertPageAsLeft(plan);
  const { publishPage, saveDraft } = await import("./site-pages.js");
  const saved = await saveDraft(actor, plan.id as string, { content: parsePageContent(plan.before), expectedUpdatedAt: plan.updatedAt as string });
  await publishPage(actor, plan.id as string, "draft", saved.updatedAt);
}

export const UNDOABLE: Partial<Record<McpToolName, Undoable>> = {
  update_person: fieldEdit({ idArg: "person_id", fields: PERSON_ARGS, read: personRecord, write: personWrite(PERSON_ARGS) }),
  update_contact_details: fieldEdit({ idArg: "person_id", fields: CONTACT_ARGS, read: personRecord, write: personWrite(CONTACT_ARGS) }),
  set_directory_listing: fieldEdit({ idArg: "person_id", fields: LISTED, read: personRecord, write: personWrite(LISTED) }),

  update_event_draft: withPastGuestFills(fieldEdit({
    idArg: "event_id",
    fields: EVENT_UNDO_FIELDS,
    read: async (actor, id) => {
      const { getEventForAdmin } = await import("./events.js");
      const e = await getEventForAdmin(actor, id);
      if (!e) throw notFound("event");
      const { peopleOn } = await import("./agent-events-changes.js");
      const named = !keyHides(actor, "basic");
      const programme = (await peopleOn(id)).map((p) => ({ person_id: p.memberId, role: p.role, ...(named ? { name: p.name } : {}), ...(p.shownName ? { shownName: p.shownName } : {}) }));
      return { ...(e as unknown as Record<string, unknown>), programme };
    },
    write: async (actor, id, values, plan) => {
      const { assertDraftEvent, updateDraftEvent } = await import("./agent-drafts.js");
      const { peopleOn, planSpeakers } = await import("./agent-events-changes.js");
      // The speakers go back under the tool's own name, the rest by field. One
      // put back is billed as they were; one who never left keeps what they
      // are billed as now.
      const put = async (some: Record<string, unknown>) => {
        const on = new Set((await peopleOn(id)).map((p) => p.memberId));
        const back = (some.speakers as { person_id: string; shownName?: string }[] | undefined) ?? [];
        const billing = back.flatMap((s) => (s.shownName && !on.has(s.person_id) ? [{ memberId: s.person_id, shownName: s.shownName }] : []));
        await updateDraftEvent(actor, id, Object.fromEntries(Object.entries(some).map(([arg, v]) => [arg === "speakers" ? arg : EVENT_UNDO_FIELDS[arg]!, v])), { billing });
      };
      const filled = (plan.filled as PastGuestFill[] | undefined) ?? [];
      const { speakers, ...rest } = values;
      if (filled.length === 0) return put(values);
      // What a past guest billing wrote on the person goes back while they are
      // still on this event, so only once nothing can refuse their removal.
      if (Object.keys(rest).length > 0) await put(rest);
      await assertDraftEvent(actor, id);
      await planSpeakers(actor, id, { speakers });
      const { takeBackPastGuestFill } = await import("./event-people.js");
      for (const f of filled) await takeBackPastGuestFill(actor, f);
      await put({ speakers });
    },
  })),
  update_page_draft: fieldEdit({
    idArg: "page_id",
    fields: PAGE_FIELDS,
    read: async (actor, id) => {
      const { getPage } = await import("./site-pages.js");
      const page = await getPage(actor, id);
      if (!page) throw notFound("page");
      return page.draft as unknown as Record<string, unknown>;
    },
    write: async (actor, id, values) => {
      const { updateDraftPage } = await import("./agent-drafts.js");
      await updateDraftPage(actor, id, values);
    },
  }),

  create_event_draft: madeDraft("draft event", rowStamp(events), async (actor, id) => {
    const { deleteDraftForKey } = await import("./agent-events-records.js");
    await deleteDraftForKey(actor, id);
  }),
  create_page_draft: madeDraft("draft page", rowStamp(sitePages), async (actor, id) => {
    const { deletePage } = await import("./site-pages.js");
    const [row] = await db.select({ publishedAt: sitePages.publishedAt }).from(sitePages).where(eq(sitePages.id, id)).limit(1);
    if (row?.publishedAt) throw changedSince("The page");
    await deletePage(actor, id);
  }),
  // A file added goes to the bin; a file deleted comes back out of it
  // (services/site-file-bin.ts). New bytes in a file have no Undo: the old
  // ones are gone, as on the Files screen.
  upload_file: {
    before: async (_actor, args) => (args.replace_file_id ? { kind: "replaced", id: args.replace_file_id } : { kind: "made" }),
    after: async (_actor, _args, out, plan) => {
      const o = out as { id?: unknown; earlier_version_in_bin?: { id?: unknown } } | null;
      // A replace: Undo puts the earlier version, kept in the bin, back on the file.
      if (plan.kind === "replaced") return typeof o?.earlier_version_in_bin?.id === "string" ? { ...plan, version: o.earlier_version_in_bin.id } : null;
      return typeof o?.id === "string" ? { ...plan, id: o.id } : null;
    },
    undo: async (actor, plan) => {
      if (plan.kind === "replaced") {
        const { restoreFile } = await import("./site-file-bin.js");
        await restoreFile(actor, plan.version as string);
        return;
      }
      const [row] = await db.select({ id: siteFiles.id }).from(siteFiles).where(eq(siteFiles.id, plan.id as string)).limit(1);
      if (!row) throw notFound("file");
      const { deleteFile } = await import("./site-media.js");
      await deleteFile(actor, plan.id as string);
    },
  },
  delete_file: {
    before: async (_actor, args) => (typeof args.file_id === "string" ? { kind: "binned", id: args.file_id } : null),
    undo: async (actor, plan) => {
      const { restoreFile } = await import("./site-file-bin.js");
      await restoreFile(actor, plan.id as string);
    },
  },
  create_campaign_draft: madeDraft("draft email", rowStamp(emailCampaigns), async (actor, id) => {
    const { deleteDraftForKey } = await import("./agent-emails.js");
    await deleteDraftForKey(actor, id);
  }),

  // The screens' uploads, each taken back the way the screen takes it off.
  // A photo added where there was none: Undo removes it, as Remove does on the
  // screen. One replaced or removed comes back out of the bin
  // (services/photo-bin.ts).
  add_person_photo: {
    before: async (_actor, args) => {
      if (typeof args.person_id !== "string") return null;
      const { photoClock } = await import("./photo-bin.js");
      return { kind: "photo", id: args.person_id, photo: args.kind, since: await photoClock() };
    },
    after: async (_actor, _args, _out, plan) => {
      const stored = await storedPhoto(plan.id as string, plan.photo);
      return stored ? { ...plan, stored } : null;
    },
    undo: async (actor, plan) => {
      if ((await storedPhoto(plan.id as string, plan.photo)) !== plan.stored) throw changedSince("The photo");
      const remove = plan.photo === "speaker" ? (await import("./speaker-photo.js")).removeSpeakerPhoto : (await import("./members-photo.js")).removeMemberPhoto;
      // A record kept before `since` has the fingerprint alone.
      const r = await remove(actor, plan.id as string, typeof plan.since === "string" ? { unchangedSince: plan.since } : {});
      if (r === "changed") throw changedSince("The photo");
      if (r !== "removed") throw new ServiceError("invalid", "The photo couldn't be removed. Try again.");
    },
  },
  // Whether anything changed since is asked by the restore, under the person's lock.
  replace_person_photo: {
    before: async (_actor, args) => (typeof args.person_id === "string" ? { kind: "photo_replaced", id: args.person_id, photo: args.kind } : null),
    after: async (_actor, _args, out, plan) => {
      const binId = (out as { old_photo_in_bin?: { id?: unknown } | null } | null)?.old_photo_in_bin?.id;
      return typeof binId === "string" ? { ...plan, binId } : null;
    },
    undo: async (actor, plan) => restorePhoto(actor, plan, "photo"),
  },
  remove_person_photo: {
    before: async (_actor, args) => (typeof args.person_id === "string" ? { kind: "photo_removed", id: args.person_id, photo: args.kind } : null),
    after: async (_actor, _args, out, plan) => {
      const binId = (out as { old_photo_in_bin?: { id?: unknown } | null } | null)?.old_photo_in_bin?.id;
      return typeof binId === "string" ? { ...plan, binId } : null;
    },
    undo: async (actor, plan) => restorePhoto(actor, plan, "none"),
  },
  // A picture goes back to the one before it; the one uploaded stays in the
  // library. A file is taken off the event, and deleted, as on the screen.
  upload_event_file: {
    before: async (_actor, args) => {
      if (typeof args.event_id !== "string") return null;
      if (args.as !== "picture") return { kind: "event_file", id: args.event_id };
      const [e] = await db.select({ imageId: events.imageId }).from(events).where(eq(events.id, args.event_id)).limit(1);
      if (!e) return null;
      const { pictureName } = await import("./agent-uploads.js");
      return { kind: "event_picture", id: args.event_id, from: e.imageId, fromName: e.imageId ? await pictureName(e.imageId) : null };
    },
    after: async (_actor, _args, out, plan) => {
      const o = out as { file_id?: unknown; attachment_key?: unknown } | null;
      if (plan.kind === "event_file") {
        if (typeof o?.attachment_key !== "string") return null;
        const file = (await eventFiles(plan.id as string)).find((a) => a.key === o.attachment_key);
        return file ? { ...plan, key: file.key, name: file.name } : null;
      }
      if (typeof o?.file_id !== "string" || o.file_id === plan.from) return null;
      const { pictureName } = await import("./agent-uploads.js");
      return { ...plan, to: o.file_id, toName: await pictureName(o.file_id) };
    },
    undo: async (actor, plan) => {
      const { updateEvent } = await import("./events.js");
      if (plan.kind === "event_file") {
        if (!(await eventFiles(plan.id as string)).some((a) => a.key === plan.key)) throw changedSince("The event's files");
        await updateEvent(actor, plan.id as string, { attachmentsRemove: [plan.key as string] });
        return;
      }
      const [e] = await db.select({ imageId: events.imageId }).from(events).where(eq(events.id, plan.id as string)).limit(1);
      if (!e) throw notFound("event");
      if (e.imageId !== plan.to) throw changedSince("The event's picture");
      // The save drops a picture it no longer knows, which would leave the event with none.
      if (plan.from) {
        const { listImageRefs } = await import("./site-media.js");
        if (!(await listImageRefs([plan.from as string])).size) throw new ServiceError("invalid", "The earlier picture has been deleted since, so this can't be undone here. Change it in Harbour.");
      }
      await updateEvent(actor, plan.id as string, { imageId: plan.from as string | null });
    },
  },
  add_campaign_image: {
    before: async (_actor, args) => (typeof args.campaign_id === "string" ? { kind: "campaign_image", id: args.campaign_id } : null),
    after: async (_actor, _args, out, plan) => {
      const url = (out as { image_address?: unknown } | null)?.image_address;
      return typeof url === "string" ? { ...plan, url } : null;
    },
    // The block comes out of the draft; the picture stays stored, as when the
    // composer's own block is removed.
    undo: async (actor, plan) => {
      const { changeDraftBlocks } = await import("./campaigns-drafts.js");
      await changeDraftBlocks(actor, plan.id as string, (blocks) => {
        const at = blocks.findIndex((b) => b.type === "image" && b.url === plan.url);
        if (at < 0) throw changedSince("The draft");
        return blocks.toSpliced(at, 1);
      });
    },
  },

  // One part of a draft, put back: what was edited or removed, or where it was.
  change_campaign_block: {
    before: async (_actor, args) => (typeof args.campaign_id === "string" ? { kind: "campaign_block", id: args.campaign_id } : null),
    after: async (_actor, _args, out, plan) => {
      const o = unmarked(out) as { action?: string; block_type?: string; was_at?: number; position?: number; block_ref?: string; was?: Record<string, unknown> } | null;
      if (!o?.was || typeof o.was_at !== "number") return null;
      const { block_type, ...fields } = o.was;
      return { ...plan, action: o.action, from: o.was_at, to: o.position, ref: o.block_ref, was: { type: block_type, ...fields } };
    },
    undo: async (actor, plan) => {
      const { changeDraftBlocks } = await import("./campaigns-drafts.js");
      const { findBlock } = await import("./agent-campaign-blocks.js");
      const { parseBlocks } = await import("./email-templates.js");
      const was = parseBlocks([plan.was])[0]!;
      await changeDraftBlocks(actor, plan.id as string, (blocks) => {
        if (plan.action === "remove") return blocks.toSpliced(plan.from as number, 0, was);
        const at = findBlock(blocks, plan.ref as string, plan.to as number);
        if (at < 0) throw changedSince("That part of the email");
        if (plan.action === "edit") return blocks.toSpliced(at, 1, was);
        return blocks.toSpliced(at, 1).toSpliced(plan.from as number, 0, was);
      });
    },
  },

  set_membership_dates: {
    before: async (_actor, args) => {
      if (typeof args.person_id !== "string") return null;
      return { kind: "membership", id: args.person_id, before: await membershipNow(args.person_id) };
    },
    after: async (_actor, _args, _out, plan) => {
      const after = await membershipNow(plan.id as string);
      return same(after, plan.before) ? null : { ...plan, after };
    },
    undo: async (actor, plan) => {
      const before = plan.before as { status: string | null; renewal: string | null };
      const after = plan.after as typeof before;
      const now = await membershipNow(plan.id as string);
      if (!same(now.status, after.status)) throw changedSince("Their membership status");
      if (!same(now.renewal, after.renewal)) throw changedSince("Their renewal date");
      const { updateMember } = await import("./members.js");
      await updateMember(actor, plan.id as string, {
        ...(before.status !== after.status && before.status ? { storedStatus: before.status as "pending" | "active" | "lapsed" | "cancelled" } : {}),
        ...(before.renewal !== after.renewal ? { renewalDate: before.renewal ?? "" } : {}),
      });
    },
  },

  // 🛑 THE TIER GOES BACK THROUGH THE SAME MOVE, which puts the subscription
  // back on the old tier's price. A key's move charges nothing now (no
  // proration), so nothing has been paid at the new rate until a renewal is
  // billed. From then money moved and Undo can't reach it, so it refuses once
  // the renewal date moved, a renewal is failing or waiting on the member, or
  // Stripe has raised an invoice since (docs/agents.md §4).
  change_membership_tier: {
    before: async (_actor, args) => {
      if (typeof args.person_id !== "string") return null;
      const now = await tierNow(args.person_id);
      return { kind: "tier", id: args.person_id, membershipId: now.membershipId, before: { slug: now.slug, name: now.name }, at: Date.now() };
    },
    after: async (_actor, _args, _out, plan) => {
      const now = await tierNow(plan.id as string);
      if (now.membershipId !== plan.membershipId || now.slug === (plan.before as { slug: string }).slug) return null;
      return { ...plan, after: { slug: now.slug, name: now.name }, periodEnd: now.periodEnd };
    },
    undo: async (actor, plan) => {
      const now = await tierNow(plan.id as string);
      const after = plan.after as { slug: string };
      if (now.membershipId !== plan.membershipId || now.slug !== after.slug) throw changedSince("Their tier");
      if (now.periodEnd !== plan.periodEnd) throw changedSince("Their renewal date");
      // A renewal failing and retrying, or waiting on the member, is at the agent's price.
      if (now.paymentOwed) throw new ServiceError("invalid", RENEWAL_BILLED);
      await assertNoInvoiceSince(now.subscriptionId, typeof plan.at === "number" ? plan.at : 0);
      // 🛑 Back off a student tier would only be scheduled for the renewal
      // (pending-tier-move.ts), not undone: that is made in Harbour.
      const [back] = await db.select({ asks: membershipTiers.asksStillTraining }).from(membershipTiers).where(eq(membershipTiers.slug, (plan.before as { slug: string }).slug)).limit(1);
      if (now.asksStillTraining && back && !back.asks) throw new ServiceError("invalid", `Moving someone off a student tier is done in Harbour, on their record: ${baseUrl()}/admin/people/${plan.id as string}`);
      const { changeMembershipTier } = await import("./membership.js");
      await changeMembershipTier(actor, plan.id as string, { toSlug: (plan.before as { slug: string }).slug });
    },
  },

  appoint_to_committee: {
    before: async (_actor, args) => {
      if (typeof args.appointment_id !== "string") return { kind: "appointed" };
      const row = await appointmentOf(args.appointment_id);
      return row ? { kind: "term", id: row.id, before: { termStart: row.termStart, termEnd: row.termEnd } } : null;
    },
    after: async (_actor, _args, out, plan) => {
      const id = plan.kind === "term" ? (plan.id as string) : (out as { appointment_id?: unknown } | null)?.appointment_id;
      if (typeof id !== "string") return null;
      const row = await appointmentOf(id);
      return row ? { ...plan, id, after: { termStart: row.termStart, termEnd: row.termEnd, memberId: row.memberId } } : null;
    },
    undo: async (actor, plan) => {
      const row = await appointmentOf(plan.id as string);
      if (!row) throw notFound("appointment");
      const after = plan.after as { termStart: string | null; termEnd: string | null; memberId: string | null };
      if (!same(row.termStart, after.termStart) || !same(row.termEnd, after.termEnd) || row.memberId !== after.memberId) throw changedSince("The appointment");
      const { deleteAppointment, updateAppointment } = await import("./committee.js");
      if (plan.kind === "appointed") await deleteAppointment(actor, row.id);
      else {
        const before = plan.before as { termStart: string | null; termEnd: string | null };
        await updateAppointment(actor, row.id, { termStart: before.termStart, termEnd: before.termEnd });
      }
    },
  },
  end_committee_appointment: {
    before: async (_actor, args) => {
      const row = typeof args.appointment_id === "string" ? await appointmentOf(args.appointment_id) : null;
      if (!row) return null;
      // Who else holds the post: Undo is refused once that changes.
      const others = (await holdersOf(row.positionId)).filter((id) => id !== row.id);
      return { kind: "ended", positionId: row.positionId, memberId: row.memberId, displayName: row.displayName, termStart: row.termStart, termEnd: row.termEnd, others };
    },
    undo: async (actor, plan) => {
      const [post] = await db.select({ id: committeePositions.id }).from(committeePositions).where(eq(committeePositions.id, plan.positionId as string)).limit(1);
      if (!post) throw notFound("committee post");
      const memberId = plan.memberId as string;
      // An erased (or merged-away) person can't be appointed again.
      const [person] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
      if (!person) throw notFound("person");
      const [holds] = await db
        .select({ id: committeeAppointments.id })
        .from(committeeAppointments)
        .where(and(eq(committeeAppointments.positionId, post.id), eq(committeeAppointments.memberId, memberId)))
        .limit(1);
      if (holds) throw new ServiceError("invalid", "They hold that post again already, so there is nothing to undo.");
      const others = plan.others as string[] | undefined;
      if (others && JSON.stringify(await holdersOf(post.id)) !== JSON.stringify([...others].sort())) throw changedSince("Who holds the post");
      const { addAppointment } = await import("./committee.js");
      await addAppointment(actor, plan.positionId as string, {
        memberId,
        displayName: (plan.displayName as string | null) ?? null,
        termStart: (plan.termStart as string | null) ?? null,
        termEnd: (plan.termEnd as string | null) ?? null,
      });
    },
  },

  // Only what reaches a published article without Crossref: its printed pages, a
  // reference's kind, and its PDF (services/article-corrections.ts).
  change_article: {
    before: async (actor, args) => {
      const { assertArticleChange, onlyPages, onlyReference } = await import("./agent-journal-changes.js");
      if (onlyReference(args)) {
        const { row, reference } = await assertArticleChange(actor, args);
        const { kindWords } = await import("./article-corrections.js");
        const { id, before: was, after: now } = reference!;
        return { kind: "fields", id: row!.id, changes: [{ field: "reference_kind", from: kindWords(was.kind), to: kindWords(now) }], reference: { id, was, now } };
      }
      if (!onlyPages(args)) return null;
      const { row, pages } = await assertArticleChange(actor, args);
      if (!row || !pages) return null;
      const { before, after } = pages;
      return { kind: "fields", id: row.id, changes: [{ field: "first_page", from: before.firstPage, to: after.firstPage }, { field: "last_page", from: before.lastPage, to: after.lastPage }] };
    },
    undo: async (actor, plan) => {
      const { setArticlePages, setReferenceKind } = await import("./article-corrections.js");
      if (plan.reference) {
        const { id, was, now } = plan.reference as { id: string; was: import("./article-corrections.js").ReferenceKindWas; now: string };
        await setReferenceKind(actor, plan.id as string, id, was.kind, { expected: now, restore: was });
        return;
      }
      const side = (k: "from" | "to") => {
        const [first, last] = (plan.changes as FieldChange[]).map((c) => c[k] as number | null);
        return { firstPage: first ?? null, lastPage: last ?? null };
      };
      await setArticlePages(actor, plan.id as string, side("from"), { expected: side("to") });
    },
  },
  upload_journal_pdf: {
    before: async (_actor, args) => {
      if (args.as !== "article_pdf_only" || typeof args.article_id !== "string") return null;
      const pdf = await livePdf(args.article_id);
      return pdf ? { kind: "article_pdf", id: args.article_id, provenance: pdf.provenance } : null;
    },
    // What this call kept and stored, never whatever is newest by now.
    after: async (_actor, _args, out, plan) => {
      const done = out as { previous_version_id?: string; pdf_sha256?: string };
      return done.previous_version_id && done.pdf_sha256 ? { ...plan, revisionId: done.previous_version_id, now: done.pdf_sha256 } : null;
    },
    undo: async (actor, plan) => {
      if ((await livePdf(plan.id as string))?.hash !== plan.now) throw changedSince("The PDF");
      const { getRevisionGalley } = await import("./article-revisions.js");
      const old = await getRevisionGalley(actor, plan.revisionId as string, "pdf");
      if (!old) throw new ServiceError("invalid", "The previous PDF can't be read, so this can't be undone here.");
      const { replaceArticlePdf } = await import("./article-corrections.js");
      await replaceArticlePdf(actor, plan.id as string, old.bytes, { reason: "An agent's replacement undone", provenance: plan.provenance as "generated" | "uploaded", reviewed: true, expected: plan.now as string });
    },
  },

  // 🛑 A PAGE ALREADY ON THE SITE GETS ITS OLD WORDS BACK, never taken off:
  // unpublishing it would take its live pages under it off too
  // (services/site-pages.ts `unpublishPage`). Only a page the call put on the
  // site comes off again, and only while the live pages under it are the ones
  // the call put back with it: Undo never takes off a page put live on its own.
  publish_page: {
    before: async (_actor, args) => {
      if (typeof args.page_id !== "string") return null;
      const [row] = await db.select({ published: sitePages.published }).from(sitePages).where(eq(sitePages.id, args.page_id)).limit(1);
      if (!row) return null;
      const carried = row.published ? [] : (await db.select({ id: sitePages.id }).from(sitePages).where(eq(sitePages.unpublishedWithPageId, args.page_id))).map((r) => r.id);
      return { kind: "published", id: args.page_id, before: row.published ? parsePageContent(row.published) : null, carried };
    },
    after: async (_actor, _args, _out, plan) => {
      const done = await pageAfter(plan);
      // Live before and the same words now: nothing to put back.
      return plan.before !== null && JSON.stringify(parsePageContent(plan.before)) === done.after ? null : done;
    },
    undo: async (actor, plan) => {
      if (plan.before !== null) return putLiveBack(actor, plan);
      await assertPageAsLeft(plan);
      const { pagesUnderPage, unpublishPage } = await import("./site-pages.js");
      const carried = new Set((plan.carried as string[] | undefined) ?? []);
      if ((await pagesUnderPage(plan.id as string)).some((p) => p.published && !carried.has(p.id))) throw changedSince("A page under it on the site");
      await unpublishPage(actor, plan.id as string);
    },
  },
  change_live_page: {
    before: async (_actor, args) => {
      if (typeof args.page_id !== "string") return null;
      const [row] = await db.select({ published: sitePages.published }).from(sitePages).where(eq(sitePages.id, args.page_id)).limit(1);
      return row?.published ? { kind: "page_version", id: args.page_id, before: parsePageContent(row.published) } : null;
    },
    after: async (_actor, _args, _out, plan) => pageAfter(plan),
    undo: putLiveBack,
  },
};

/** A hash of the photo a person has now, of one kind; null when they have none.
 *  By its bytes: a photo replaced since keeps the same storage key. */
async function restorePhoto(actor: Actor, plan: UndoPlan, expect: "photo" | "none"): Promise<void> {
  const restore = plan.photo === "speaker" ? (await import("./speaker-photo.js")).restoreSpeakerPhoto : (await import("./members-photo.js")).restoreMemberPhoto;
  const r = await restore(actor, plan.id as string, plan.binId as string, expect);
  if (r === "changed") throw changedSince("The photo");
  if (r === "gone") throw new ServiceError("invalid", "The old photo is no longer in the bin, so this can't be undone.");
  if (r === "storage") throw new ServiceError("invalid", "The photo couldn't be restored. Try again.");
}

async function storedPhoto(memberId: string, kind: unknown): Promise<string | null> {
  const [m] = await db.select({ avatar: members.avatarPath, speaker: members.speakerPhotoPath }).from(members).where(eq(members.id, memberId)).limit(1);
  const key = kind === "speaker" ? m?.speaker : m?.avatar;
  if (!key) return null;
  const { getObject } = await import("./storage.js");
  const bytes = await getObject(key);
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}

/** An article's PDF now: where it came from, and a hash of its bytes. */
async function livePdf(articleId: string): Promise<{ provenance: string; hash: string } | null> {
  const [g] = await db.select({ fileKey: articleGalleys.fileKey, provenance: articleGalleys.provenance }).from(articleGalleys).where(and(eq(articleGalleys.articleId, articleId), eq(articleGalleys.format, "pdf"))).limit(1);
  const { getObject } = await import("./storage.js");
  const bytes = g ? await getObject(g.fileKey) : null;
  return g && bytes ? { provenance: g.provenance, hash: createHash("sha256").update(bytes).digest("hex") } : null;
}

async function eventFiles(eventId: string) {
  const [e] = await db.select({ attachments: events.attachments }).from(events).where(eq(events.id, eventId)).limit(1);
  return e?.attachments ?? [];
}

/** A tool's answer with the marks on typed text taken off again. */
function unmarked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarked);
  if (!value || typeof value !== "object") return value;
  if (UNTRUSTED in value) return (value as Record<string, unknown>)[UNTRUSTED];
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unmarked(v)]));
}

/** A membership status as the record names it. */
const statusWord = (s: unknown): string => (typeof s === "string" && s in STORED_STATUS_LABEL ? STORED_STATUS_LABEL[s as keyof typeof STORED_STATUS_LABEL] : "none");

/** What an Undo plan says changed, in a line, values included while it is kept. */
export function undoLine(plan: UndoPlan): string | null {
  switch (plan.kind) {
    case "fields":
      return (plan.changes as FieldChange[]).map((c) => `${fieldLabel(c.field)}: ${shown(c.from)} to ${shown(c.to)}`).join("; ");
    case "membership": {
      const b = plan.before as { status: string | null; renewal: string | null };
      const a = plan.after as typeof b;
      return [b.status !== a.status && `Status: ${statusWord(b.status)} to ${statusWord(a.status)}`, b.renewal !== a.renewal && `Renewal date: ${b.renewal ?? "none"} to ${a.renewal ?? "none"}`].filter(Boolean).join("; ");
    }
    case "tier":
      return `Tier: ${(plan.before as { name: string }).name} to ${(plan.after as { name: string }).name}`;
    case "term": {
      const b = plan.before as { termStart: string | null; termEnd: string | null };
      const a = plan.after as typeof b;
      return `Term: ${b.termStart ?? "open"} to ${b.termEnd ?? "open"}, now ${a.termStart ?? "open"} to ${a.termEnd ?? "open"}`;
    }
    case "photo":
      return plan.photo === "speaker" ? "Speaker photo added" : "Profile photo added";
    case "photo_replaced":
      return plan.photo === "speaker" ? "Speaker photo replaced" : "Profile photo replaced";
    case "photo_removed":
      return plan.photo === "speaker" ? "Speaker photo removed" : "Profile photo removed";
    case "event_picture":
      return `Picture: ${shown(plan.fromName)} to ${shown(plan.toName)}`;
    case "event_file":
      return `File added: ${shown(plan.name)}`;
    case "article_pdf":
      return "PDF replaced";
    case "campaign_image":
      return "Image added to the draft";
    case "campaign_block": {
      const part = (plan.was as { type: string }).type;
      return `${part === "imageText" ? "Image with text" : fieldLabel(part)} ${plan.action === "edit" ? "edited" : plan.action === "move" ? "moved" : "removed"}`;
    }
    default:
      return null;
  }
}

/** A value as one short phrase: long text cut, empty as "empty". */
function shown(v: unknown): string {
  if (Array.isArray(v)) return v.length === 0 ? "nobody" : shown(v.map((x: unknown) => (x as { name?: string } | null)?.name ?? "a person").join(", "));
  if (empty(v)) return "empty";
  if (typeof v === "boolean") return v ? "yes" : "no";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  const flat = s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `“${flat.slice(0, 57)}…”` : `“${flat}”`;
}
