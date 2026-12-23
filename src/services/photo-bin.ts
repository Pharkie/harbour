import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { members, siteFilesBin } from "../db/schema/index.js";
import type { Actor } from "./authz.js";
import { deleteObject, putObject, readObject } from "./storage.js";

// A PERSON'S REPLACED OR REMOVED PHOTO GOES TO THE FILES BIN, for as long as a
// website file does (services/site-file-bin.ts `BIN_DAYS`), so a key's change
// can be undone. The bin row is marked by `row.photoOf`, which keeps it off the
// Files screen (no Website role sees a person's photo there). Its bytes move to
// `members/<id>/bin/`, which no route serves. Erasure deletes them at once
// (services/member-erase.ts); the nightly purge empties the rest.
//
// `fileId` holds the person's id too: a release that predates this reads the
// row as an earlier version of a file that is not there, and refuses to
// restore a photo into the public library.

export type PhotoKind = "profile" | "speaker";

const COLUMNS = { profile: "avatar", speaker: "speaker" } as const;
const TITLES = { profile: "Profile photo", speaker: "Speaker photo" } as const;
const MIMES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** A bin row that is a person's photo, not a website file. */
export const isPhotoRow: SQL<boolean> = sql<boolean>`(${siteFilesBin.row} ->> 'photoOf') is not null`;
export const isFileRow: SQL<boolean> = sql<boolean>`(${siteFilesBin.row} ->> 'photoOf') is null`;

export const extOf = (key: string): string => key.split(".").pop() ?? "";
export const mimeOf = (key: string): string => MIMES[extOf(key)] ?? "application/octet-stream";

/** A person's photo as their record holds it now. */
export type HeldPhoto = { path: string | null; permissionBy?: string | null; permissionAt?: Date | null };
export type NewPhoto = { bytes: Uint8Array; contentType: string; ext: string; permissionBy?: string | null; permissionAt?: Date | null };

/**
 * Put `next` (or nothing) where `current` is, the old file into the bin. The
 * caller holds the person's row (`for update`) and has passed its own gate.
 * A refusal from storage changes nothing. `binned` is the bin row's id, or
 * null where there was no old file to keep.
 */
export async function swapPhoto(tx: DbOrTx, o: { actor: Actor; memberId: string; kind: PhotoKind; current: HeldPhoto; next: NewPhoto | null }): Promise<{ binned: string | null } | "storage"> {
  const { memberId, kind, current, next } = o;
  const old = current.path;
  const binId = randomUUID();
  const binKey = old ? `members/${memberId}/bin/${binId}.${extOf(old)}` : "";
  let kept = false;
  const drop = async (key: string) => {
    if (!(await deleteObject(key, { everywhere: true }))) console.error(`[photo-bin] Rollback failed; stranded storage key: ${key}`);
  };
  if (old) {
    // Copied before anything is written: a new photo of the same type takes the same key.
    const read = await readObject(old);
    if (read.status === "unreadable") return "storage";
    if (read.status === "ok") {
      if (!(await putObject(binKey, read.bytes, mimeOf(old)))) return "storage";
      kept = true;
    }
  }
  const key = next ? `members/${memberId}/${COLUMNS[kind]}.${next.ext}` : null;
  if (next && !(await putObject(key!, next.bytes, next.contentType))) {
    if (kept) await drop(binKey);
    return "storage";
  }
  // 🛑 An old object that will not delete is one the record must go on naming,
  // so an erasure can find it: the new one goes, and the change fails.
  if (old && old !== key && !(await deleteObject(old, { everywhere: true }))) {
    if (key) await drop(key);
    if (kept) await drop(binKey);
    return "storage";
  }
  if (kept) {
    await tx.insert(siteFilesBin).values({
      id: binId,
      row: { photoOf: memberId, kind, permissionBy: current.permissionBy ?? null, permissionAt: current.permissionAt?.toISOString() ?? null },
      title: TITLES[kind],
      storageKey: binKey,
      deletedBy: o.actor?.id ? sql`(select id from members where id = ${o.actor.id})` : null,
      membersOnly: true,
      fileId: memberId,
    });
  }
  await tx
    .update(members)
    .set(
      kind === "profile"
        ? { avatarPath: key }
        : { speakerPhotoPath: key, speakerPhotoPermissionBy: next?.permissionBy ?? null, speakerPhotoPermissionAt: next?.permissionAt ?? null },
    )
    .where(eq(members.id, memberId));
  return { binned: kept ? binId : null };
}

/** A binned photo of this person, ready to go back, or null when it has gone. */
export async function binnedPhoto(tx: DbOrTx, memberId: string, kind: PhotoKind, binId: string): Promise<{ key: string; next: NewPhoto } | "storage" | null> {
  const [row] = await tx
    .select()
    .from(siteFilesBin)
    .where(and(eq(siteFilesBin.id, binId), sql`${siteFilesBin.row} ->> 'photoOf' = ${memberId}`, sql`${siteFilesBin.row} ->> 'kind' = ${kind}`))
    .for("update");
  if (!row) return null;
  const read = await readObject(row.storageKey);
  if (read.status !== "ok") return "storage";
  const { permissionBy, permissionAt } = row.row as { permissionBy?: string | null; permissionAt?: string | null };
  // Who confirmed it may be gone since (erased).
  const [by] = permissionBy ? await tx.select({ id: members.id }).from(members).where(eq(members.id, permissionBy)).limit(1) : [];
  return {
    key: row.storageKey,
    next: { bytes: read.bytes, contentType: mimeOf(row.storageKey), ext: extOf(row.storageKey), permissionBy: by?.id ?? null, permissionAt: permissionAt ? new Date(permissionAt) : null },
  };
}

/** A binned photo out of the bin for good. The row stays while its bytes will not delete. */
export async function dropBinnedPhoto(tx: DbOrTx, binId: string, key: string): Promise<boolean> {
  if (!(await deleteObject(key, { everywhere: true }))) return false;
  await tx.delete(siteFilesBin).where(eq(siteFilesBin.id, binId));
  return true;
}

export async function isInBin(memberId: string, binId: string): Promise<boolean> {
  const [row] = await db.select({ id: siteFilesBin.id }).from(siteFilesBin).where(and(eq(siteFilesBin.id, binId), sql`${siteFilesBin.row} ->> 'photoOf' = ${memberId}`)).limit(1);
  return Boolean(row);
}

/** For erasure: every binned photo of these records. */
export const photosBinnedFor = (memberIds: string[]): SQL => inArray(sql`${siteFilesBin.row} ->> 'photoOf'`, memberIds);
