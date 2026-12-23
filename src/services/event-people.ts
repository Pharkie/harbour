import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventPeople, events, members, siteFiles, type EventSpeaker } from "../db/schema/index.js";
import { type EventPersonRole } from "../lib/event-people.js";
import { UUID_RE } from "../lib/ids.js";
import { ServiceError } from "./authz.js";
import { listedInDirectory } from "./directory.js";
import { removeSpeakerPhoto, speakerPhotoUrl, uploadSpeakerPhoto } from "./speaker-photo.js";
import { imageUrl } from "./site-media.js";
import { getObject } from "./storage.js";
import type { Actor } from "./authz.js";
import { assertEventsChange } from "./event-access.js";
import { initialsFromName } from "../lib/avatar.js";
import { nameOf } from "../lib/member-name.js";

/** The circle's letters from the person's RECORD (title dropped), not the name an event shows. */
const initialsOfRecord = (r: { fullName: string | null; firstName: string | null; lastName: string | null }) => initialsFromName(nameOf(r));

// Everyone on an event's programme who is a person record: the members picked
// from People (a speaker or a host, billed by their record), and the guest
// speakers with an email (billed by their own name, paragraph and headshot,
// linked to the person their email found or made). A guest with no person
// stays free text in `events.speakers`, which holds nothing else.
//
// 🛑 THIS FILE DOES NOT IMPORT services/events.ts. It is imported BY it (the
// event read and the event save), and by services/event-proposals.ts ("Add to
// speakers"), so the arrow only ever points one way.
//
// 🛑 THE DIRECTORY LINK IS DECIDED HERE, ONCE, through `listedInDirectory` —
// the same predicate the public directory itself uses. A linked member is not
// automatically a public profile: they opt in, their tier has to include a
// listing, and their membership has to be live. Deciding it in the page instead
// would be a second copy of that rule, pointing at a 404 the day it drifted.

/** A linked member as a public page renders one: a name, and a profile path when
 *  the directory would actually show them. */
export type EventPersonView = {
  memberId: string;
  name: string;
  role: EventPersonRole;
  /** Listed under Speakers by their record (a guest speaker is listed by their
   *  own billing, from `eventGuests`). */
  speaks: boolean;
  /** On the event's Hosts list; `hostPosition` is its order. */
  hosts: boolean;
  hostPosition: number;
  /** `/find-a-therapist/<slug>`, or null when this member has no public profile. */
  href: string | null;
  /** The paragraph about them for this event; empty when none. */
  bio: string;
  /** Their speaker photo (never the profile photo), or null: initials in a circle. */
  photoUrl: string | null;
  /** The letters of the circle with no photo: the RECORD's first and last name,
   *  never a title or the name shown. */
  initials: string;
};

/** A linked member as the editor holds one — no directory lookup, because the
 *  picker is choosing from the whole membership, listed or not. */
export type EventPersonLink = { memberId: string; name: string; role: EventPersonRole };

/**
 * Not a policy limit, a runaway one: a conference has a platform, not a phone
 * book. The same as the guest speakers' (`MAX_EVENT_SPEAKERS`, services/events.ts).
 *
 * 🛑 REFUSED, NEVER TRUNCATED. "Add to speakers" on a proposal appends without
 * the editor, so a list can pass the limit there, and a truncating Details save
 * (which sends the whole list back) would drop the rest while reporting
 * success. Both ways in refuse a list over it, saying so.
 */
export const MAX_EVENT_PEOPLE = 100;
export const TOO_MANY_EVENT_PEOPLE = `An event can have at most ${MAX_EVENT_PEOPLE} members as speakers and hosts.`;

/** A member picked from People, as opposed to a guest speaker's row (one with
 *  a billed `name`, db/schema/events.ts). */
const isMemberLink = isNull(eventPeople.name);
/** The Speakers box's own rows: member links who speak. A host who also speaks
 *  is one of them as well (services/event-organisers.ts owns `is_host`). */
const isSpeakerLink = and(isNull(eventPeople.name), eq(eventPeople.role, "speaker"));
const isGuest = isNotNull(eventPeople.name);

