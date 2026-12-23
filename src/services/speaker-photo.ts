import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { eventPeople, events, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { can } from "../lib/capabilities.js";
import type { Actor } from "./authz.js";
import { assertEventAccess, assertEventsChange } from "./event-access.js";
import { ServiceError } from "./authz.js";
import { downscaleImage, type Downscaled } from "./image.js";
import { deleteObject, getObject, putObject } from "./storage.js";
import { recordAudit } from "./audit.js";
import { MAX_PHOTO_BYTES, PHOTO_TYPES } from "./members-photo.js";

// ── Speaker photos ───────────────────────────────────────────────────────
//
// The photograph an event bills a person with. It is the PERSON'S, uploaded
// once (from any event they are on) and reused at every event they speak at or
// host, and it is not the profile photo: `members.avatarPath` is for the
// directory and the committee page, and an event never shows it.
//
// 🛑 WHO MAY SEE IT. Public only while the person speaks at or hosts a
// PUBLISHED event: being billed there is what the upload was for. Otherwise
// staff who may read people, and nobody else.

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX_WIDTH = 640;

export type SpeakerPhotoResult = { ok: true } | { ok: false; reason: "not_found" | "bad_type" | "too_big" | "storage" | "no_profile_photo" | "no_permission" | "has_photo" };

/** Billed as a speaker or a host: the same test that makes the photo public. */
const billed = or(eq(eventPeople.isHost, true), eq(eventPeople.role, "speaker"), eq(eventPeople.role, "host"));

/**
 * 🛑 WHO MAY CHANGE IT. The photo is the person's, shown at every event they are
 * billed on, so changing it is changing every one of those pages: the actor
 * must be able to edit at least one event the person is billed on (an Events
 * admin any, a Conference organiser a conference). Not tied to an event they
 * may edit, a Conference organiser could replace the photo of somebody billed
 * only at an event they cannot touch, and any Events writer could put a photo
 * on anybody.
 */
export async function assertMayChangePhoto(actor: Actor, memberId: string): Promise<void> {
  assertEventsChange(actor);
  const rows = await db.select({ eventId: eventPeople.eventId }).from(eventPeople).where(and(eq(eventPeople.memberId, memberId), billed));
  for (const r of rows) {
    try {
      await assertEventAccess(actor, r.eventId, "write");
      return;
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
    }
  }
  throw new ServiceError("forbidden", "They are not billed on an event you can edit.");
}

/** Staff who write events (an Events admin, a Conference organiser), for a person billed on an event they may edit. */
export async function uploadSpeakerPhoto(actor: Actor, memberId: string, bytes: Uint8Array, mime: string, opts: { onlyIfNone?: boolean } = {}): Promise<SpeakerPhotoResult> {
  assertEventsChange(actor);
  if (!EXT[mime] || !PHOTO_TYPES.includes(mime)) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) return { ok: false, reason: "too_big" };
  if (!UUID_RE.test(memberId)) return { ok: false, reason: "not_found" };
  const person = and(eq(members.id, memberId), isNull(members.deletedAt));
  const [found] = await db.select({ id: members.id }).from(members).where(person).limit(1);
  if (!found) return { ok: false, reason: "not_found" };
  await assertMayChangePhoto(actor, memberId);
  let down: Downscaled;
  try {
    down = await downscaleImage(bytes, mime, MAX_WIDTH);
  } catch {
    return { ok: false, reason: "bad_type" };
  }
  const key = `members/${memberId}/speaker.${down.ext}`;
  // The row is held from the current pointer's read through its replacement, as
  // for a profile photo (services/members-photo.ts).
  return db.transaction<SpeakerPhotoResult>(async (tx) => {
    const [m] = await tx.select({ path: members.speakerPhotoPath }).from(members).where(person).for("update");
    if (!m) return { ok: false, reason: "not_found" };
    if (opts.onlyIfNone && m.path) return { ok: false, reason: "has_photo" };
    if (!(await putObject(key, down.bytes, down.contentType))) return { ok: false, reason: "storage" };
    // 🛑 An old object that will not delete is one no row names any more, which
    // an erasure cannot find: the column stays on it, the new object goes, and
    // the request fails.
    if (m.path && m.path !== key && !(await deleteObject(m.path, { everywhere: true }))) {
      if (!(await deleteObject(key, { everywhere: true }))) {
        console.error(`[speaker-photo] Rollback failed; stranded storage key: ${key}`);
      }
      return { ok: false, reason: "storage" };
    }
    await tx.update(members).set({ speakerPhotoPath: key, speakerPhotoPermissionBy: null, speakerPhotoPermissionAt: null }).where(eq(members.id, memberId));
    return { ok: true };
  });
}

/**
 * Bill the person with their own profile photo: a COPY of it becomes their
 * speaker photo, and who confirmed the person's permission, and when, is
 * recorded beside it.
 *
 * 🛑 ONLY ON A CONFIRMATION. The profile photo was given for the directory, so
 * using it on an event is a choice the organiser makes for the person, with
 * their permission; `permissionConfirmed` is that tick, and without it nothing
 * happens. A copy, not a pointer: the permission covered this photograph, so a
 * new profile photo later does not quietly appear on events.
 */
