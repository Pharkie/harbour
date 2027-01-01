import { and, asc, count, desc, eq, inArray, isNull, max, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { roleCan } from "../lib/capabilities.js";
import { canSeeRecording, isRecordingVisibility, RECORDING_LOCKED_AUDIENCE, RECORDING_LOCKED_AUDIENCE_BOOKED, recordingHost, type RecordingVisibility, type ViewerRights } from "../lib/recordings.js";
import { contributions, eventRecordings, eventRecordingTickets, events, eventTickets } from "../db/schema/index.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertRecordingAccess } from "./event-access.js";
import { isCurrentMember } from "./membership-check.js";
import { decryptExtensionSecret, encryptExtensionSecret } from "./secret-box.js";

// Recordings of an event, and who may watch them.
//
// 🛑 THE ACCESS FILTER IS THIS FILE'S WHOLE JOB, and it runs here — server-side,
// before a row becomes JSON or HTML. Nothing downstream filters: a page renders
// what it is handed, and it is never handed a recording the viewer may not
// watch. That includes the access note (the passcode), which travels only
// inside a row that has already passed the gate.

const MAX_LABEL = 200;
const MAX_URL = 2000;
const MAX_ACCESS_NOTE = 500;
/** Not a policy limit, a runaway one — a day event has sessions, not hundreds. */
const MAX_PER_EVENT = 100;

type RecordingRow = typeof eventRecordings.$inferSelect;

/** One recording, for staff: the note in plain text, and the visibility to
 *  edit. */
export type AdminRecording = {
  id: string;
  label: string;
  url: string;
  visibility: RecordingVisibility;
  accessNote: string;
  position: number;
};

/** One recording, for someone entitled to watch it. Holding one of these means
 *  the gate said yes; there is no "visible: false" variant to leak. */
export type VisibleRecording = {
  locked: false;
  id: string;
  label: string;
  url: string;
  /** Where the link goes ("vimeo.com"). Display only. */
  host: string | null;
  /** Passcode or instructions, or null when there are none. */
  accessNote: string | null;
};

/**
 * A members' recording the viewer may NOT watch, as a page is allowed to show
 * it: the organiser's title, and one line saying who it is for.
 *
 * 🛑 THE SHAPE IS THE GUARANTEE. `url`, `host` and `accessNote` do not exist
 * here, so `r.accessNote` on a locked row is a type error rather than an empty
 * string somebody later "fixes".
 */
export type LockedRecording = {
  locked: true;
  id: string;
  label: string;
  /** "Available to members" or "Available to people who booked". */
  audience: string;
  /** Who it is for: what the way in leads to. */
  for: "members" | "booked";
};

/** A recording as a page lists it — watchable, or shown and marked. */
export type ListedRecording = VisibleRecording | LockedRecording;

/** An event with the recordings THIS viewer may watch (never an empty list). */
export type RecordedEvent = {
  eventId: string;
  slug: string;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  category: string;
  recordings: VisibleRecording[];
};

// ── Establishing who is asking ───────────────────────────────────────────────

/**
 * The viewer's rights. `staff` is events:read, deliberately NOT `role !==
 * "member"`. `member` is `isCurrentMember`, the ONE shared definition
 * (services/membership-check.ts): a lapsed member is signed in and is not a
 * member for this purpose.
 */
export async function recordingRightsFor(actor: Actor): Promise<ViewerRights> {
  const staff = roleCan(actor, "events", "read");
  if (!actor?.id) return { staff, member: false };
  return { staff, member: await isCurrentMember(actor) };
}

// A stored note decrypts to plain text; an empty column is "no passcode".
const readNote = (stored: string | null): string | null => {
  if (!stored) return null;
  return decryptExtensionSecret(stored) || null;
};

/** Which of these events does this person hold a live place on, or a paid
 *  recording ticket for? A place is held by the person in it, or by whoever paid
 *  for it; a cancelled place (which also covers a refund) is not held. A bought
 *  recording (services/event-recording-sales.ts) opens the same recordings as a
 *  place, and counts only once its payment has settled. */
async function bookedEventIds(actor: Actor, eventIds: string[]): Promise<Set<string>> {
  if (!actor?.id || eventIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ eventId: eventTickets.eventId })
    .from(eventTickets)
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(and(inArray(eventTickets.eventId, eventIds), isNull(eventTickets.cancelledAt), or(eq(eventTickets.memberId, actor.id), eq(contributions.memberId, actor.id))));
  const bought = await db
    .select({ eventId: eventRecordingTickets.eventId })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(and(inArray(eventRecordingTickets.eventId, eventIds), eq(eventRecordingTickets.memberId, actor.id), eq(contributions.status, "succeeded")));
  return new Set([...rows, ...bought].map((r) => r.eventId));
}