/**
 * The linked people on one event, in the order the editor put them.
 *
 * One query. `listedInDirectory()` rides along as a column rather than as a
 * lookup per person, because a conference with eight linked speakers would
 * otherwise be nine reads on a page already doing pictures, tiers and a ticket
 * count.
 */
export async function eventPeopleFor(eventId: string): Promise<EventPersonView[]> {
  if (!UUID_RE.test(eventId)) return [];
  const rows = await db
    .select({
      memberId: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      slug: members.slug,
      speakerPhoto: members.speakerPhotoPath,
      shownName: eventPeople.shownName,
      speakerBio: members.speakerBio,
      role: eventPeople.role,
      billed: eventPeople.name,
      isHost: eventPeople.isHost,
      hostPosition: eventPeople.hostPosition,
      listed: sql<boolean>`(${listedInDirectory()})`,
    })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    // A guest speaker who hosts is on the Hosts list by the name they are billed under.
    .where(and(eq(eventPeople.eventId, eventId), or(isMemberLink, eq(eventPeople.isHost, true))))
    .orderBy(asc(eventPeople.position));
  return rows.map((r) => ({
      memberId: r.memberId,
      name: r.billed ?? (r.shownName?.trim() || nameOf(r)),
      role: r.role,
      speaks: r.role === "speaker" && r.billed == null,
      hosts: r.isHost || r.role === "host",
      hostPosition: r.hostPosition,
      href: r.listed && r.slug ? `/find-a-therapist/${r.slug}` : null,
      bio: r.billed == null ? (r.speakerBio ?? "") : "",
      photoUrl: speakerPhotoUrl(r.memberId, r.speakerPhoto),
      initials: initialsOfRecord(r),
  }));
}

/** The same links for the editor: who, and in what role. No directory test. */
export async function eventPeopleForEditor(eventId: string): Promise<EventPersonLink[]> {
  if (!UUID_RE.test(eventId)) return [];
  const rows = await db
    .select({ memberId: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, role: eventPeople.role })
    .from(eventPeople)
    .innerJoin(members, eq(members.id, eventPeople.memberId))
    .where(and(eq(eventPeople.eventId, eventId), isSpeakerLink))
    .orderBy(asc(eventPeople.position));
  return rows.map((r) => ({ memberId: r.memberId, name: nameOf(r), role: r.role }));
}

/**
 * Shape whatever arrived over the wire into links worth storing: real uuids, a
 * role from the enum, first mention wins on a repeat. Not capped: the length is
 * `setEventPeople`'s to refuse.
 *
 * Exported so the save path and its unit tests exercise the same function —
 * this is the only place the wire format is trusted or not.
 */
export function cleanEventPeople(input: unknown): EventPersonLink[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: EventPersonLink[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const memberId = (raw as { memberId?: unknown }).memberId;
    if (typeof memberId !== "string" || !UUID_RE.test(memberId) || seen.has(memberId)) continue;
    seen.add(memberId);
    // The Speakers box holds speakers only: hosts are the Hosts list.
    out.push({ memberId, name: "", role: "speaker" });
  }
  return out;
}

/** Who is on an event's programme and Hosts list, and its free-text guests, as
 *  one string: a key's publish compares it under the event's lock with the one
 *  its email check saw. */
export async function programmeMark(eventId: string, within?: Tx): Promise<string> {
  const reader = within ?? db;
  const people = await reader
    .select({ memberId: eventPeople.memberId, role: eventPeople.role, isHost: eventPeople.isHost, billed: eventPeople.name })
    .from(eventPeople)
    .where(eq(eventPeople.eventId, eventId))
    .orderBy(asc(eventPeople.memberId));
  const [e] = await reader.select({ speakers: events.speakers }).from(events).where(eq(events.id, eventId)).limit(1);
  return JSON.stringify([people, e?.speakers ?? []]);
}

