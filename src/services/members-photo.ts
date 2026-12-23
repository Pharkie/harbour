import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { isListedInDirectory } from "./directory.js";
import { UUID_RE } from "../lib/ids.js";
import { members } from "../db/schema/index.js";
import { assertSection, isSelf, type Actor } from "./authz.js";
import { downscaleImage, type Downscaled } from "./image.js";
import { showsCommitteePhoto } from "./committee.js";
import { can } from "../lib/capabilities.js";
import { binnedPhoto, dropBinnedPhoto, photoChanged, swapPhoto } from "./photo-bin.js";

// ── Member photos (headshots for the public directory + admin) ───────────
//
// Staff uploads use members/<id>/avatar.<ext> in object storage. The active
// storage key is members.avatarPath. Upload/remove are staff actions (the admin record);
// serving is gated like the rest of the profile: public only when the member
// has opted into the directory, else staff or the member themself.

const PHOTO_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export const PHOTO_TYPES = Object.keys(PHOTO_EXT);
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // accept large originals; we shrink them

const PHOTO_REFUSALS: Record<string, string> = {
  not_found: "No such member",
  bad_type: `Use one of: ${PHOTO_TYPES.join(", ")}`,
  too_big: `Photo is over ${Math.round(MAX_PHOTO_BYTES / 1024 / 1024)}MB`,
  storage: "Storage write failed",
  storage_remove: "The photo could not be removed",
  no_file: "Choose a photo first",
  no_photo: "No photo to remove",
};

/**
 * What a refused photo upload or removal says, from its reason CODE: the admin
 * record reads it as JSON, and the account page from its redirect
 * (`?photo=too_big`).
 *
 * 🛑 THE ADDRESS CARRIES A CODE, NEVER THE SENTENCE. A page that prints text
 * from its own query string prints whatever the sender of a link put there,
 * in the Society's own alert. A code this does not know says "Upload failed".
 */
export function photoRefusal(reason: string | null): string {
  return reason && Object.hasOwn(PHOTO_REFUSALS, reason) ? PHOTO_REFUSALS[reason]! : "Upload failed";
}
export const MAX_PHOTO_WIDTH = 512; // a directory headshot; retina for the ~256px display

/** The member themself, or somebody who may WRITE people.
 *
 *  🛑 Not "any actor whose role is not `member`": roles are scoped, and
 *  `website_editor` and `journal_admin` hold `people: "none"`
 *  (lib/capabilities.ts). A photograph is part of the person's record and
 *  shows on the public directory, so replacing one is a people WRITE, and
 *  nothing weaker will do.
 *
 *  Self stays: members manage their own headshot from the account page, and
 *  they hold no section capability at all. */
function assertPhotoManager(actor: Actor, memberId: string): void {
  if (isSelf(actor, memberId)) return;
  assertSection(actor, "people", "write");
}

/** `binned`: the old photo's place in the bin (services/photo-bin.ts). */
export type PhotoUploadResult = { ok: true; binned: string | null } | { ok: false; reason: "not_found" | "bad_type" | "too_big" | "storage" | "has_photo" | "no_photo" };

/** Set or replace a member's headshot. Staff, or the member themself. The upload
 *  is downscaled to a directory-sized headshot (≤512px) and re-encoded (JPEG→JPEG,
 *  PNG/WebP→PNG) before storage, so we never serve a multi-megabyte phone photo. */
export async function uploadMemberPhoto(actor: Actor, memberId: string, bytes: Uint8Array, mime: string, opts: { onlyIfNone?: boolean; onlyIfSome?: boolean } = {}): Promise<PhotoUploadResult> {
  assertPhotoManager(actor, memberId);
  if (!PHOTO_EXT[mime]) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) return { ok: false, reason: "too_big" };
  if (!UUID_RE.test(memberId)) return { ok: false, reason: "not_found" };
  const person = and(eq(members.id, memberId), isNull(members.deletedAt));
  const [existing] = await db.select({ id: members.id }).from(members).where(person).limit(1);
  if (!existing) return { ok: false, reason: "not_found" };

  let down: Downscaled;
  try {
    down = await downscaleImage(bytes, mime, MAX_PHOTO_WIDTH);
  } catch {
    return { ok: false, reason: "bad_type" }; // unreadable / not a real image
  }
  return db.transaction<PhotoUploadResult>(async (tx) => {
    // The import can attach a portrait during decoding. Hold the row from the
    // current pointer read through replacement so the import cannot attach in between.
    const [current] = await tx.select({ path: members.avatarPath }).from(members).where(person).for("update");
    if (!current) return { ok: false, reason: "not_found" };
    // Asked under the lock: a photo saved since the caller looked is not replaced.
    if (opts.onlyIfNone && current.path) return { ok: false, reason: "has_photo" };
    if (opts.onlyIfSome && !current.path) return { ok: false, reason: "no_photo" };
    const r = await swapPhoto(tx, { actor, memberId, kind: "profile", current, next: down });
    return r === "storage" ? { ok: false, reason: "storage" } : { ok: true, binned: r.binned };
  });
}