const toVisible = (r: RecordingRow): VisibleRecording => ({
  locked: false,
  id: r.id,
  label: r.label,
  url: r.url,
  host: recordingHost(r.url),
  accessNote: readNote(r.accessNote),
});

// ── Reads: the gate ──────────────────────────────────────────────────────────

/** Which of one event's recordings may this viewer watch? */
async function watchGate(actor: Actor, eventId: string, rows: Pick<RecordingRow, "visibility">[]): Promise<(r: Pick<RecordingRow, "visibility">) => boolean> {
  const rights = await recordingRightsFor(actor);
  const booked = rows.some((r) => r.visibility === "booked") && !rights.staff ? (await bookedEventIds(actor, [eventId])).has(eventId) : false;
  return (r) => canSeeRecording(r.visibility, rights, booked);
}

/** Is there anything here this viewer may watch? Reads no passcode, so one that
 *  can't be decrypted fails its event's page and not a list of events. */
export async function canWatchAny(actor: Actor, eventId: string): Promise<boolean> {
  const rows = await db.select({ visibility: eventRecordings.visibility }).from(eventRecordings).where(eq(eventRecordings.eventId, eventId));
  return rows.some(await watchGate(actor, eventId, rows));
}

/**
 * The recordings of ONE event as this viewer may see them listed, in the
 * organiser's order — watchable ones in full, a members' one they may not watch
 * LOCKED: a `LockedRecording` holding a title and one line, and nothing
 * playable.
 */
export async function listRecordingsForViewer(actor: Actor, eventId: string): Promise<ListedRecording[]> {
  if (!UUID_RE.test(eventId)) return [];
  const rows = await db.select().from(eventRecordings).where(eq(eventRecordings.eventId, eventId)).orderBy(asc(eventRecordings.position), asc(eventRecordings.createdAt));
  if (rows.length === 0) return [];
  const mayWatch = await watchGate(actor, eventId, rows);
  return rows.map((r): ListedRecording => {
    if (mayWatch(r)) return toVisible(r);
    return r.visibility === "booked" ? { locked: true, id: r.id, label: r.label, audience: RECORDING_LOCKED_AUDIENCE_BOOKED, for: "booked" } : { locked: true, id: r.id, label: r.label, audience: RECORDING_LOCKED_AUDIENCE, for: "members" };
  });
}

/**
 * The whole archive this viewer may watch: every PUBLISHED event with at least
 * one recording they are entitled to, most recent first.
 *
 * Unpublished events are excluded whoever is asking — a draft is not part of
 * the public record, and staff have the event's own editor for those.
 *
 * No pagination: the Society has run a few events a month since 2019 and not all of
 * them are recorded, so this is tens of rows, not thousands. If it ever isn't,
 * this is the place to page it — not the page that renders it.
 */
export async function recordingArchive(actor: Actor): Promise<RecordedEvent[]> {
  const rows = await db
    .select({
      rec: eventRecordings,
      eventId: events.id,
      slug: events.slug,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      category: events.category,
    })
    .from(eventRecordings)
    .innerJoin(events, eq(events.id, eventRecordings.eventId))
    .where(eq(events.published, true))
    .orderBy(desc(events.startsAt), asc(eventRecordings.position), asc(eventRecordings.createdAt));
  if (rows.length === 0) return [];

  const rights = await recordingRightsFor(actor);
  const bookedFor = rights.staff ? new Set<string>() : await bookedEventIds(actor, [...new Set(rows.filter((r) => r.rec.visibility === "booked").map((r) => r.eventId))]);
  const out: RecordedEvent[] = [];
  for (const row of rows) {
    if (!canSeeRecording(row.rec.visibility, rights, bookedFor.has(row.eventId))) continue;
    const last = out[out.length - 1];
    if (last && last.eventId === row.eventId) last.recordings.push(toVisible(row.rec));
    else out.push({ eventId: row.eventId, slug: row.slug, title: row.title, startsAt: row.startsAt, endsAt: row.endsAt, category: row.category ?? "", recordings: [toVisible(row.rec)] });
  }
  return out;
}

/** How many recordings this viewer may watch — the count beside the Recordings
 *  tab. Built from `recordingArchive` rather than its own query, so the tab and
 *  the page it points at can never disagree about what is there. */
export async function visibleRecordingCount(actor: Actor): Promise<number> {
  const archive = await recordingArchive(actor);
  return archive.reduce((n, e) => n + e.recordings.length, 0);
}

// ── Admin ────────────────────────────────────────────────────────────────────