/**
 * Replace an event's linked people with this list, in this order.
 *
 * 🛑 REPLACE, NOT MERGE, and in one transaction. The editor sends the whole list
 * the way it sends the whole speaker list, so a removal is an absence — merging
 * would make the × button do nothing. The delete and the insert have to be one
 * statement pair or a failed save leaves an event with nobody on it.
 *
 * 🛑 AN ID THAT IS NOT A LIVE MEMBER IS DROPPED, NOT REFUSED. The alternative is
 * losing a whole event's save because somebody was archived in another tab
 * between the picker loading and Save being pressed — the same trade
 * `updateEvent` makes for a headshot that has left the library.
 *
 * 🛑 A LIST OVER `MAX_EVENT_PEOPLE` IS REFUSED, whole (see there).
 *
 * Authorisation is the caller's: `updateEvent` and `addProposalToSpeakers`,
 * which each assert their gate before anything is read.
 */
export async function setEventPeople(eventId: string, wanted: EventPersonLink[], within?: Tx): Promise<void> {
  if (!UUID_RE.test(eventId)) return;
  if (wanted.length > MAX_EVENT_PEOPLE) throw new ServiceError("invalid", TOO_MANY_EVENT_PEOPLE);
  const ids = wanted.map((p) => p.memberId);
  const real =
    ids.length > 0
      ? new Set((await (within ?? db).select({ id: members.id }).from(members).where(and(inArray(members.id, ids), isNull(members.deletedAt)))).map((r) => r.id))
      : new Set<string>();
  const keep = wanted.filter((p) => real.has(p.memberId));
  const keepIds = keep.map((p) => p.memberId);
  const write = async (tx: Tx) => {
    // Taken off the Speakers box: a host stays a host who does not speak; anyone
    // else goes. The kept rows are updated, not re-made, so what a speaker told
    // us through their dietary link survives the save.
    const gone = keepIds.length > 0 ? and(eq(eventPeople.eventId, eventId), isSpeakerLink, notInArray(eventPeople.memberId, keepIds)) : and(eq(eventPeople.eventId, eventId), isSpeakerLink);
    await tx.delete(eventPeople).where(and(gone, eq(eventPeople.isHost, false)));
    await tx.update(eventPeople).set({ role: "host" }).where(gone);
    // A host who is added speaks as well (one row); a person with a guest row
    // keeps that row and its billing.
    if (keep.length > 0)
      await tx
        .insert(eventPeople)
        .values(keep.map((p, i) => ({ eventId, memberId: p.memberId, role: "speaker" as const, position: i })))
        .onConflictDoUpdate({
          target: [eventPeople.eventId, eventPeople.memberId],
          set: { role: "speaker", position: sql`excluded.position` },
          setWhere: isNull(eventPeople.name),
        });
  };
  await (within ? write(within) : db.transaction(write));
}

// 🛑 THE MEMBER'S SIDE OF THIS LINK HAS ONE READER: `memberEventActivity` in
// services/member-activity.ts, a single union that also carries the tickets and
// the organiser link. Do not add a second reader here.

/** The linked people on several events at once, for a list of cards. One query
 *  for the page, not one per card. */