/** Remove a member's headshot, into the bin. Staff, or the member themself. */
export async function removeMemberPhoto(actor: Actor, memberId: string, opts: { onBinned?: (binId: string) => void; unchangedSince?: string } = {}): Promise<"removed" | "none" | "storage" | "changed"> {
  assertPhotoManager(actor, memberId);
  if (!UUID_RE.test(memberId)) return "none";
  return db.transaction(async (tx) => {
    // The upload's lock, so a photo saved meanwhile is not left unnamed.
    const [current] = await tx.select({ path: members.avatarPath }).from(members).where(eq(members.id, memberId)).for("update");
    if (!current?.path) return "none" as const;
    if (opts.unchangedSince && (await photoChanged(tx, memberId, "profile", { since: opts.unchangedSince }))) return "changed" as const;
    const r = await swapPhoto(tx, { actor, memberId, kind: "profile", current, next: null });
    if (r === "storage") return "storage" as const;
    if (r.binned) opts.onBinned?.(r.binned);
    return "removed" as const;
  });
}

/** Put a binned headshot back (Undo), if nothing has changed since it was
 *  binned: `expect` is what that change left. What they have now goes to the bin. */
export async function restoreMemberPhoto(actor: Actor, memberId: string, binId: string, expect: "photo" | "none"): Promise<"restored" | "gone" | "changed" | "storage"> {
  assertPhotoManager(actor, memberId);
  if (!UUID_RE.test(memberId) || !UUID_RE.test(binId)) return "gone";
  return db.transaction(async (tx) => {
    const [current] = await tx.select({ path: members.avatarPath }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).for("update");
    if (!current) return "gone" as const;
    const binned = await binnedPhoto(tx, memberId, "profile", binId);
    if (!binned || binned === "storage") return binned ?? ("gone" as const);
    if (!current.path !== (expect === "none") || (await photoChanged(tx, memberId, "profile", { binId }))) return "changed" as const;
    if ((await swapPhoto(tx, { actor, memberId, kind: "profile", current, next: binned.next })) === "storage") return "storage" as const;
    // Left in the bin, it is both live and binned until the purge takes it.
    if (!(await dropBinnedPhoto(tx, binId, binned.key))) console.error(`[photo-bin] Restored, but the bin's copy would not delete: ${binned.key}`);
    return "restored" as const;
  });
}

/** Photo metadata for the serving endpoint, or null when there is no photo or
 *  the caller may not see it (not listed in the directory, not on the
 *  committee, not staff/self). */
export async function getMemberPhoto(actor: Actor, memberId: string): Promise<{ key: string; mime: string; public: boolean } | null> {
  if (!UUID_RE.test(memberId)) return null;
  const [m] = await db
    .select({ avatarPath: members.avatarPath })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m?.avatarPath) return null;
  // A photo is the first row of the matrix (name and email, photo), so it
  // needs `person.basic`, not merely a staff role: the Website editor sees
  // nothing about a person.
  const staffOrSelf = isSelf(actor, memberId) || can(actor, "person.basic", "read");
  // Public-facing = anyone can see it: the member is listed in the directory by
  // its own rule (opt-in alone is not enough: a lapsed member or a student keeps
  // the switch but is not listed), or it is on /committee because its owner holds
  // a post AND switched "Show my photo on the committee page" on. Staff/self
  // access does NOT make it public; it drives whether the response is safe to cache shared.
  let isPublic = await isListedInDirectory(memberId);
  if (!isPublic) isPublic = await showsCommitteePhoto(memberId);
  if (!isPublic && !staffOrSelf) return null;
  const ext = m.avatarPath.split(".").pop() ?? "";
  const mime = Object.entries(PHOTO_EXT).find(([, e]) => e === ext)?.[0] ?? "application/octet-stream";
  return { key: m.avatarPath, mime, public: isPublic };
}
