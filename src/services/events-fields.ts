import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { bytesMatchMime } from "../lib/file-signatures.js";
import { events, type EventAttachment, type EventLink, type EventSpeaker } from "../db/schema/index.js";
import { type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { putObject } from "./storage.js";

// The event editor's links, attachments and speakers: cleaning what the editor
// sends, and storing and serving an event's files. Re-exported by
// `services/events.ts`.

const MAX_EVENT_LINKS = 10;
const MAX_EVENT_ATTACHMENTS = 10;
/** A bound on what the editor sends back, set where no Society event goes, because
 *  `cleanSpeakers` drops what is past it without saying so, and Add to speakers
 *  makes every accepted guest proposal a speaker. */
export const MAX_EVENT_SPEAKERS = 100;
/** A speaker's billing is a paragraph or two, not a CV. */
const MAX_SPEAKER_BIO = 2000;
export const MAX_EVENT_ATTACHMENT_BYTES = 15 * 1024 * 1024;
// PDFs and common document/image types committee documents come in.
const ATTACHMENT_EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
export const EVENT_ATTACHMENT_TYPES = Object.keys(ATTACHMENT_EXT);
const ATTACHMENT_MIME: Record<string, string> = Object.fromEntries(Object.entries(ATTACHMENT_EXT).map(([mime, ext]) => [ext, mime]));
const ATTACHMENT_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z]+)$/;

/**
 * The type an event attachment is served as, or null when the key is not one
 * this event's own upload could have made: `event-attachments/<eventId>/<uuid>.<ext>`
 * with an extension on the list. The type comes from that extension, never from
 * what an editor's save sends, so nothing can make a stored file serve as HTML;
 * and a key outside the event's own folder (another event's, `../journal/…`) is
 * neither kept on the list nor deleted when it leaves it.
 */
export function eventAttachmentMime(eventId: string, key: string): string | null {
  const prefix = `event-attachments/${eventId.toLowerCase()}/`;
  if (!key.startsWith(prefix)) return null;
  const m = ATTACHMENT_FILE_RE.exec(key.slice(prefix.length));
  return (m && ATTACHMENT_MIME[m[2]!]) ?? null;
}

/** Keep only well-formed links (text + an http(s) or root-relative URL), capped.
 *  Exported for unit testing; `updateEvent` feeds it what the editor sends back. */
export function cleanLinks(input: unknown): EventLink[] {
  if (!Array.isArray(input)) return [];
  const out: EventLink[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const text = String((raw as EventLink).text ?? "").trim().slice(0, 200);
    const url = String((raw as EventLink).url ?? "").trim().slice(0, 2000);
    if (!text || !url) continue;
    if (!/^(https?:\/\/|\/)/i.test(url)) continue; // no javascript:/mailto sneaking into a link list
    out.push({ text, url });
    if (out.length >= MAX_EVENT_LINKS) break;
  }
  return out;
}

/** Shape and cap the attachment list the editor sends back for one event. Only
 *  keys this event's upload made survive (`eventAttachmentMime`), and the type is
 *  the server's, from the key; a sent `mime` is ignored. */
export function cleanAttachments(input: unknown, eventId: string): EventAttachment[] {
  if (!Array.isArray(input)) return [];
  const out: EventAttachment[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const a = raw as EventAttachment;
    const key = String(a.key ?? "").trim();
    const mime = eventAttachmentMime(eventId, key);
    if (!mime || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name: String(a.name ?? "file").slice(0, 200), mime, size: Math.max(0, Math.floor(Number(a.size) || 0)) });
    if (out.length >= MAX_EVENT_ATTACHMENTS) break;
  }
  return out;
}

/**
 * Shape and cap the speaker list the editor sends back.
 *
 * A speaker needs a NAME and nothing else: a headshot with no bio is the whole
 * of what some events have, and a name with a bio and no picture is the rest.
 * A nameless row is a half-filled form, so it is dropped.
 *
 * The headshot is kept only if it looks like an id at all; whether it is a
 * picture the library actually holds is checked in `updateEvent`, which is the
 * only place with a database to ask.
 */
export function cleanSpeakers(input: unknown): EventSpeaker[] {
  if (!Array.isArray(input)) return [];
  const out: EventSpeaker[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as EventSpeaker;
    const name = String(s.name ?? "").trim().slice(0, 200);
    if (!name) continue;
    const imageId = String(s.imageId ?? "").trim();
    // The key only when there is an address, so an older speaker saved again
    // untouched stays exactly as it was stored.
    const email = String(s.email ?? "").trim().toLowerCase().slice(0, 254);
    // No `personId`: the editor sends it back, but the person is the address's
    // (`personForGuest`), never the request's.
    out.push({
      name,
      bio: String(s.bio ?? "").trim().slice(0, MAX_SPEAKER_BIO),
      imageId: UUID_RE.test(imageId) ? imageId : null,
      ...(email ? { email } : {}),
    });
    if (out.length >= MAX_EVENT_SPEAKERS) break;
  }
  return out;
}

// ── Event attachments (files) ────────────────────────────────────────────────

export type AttachmentUploadResult = { ok: true; attachment: EventAttachment } | { ok: false; reason: "not_found" | "bad_type" | "too_big" | "storage" };

/** Store a file against an event and return its metadata for the editor to add
 *  to the event's attachment list (saved on the next PATCH). Events write. */
export async function uploadEventAttachment(actor: Actor, eventId: string, bytes: Uint8Array, mime: string, filename: string): Promise<AttachmentUploadResult> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return { ok: false, reason: "not_found" };
  const ext = ATTACHMENT_EXT[mime];
  if (!ext || !bytesMatchMime(bytes, mime)) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_EVENT_ATTACHMENT_BYTES) return { ok: false, reason: "too_big" };
  const key = `event-attachments/${ev.id}/${randomUUID()}.${ext}`;
  if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
  return { ok: true, attachment: { key, name: filename.slice(0, 200) || `file.${ext}`, mime, size: bytes.length } };
}

/** Public-serve metadata for one of a published event's attachments, found by
 *  its file name on the event's own list. The type is the server's, from the
 *  key (`eventAttachmentMime`): the `mime` stored on the row is never what is
 *  served. */
export async function getEventAttachment(eventId: string, file: string): Promise<EventAttachment | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [row] = await db.select({ id: events.id, attachments: events.attachments }).from(events).where(and(eq(events.id, eventId), eq(events.published, true))).limit(1);
  if (!row) return null;
  const key = `event-attachments/${row.id}/${file}`;
  const att = (row.attachments ?? []).find((a) => a.key === key);
  const mime = att ? eventAttachmentMime(row.id, att.key) : null;
  return att && mime ? { ...att, mime } : null;
}