export async function eventPeopleForMany(eventIds: string[]): Promise<Map<string, EventPersonView[]>> {
  const ids = eventIds.filter((id) => UUID_RE.test(id));
  const out = new Map<string, EventPersonView[]>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({
      eventId: eventPeople.eventId,
      memberId: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      slug: members.slug,
      shownName: eventPeople.shownName,
      role: eventPeople.role,
      listed: sql<boolean>`(${listedInDirectory()})`,
    })
    .from(eventPeople)
    .innerJoin(members, eq(members.id, eventPeople.memberId))
    // The cards bill the speakers: a host who does not speak is not named there.
    .where(and(inArray(eventPeople.eventId, ids), isSpeakerLink))
    .orderBy(asc(eventPeople.position));
  for (const r of rows) {
    const list = out.get(r.eventId) ?? [];
    list.push({ memberId: r.memberId, name: r.shownName?.trim() || nameOf(r), role: r.role, speaks: true, hosts: false, hostPosition: 0, href: r.listed && r.slug ? `/find-a-therapist/${r.slug}` : null, bio: "", photoUrl: null, initials: initialsOfRecord(r) });
    out.set(r.eventId, list);
  }
  return out;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * An event's guest speakers, in the editor's order: each one with a person
 * record (their row's billing, with the person's email and id), then the free
 * text, `events.speakers`. `stored` is that column as read with the event; an
 * entry in it with a `personId` is a guest the people list holds (the previous
 * release's save writes every guest there), so it is left out.
 */
export async function eventGuests(eventId: string, stored: readonly EventSpeaker[] | null): Promise<EventSpeaker[]> {
  const rows = UUID_RE.test(eventId)
    ? await db
        .select({ personId: eventPeople.memberId, name: eventPeople.name, bio: eventPeople.bio, imageId: eventPeople.imageId, email: members.email })
        .from(eventPeople)
        .innerJoin(members, eq(members.id, eventPeople.memberId))
        .where(and(eq(eventPeople.eventId, eventId), isGuest))
        .orderBy(asc(eventPeople.position))
    : [];
  return [
    ...rows.map((r) => ({ name: r.name ?? "", bio: r.bio ?? "", imageId: r.imageId, email: r.email, personId: r.personId })),
    ...(stored ?? []).filter((s) => !s.personId),
  ];
}

/** A guest speaker with a person, as `setEventGuests` writes one. */
export type GuestRow = { personId: string; name: string; bio: string; imageId: string | null };

/**
 * Replace an event's guest rows with these, in this order, inside the caller's
 * transaction. One person per list: the caller leaves a repeat unlinked.
 *
 * 🛑 THE GUEST'S BILLING WINS over the same person picked from People: that
 * member row becomes this guest row, so one person is one entry.
 */
export async function setEventGuests(tx: Tx, eventId: string, guests: readonly GuestRow[]): Promise<void> {
  // Taken off as a guest speaker: a host stays a host who does not speak, billed
  // by their record again; anyone else goes.
  const keepIds = guests.map((g) => g.personId);
  const gone = keepIds.length > 0 ? and(eq(eventPeople.eventId, eventId), isGuest, notInArray(eventPeople.memberId, keepIds)) : and(eq(eventPeople.eventId, eventId), isGuest);
  await tx.delete(eventPeople).where(and(gone, eq(eventPeople.isHost, false)));
  await tx.update(eventPeople).set({ role: "host", name: null, bio: null, imageId: null }).where(gone);
  if (guests.length === 0) return;
  // A host billed as a guest speaker keeps hosting (`is_host` is not touched).
  await tx
    .insert(eventPeople)
    .values(guests.map((g, i) => ({ eventId, memberId: g.personId, role: "speaker" as const, position: i, name: g.name, bio: g.bio, imageId: g.imageId })))
    .onConflictDoUpdate({
      target: [eventPeople.eventId, eventPeople.memberId],
      set: { role: "speaker", position: sql`excluded.position`, name: sql`excluded.name`, bio: sql`excluded.bio`, imageId: sql`excluded.image_id` },
    });
}

// ── The editor's cards: each speaker and host, as this event bills them ──────

/** One linked member as the editor's card holds them. `shownName` is this
 *  event's (empty: the record's name); `bio` is the person's own speaker
 *  paragraph, the same at every event, and an edit to it saves to them;
 *  `photoUrl` is their speaker photo, kept on the person. */
export type EventPersonCard = {
  memberId: string;
  recordName: string;
  shownName: string;
  bio: string;
  photoUrl: string | null;
  initials: string;
  /** Their profile photo, for the "use their profile photo" choice; null when
   *  they have none. Never shown on an event unless that choice is made. */
  profilePhotoUrl: string | null;
  /** Where the speaker photo came from: none (initials), a copy of the profile
   *  photo made on a permission confirmation, or an upload. */
  photoSource: "initials" | "profile" | "upload";
  /** For `profile`: who confirmed the person's permission, and when (ISO). */
  permissionBy: string | null;
  permissionAt: string | null;
  /** A just-picked person with no speaker photo: the headshot they had as a
   *  guest speaker at their latest past event (`pastGuestBilling`). */
  guestPhotoUrl?: string;
};
/** `bio` absent: the person's paragraph is left as it is. */
export type EventPersonCardInput = { memberId: string; shownName: string; bio?: string };

export const MAX_SHOWN_NAME = 200;
export const MAX_SPEAKER_BIO = 4000;

export async function eventPersonCardsForEditor(eventId: string): Promise<EventPersonCard[]> {
  if (!UUID_RE.test(eventId)) return [];
  const rows = await db
    .select({ ...cardColumns, shownName: eventPeople.shownName })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventPeople.eventId, eventId), isMemberLink))
    .orderBy(asc(eventPeople.position));
  return toCards(rows);
}