export async function copyProfileToSpeakerPhoto(actor: Actor, memberId: string, permissionConfirmed: boolean, eventId?: string | null): Promise<SpeakerPhotoResult> {
  assertEventsChange(actor);
  if (!UUID_RE.test(memberId)) return { ok: false, reason: "not_found" };
  if (!permissionConfirmed) return { ok: false, reason: "no_permission" };
  const person = and(eq(members.id, memberId), isNull(members.deletedAt));
  const [there] = await db.select({ id: members.id }).from(members).where(person).limit(1);
  if (!there) return { ok: false, reason: "not_found" };
  await assertMayChangePhoto(actor, memberId);
  // The upload's lock: what is copied and recorded as confirmed is what is
  // saved, never a photo another save put there meanwhile.
  const copied = await db.transaction<SpeakerPhotoResult>(async (tx) => {
    const [m] = await tx.select({ path: members.speakerPhotoPath, avatar: members.avatarPath }).from(members).where(person).for("update");
    if (!m) return { ok: false, reason: "not_found" };
    if (!m.avatar) return { ok: false, reason: "no_profile_photo" };
    const ext = m.avatar.split(".").pop() ?? "";
    const mime = Object.entries(EXT).find(([, e]) => e === ext)?.[0];
    const bytes = await getObject(m.avatar);
    if (!bytes || !mime) return { ok: false, reason: "storage" };
    const key = `members/${memberId}/speaker.${ext}`;
    if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
    if (m.path && m.path !== key && !(await deleteObject(m.path, { everywhere: true }))) {
      if (!(await deleteObject(key, { everywhere: true }))) {
        console.error(`[speaker-photo] Rollback failed; stranded storage key: ${key}`);
      }
      return { ok: false, reason: "storage" };
    }
    await tx.update(members).set({ speakerPhotoPath: key, speakerPhotoPermissionBy: actor?.id ?? null, speakerPhotoPermissionAt: new Date() }).where(eq(members.id, memberId));
    return { ok: true };
  });
  if (!copied.ok) return copied;
  // 🛑 The columns above hold only the LATEST confirmation (an upload or Initials
  // clears them), so the Activity line is the durable record: who confirmed, for
  // whom, and at which event.
  const [ev] = eventId && UUID_RE.test(eventId) ? await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1) : [];
  await recordAudit({ actor, action: "event.speaker_photo_from_profile", subjectId: memberId, subjectLabel: ev?.title ?? null, detail: { eventId: ev ? eventId : null, permissionConfirmed: true } });
  return { ok: true };
}

export async function removeSpeakerPhoto(actor: Actor, memberId: string): Promise<"removed" | "none" | "storage"> {
  assertEventsChange(actor);
  if (!UUID_RE.test(memberId)) return "none";
  const [had] = await db.select({ path: members.speakerPhotoPath }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!had?.path) return "none";
  await assertMayChangePhoto(actor, memberId);
  return db.transaction(async (tx) => {
    const [m] = await tx.select({ path: members.speakerPhotoPath }).from(members).where(eq(members.id, memberId)).for("update");
    if (!m?.path) return "none" as const;
    // A delete that fails leaves the column on the object, so erasure still finds it.
    if (!(await deleteObject(m.path, { everywhere: true }))) return "storage" as const;
    await tx.update(members).set({ speakerPhotoPath: null, speakerPhotoPermissionBy: null, speakerPhotoPermissionAt: null }).where(eq(members.id, memberId));
    return "removed" as const;
  });
}

/** The photo's storage key, mime and whether anyone may see it, or null. */
export async function getSpeakerPhoto(actor: Actor, memberId: string): Promise<{ key: string; mime: string; public: boolean } | null> {
  if (!UUID_RE.test(memberId)) return null;
  const [m] = await db.select({ path: members.speakerPhotoPath }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
  if (!m?.path) return null;
  const [onPublished] = await db
    .select({ id: eventPeople.id })
    .from(eventPeople)
    .innerJoin(events, eq(events.id, eventPeople.eventId))
    .where(and(eq(eventPeople.memberId, memberId), eq(events.published, true), or(eq(eventPeople.isHost, true), eq(eventPeople.role, "speaker"))))
    .limit(1);
  const isPublic = onPublished != null;
  if (!isPublic && !can(actor, "person.basic", "read")) return null;
  const ext = m.path.split(".").pop() ?? "";
  const mime = Object.entries(EXT).find(([, e]) => e === ext)?.[0] ?? "application/octet-stream";
  return { key: m.path, mime, public: isPublic };
}

/** The address a page shows the photo at. */
export const speakerPhotoUrl = (memberId: string, path: string | null): string | null => (path ? `/api/members/${memberId}/speaker-photo` : null);