const toAdmin = (r: RecordingRow): AdminRecording => ({
  id: r.id,
  label: r.label,
  url: r.url,
  visibility: r.visibility,
  accessNote: readNote(r.accessNote) ?? "",
  position: r.position,
});

/** Every recording on an event, whatever its visibility. Events section. */
export async function listRecordingsForAdmin(actor: Actor, eventId: string): Promise<AdminRecording[]> {
  if (!UUID_RE.test(eventId)) return [];
  await assertEventAccess(actor, eventId, "read");
  const rows = await db.select().from(eventRecordings).where(eq(eventRecordings.eventId, eventId)).orderBy(asc(eventRecordings.position), asc(eventRecordings.createdAt));
  return rows.map(toAdmin);
}

export type RecordingInput = {
  label?: string;
  url?: string;
  visibility?: string;
  accessNote?: string;
};

/** A link we will put in front of a member. http(s) only — a `javascript:` or a
 *  root-relative path is not a recording, and the same rule guards event links. */
function cleanUrl(raw: string): string {
  const url = raw.trim().slice(0, MAX_URL);
  if (!/^https?:\/\//i.test(url)) throw new ServiceError("invalid", "A recording link must start with http:// or https://");
  return url;
}

const cleanLabel = (raw: string): string => raw.trim().slice(0, MAX_LABEL) || "Recording";

/** Encrypt the note, or clear it. An empty string means "no passcode" and is
 *  stored as NULL rather than as ciphertext of nothing. */
const storeNote = (raw: string): string | null => {
  const note = raw.trim().slice(0, MAX_ACCESS_NOTE);
  return note ? encryptExtensionSecret(note) : null;
};

/** One of the levels; members when none is given, the less open of them. */
function cleanVisibility(raw: string | undefined): RecordingVisibility {
  if (raw === undefined) return "members";
  if (!isRecordingVisibility(raw)) throw new ServiceError("invalid", `Unknown recording visibility “${raw}”.`);
  return raw;
}

/** Add a recording to an event, for members unless the organiser says anyone. */
export async function addRecording(actor: Actor, eventId: string, input: RecordingInput): Promise<AdminRecording> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Event not found");
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) throw new ServiceError("not_found", "Event not found");

  // Count + next position in one pass — the new row goes on the end of the
  // organiser's order.
  const [tally] = await db
    .select({ n: count(eventRecordings.id), top: max(eventRecordings.position) })
    .from(eventRecordings)
    .where(eq(eventRecordings.eventId, eventId));
  if (Number(tally?.n ?? 0) >= MAX_PER_EVENT) throw new ServiceError("invalid", `An event can hold ${MAX_PER_EVENT} recordings.`);

  const [row] = await db
    .insert(eventRecordings)
    .values({
      eventId,
      label: cleanLabel(input.label ?? ""),
      url: cleanUrl(input.url ?? ""),
      visibility: cleanVisibility(input.visibility),
      accessNote: storeNote(input.accessNote ?? ""),
      position: (tally?.top ?? -1) + 1,
    })
    .returning();
  return toAdmin(row!);
}

/** Edit one recording. Absent fields are left alone; an empty access note
 *  clears the stored passcode. */
export async function updateRecording(actor: Actor, recordingId: string, input: RecordingInput): Promise<AdminRecording> {
  if (!UUID_RE.test(recordingId)) throw new ServiceError("not_found", "Recording not found");
  await assertRecordingAccess(actor, recordingId, "write");
  const [existing] = await db.select().from(eventRecordings).where(eq(eventRecordings.id, recordingId)).limit(1);
  if (!existing) throw new ServiceError("not_found", "Recording not found");

  const patch: Partial<typeof eventRecordings.$inferInsert> = {};
  if (input.label !== undefined) patch.label = cleanLabel(input.label);
  if (input.url !== undefined) patch.url = cleanUrl(input.url);
  if (input.visibility !== undefined) patch.visibility = cleanVisibility(input.visibility);
  if (input.accessNote !== undefined) patch.accessNote = storeNote(input.accessNote);

  if (Object.keys(patch).length === 0) return toAdmin(existing);
  const [row] = await db.update(eventRecordings).set(patch).where(eq(eventRecordings.id, recordingId)).returning();
  return toAdmin(row!);
}

/** Remove a recording: its row goes. Harbour never held the video, only the link. */
export async function removeRecording(actor: Actor, recordingId: string): Promise<{ ok: boolean }> {
  if (!UUID_RE.test(recordingId)) return { ok: false };
  await assertRecordingAccess(actor, recordingId, "write");
  const deleted = await db.delete(eventRecordings).where(eq(eventRecordings.id, recordingId)).returning({ id: eventRecordings.id });
  return { ok: deleted.length > 0 };
}