/**
 * The card for somebody just picked in the editor, before the event holds
 * them: their own paragraph and photos, with no name for this event yet. So a
 * new card starts from what the person already has, and Save never blanks a
 * paragraph another event gave them. What they have none of starts from their
 * latest past billing as a guest speaker. Null for nobody.
 */
export async function personCardFor(memberId: string): Promise<EventPersonCard | null> {
  if (!UUID_RE.test(memberId)) return null;
  const rows = await db.select(cardColumns).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
  const card = (await toCards(rows.map((r) => ({ ...r, shownName: null }))))[0];
  if (!card) return null;
  const past = await pastGuestBilling(memberId);
  return {
    ...card,
    bio: card.bio || (past?.bio ?? ""),
    ...(!card.photoUrl && past?.imageId ? { guestPhotoUrl: imageUrl(past.imageId) } : {}),
  };
}

/** The paragraph and headshot a person was billed with as a guest speaker at
 *  their most recent past event, or null where they never were. */
async function pastGuestBilling(memberId: string): Promise<{ bio: string; imageId: string | null } | null> {
  const [row] = await db
    .select({ bio: eventPeople.bio, imageId: eventPeople.imageId })
    .from(eventPeople)
    .innerJoin(events, eq(events.id, eventPeople.eventId))
    .where(and(eq(eventPeople.memberId, memberId), isGuest, eq(events.published, true), isNull(events.cancelledAt), sql`coalesce(${events.endsAt}, ${events.startsAt}) < now()`))
    .orderBy(desc(events.startsAt))
    .limit(1);
  return row ? { bio: (row.bio ?? "").trim().slice(0, MAX_SPEAKER_BIO), imageId: row.imageId } : null;
}

/** An agent names speakers by person only, so what the editor's card would have
 *  started from is written for those it has just added. Nothing they already
 *  have is replaced, and the past event's row is not touched. */
export async function fillFromPastGuest(actor: Actor, memberIds: readonly string[]): Promise<void> {
  assertEventsChange(actor);
  for (const id of memberIds) {
    const past = await pastGuestBilling(id);
    if (!past) continue;
    if (past.bio) await db.update(members).set({ speakerBio: past.bio }).where(and(eq(members.id, id), isNull(members.speakerBio)));
    if (!past.imageId) continue;
    const [file] = await db.select({ key: siteFiles.storageKey, mime: siteFiles.contentType }).from(siteFiles).where(eq(siteFiles.id, past.imageId)).limit(1);
    const bytes = file ? await getObject(file.key) : null;
    if (file && bytes) await uploadSpeakerPhoto(actor, id, bytes, file.mime, { onlyIfNone: true });
  }
}

/** What a `fillFromPastGuest` wrote on a person, as an agent's Undo keeps it:
 *  the paragraph, and the moment before a photo was given. */
export type PastGuestFill = { memberId: string; bio?: string; photoSince?: string };

/** Who among these has no speaker paragraph or no speaker photo: all a
 *  `fillFromPastGuest` can write. Asked before it runs. */
export async function speakerGaps(memberIds: readonly string[]): Promise<{ memberId: string; noBio: boolean; noPhoto: boolean }[]> {
  if (memberIds.length === 0) return [];
  const rows = await db.select({ id: members.id, bio: members.speakerBio, photo: members.speakerPhotoPath }).from(members).where(inArray(members.id, [...memberIds]));
  return rows.flatMap((r) => (r.bio === null || r.photo === null ? [{ memberId: r.id, noBio: r.bio === null, noPhoto: r.photo === null }] : []));
}

/** Take back what a fill wrote, leaving whatever has been changed since. The
 *  person must still be billed on an event the actor can edit, so this runs
 *  before they are taken off it. */
export async function takeBackPastGuestFill(actor: Actor, fill: PastGuestFill): Promise<void> {
  assertEventsChange(actor);
  // The photo first: it alone can fail, and then nothing has been written.
  if (fill.photoSince && (await removeSpeakerPhoto(actor, fill.memberId, { unchangedSince: fill.photoSince })) === "storage") {
    throw new ServiceError("invalid", "The photo couldn't be removed. Try again.");
  }
  if (fill.bio !== undefined) await db.update(members).set({ speakerBio: null }).where(and(eq(members.id, fill.memberId), eq(members.speakerBio, fill.bio)));
}

const cardColumns = {
  memberId: members.id,
  fullName: members.fullName,
  firstName: members.firstName,
  lastName: members.lastName,
  speakerPhoto: members.speakerPhotoPath,
  avatar: members.avatarPath,
  permissionBy: members.speakerPhotoPermissionBy,
  permissionAt: members.speakerPhotoPermissionAt,
  speakerBio: members.speakerBio,
};

type CardRow = {
  memberId: string;
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  speakerPhoto: string | null;
  avatar: string | null;
  permissionBy: string | null;
  permissionAt: Date | null;
  speakerBio: string | null;
  shownName: string | null;
};

async function toCards(rows: CardRow[]): Promise<EventPersonCard[]> {
  const confirmerIds = [...new Set(rows.flatMap((r) => (r.permissionBy ? [r.permissionBy] : [])))];
  const confirmers = confirmerIds.length
    ? new Map(
        (await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, confirmerIds))).map((c) => [c.id, nameOf(c)]),
      )
    : new Map<string, string>();
  return rows.map((r) => ({
    memberId: r.memberId,
    recordName: nameOf(r),
    shownName: r.shownName ?? "",
    bio: r.speakerBio ?? "",
    photoUrl: speakerPhotoUrl(r.memberId, r.speakerPhoto),
    initials: initialsOfRecord(r),
    profilePhotoUrl: r.avatar ? `/api/members/${r.memberId}/photo` : null,
    photoSource: !r.speakerPhoto ? "initials" : r.permissionAt ? "profile" : "upload",
    permissionBy: r.speakerPhoto && r.permissionBy ? (confirmers.get(r.permissionBy) ?? null) : null,
    permissionAt: r.speakerPhoto && r.permissionAt ? r.permissionAt.toISOString() : null,
  }));
}

/** Whatever arrived over the wire, as cards worth storing. */
export function cleanPersonCards(input: unknown): EventPersonCardInput[] {
  if (!Array.isArray(input)) return [];
  const out: EventPersonCardInput[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as { memberId?: unknown; shownName?: unknown; bio?: unknown };
    if (typeof r.memberId !== "string" || !UUID_RE.test(r.memberId)) continue;
    out.push({
      memberId: r.memberId,
      shownName: typeof r.shownName === "string" ? r.shownName.trim().replace(/\s+/g, " ").slice(0, MAX_SHOWN_NAME) : "",
      ...(typeof r.bio === "string" ? { bio: r.bio.trim().slice(0, MAX_SPEAKER_BIO) } : {}),
    });
  }
  return out;
}

/** Set how each linked member is billed on this event: the name for this event,
 *  and the person's own speaker paragraph (which every event shows). A card for
 *  somebody not on the event is ignored, so the paragraph of somebody the event
 *  does not bill cannot be changed through it; a guest speaker's own billing is
 *  not touched. Authorisation is the caller's (`updateEvent`). */
export async function setEventPersonCards(eventId: string, cards: EventPersonCardInput[], within?: Tx): Promise<void> {
  if (!UUID_RE.test(eventId) || cards.length === 0) return;
  const write = async (tx: Tx) => {
    for (const c of cards) {
      const done = await tx
        .update(eventPeople)
        .set({ shownName: c.shownName || null })
        .where(and(eq(eventPeople.eventId, eventId), eq(eventPeople.memberId, c.memberId), isMemberLink))
        .returning({ id: eventPeople.id });
      if (done.length > 0 && c.bio !== undefined) await tx.update(members).set({ speakerBio: c.bio || null }).where(eq(members.id, c.memberId));
    }
  };
  await (within ? write(within) : db.transaction(write));
}
