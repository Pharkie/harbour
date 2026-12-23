import { randomUUID } from "node:crypto";

import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { members, siteFilesBin } from "../db/schema/index.js";
import type { Actor } from "./authz.js";
import { deleteObject, listKeys, putObject, readObject } from "./storage.js";

// A PERSON'S REPLACED OR REMOVED PHOTO GOES TO THE FILES BIN, for as long as a
// website file does (services/site-file-bin.ts `BIN_DAYS`), so a key's change
// can be undone. The bin row is marked by `row.photoOf`, which keeps it off the
// Files screen (no Website role sees a person's photo there). Its bytes move to
// `members/<id>/bin/`, which no route serves. Erasure deletes them at once
// (services/member-erase.ts), then sweeps the person's folder; the nightly
// purge empties the rest.
//
// Every change is made holding the person's row, so none can write after an
// erasure has deleted it, and every change of a photo they had bins a row:
// that is how Undo knows whether anything has changed since.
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
  /** The old bytes, once they are copied into the bin. */
  let kept: Uint8Array | null = null;
  const drop = async (key: string) => {
    if (!(await deleteObject(key, { everywhere: true }))) console.error(`[photo-bin] Rollback failed; stranded storage key: ${key}`);
  };
  if (old) {
    // Copied before anything is written: a new photo of the same type takes the same key.
    const read = await readObject(old);
    if (read.status === "unreadable") return "storage";
    if (read.status === "ok") {
      if (!(await putObject(binKey, read.bytes, mimeOf(old)))) return "storage";
      kept = read.bytes;
    }
  }
  const key = next ? `members/${memberId}/${COLUMNS[kind]}.${next.ext}` : null;
  if (next && !(await putObject(key!, next.bytes, next.contentType))) {
    if (kept) await drop(binKey);
    return "storage";
  }
  /** Storage as it was, for a change the database did not take. */
  const putBack = async () => {
    if (key && key !== old) await drop(key);
    // Written over: the old bytes go back, or the bin's copy is left as the only one.
    else if (key && kept && !(await putObject(key, kept, mimeOf(key)))) return void console.error(`[photo-bin] Rollback failed; the old photo is at: ${binKey}`);
    if (kept) await drop(binKey);
  };
  const stuck = new Error("the old photo would not delete");
  try {
    await tx.transaction(async (sp) => {
      if (kept) {
        await sp.insert(siteFilesBin).values({
          id: binId,
          row: { photoOf: memberId, kind, permissionBy: current.permissionBy ?? null, permissionAt: current.permissionAt?.toISOString() ?? null },
          title: TITLES[kind],
          storageKey: binKey,
          // The time of this change, not of its transaction's start, which may be before one it waited for.
          deletedAt: sql`clock_timestamp()`,
          deletedBy: o.actor?.id ? sql`(select id from members where id = ${o.actor.id})` : null,
          membersOnly: true,
          fileId: memberId,
        });
      }
      await sp
        .update(members)
        .set(
          kind === "profile"
            ? { avatarPath: key }
            : { speakerPhotoPath: key, speakerPhotoPermissionBy: next?.permissionBy ?? null, speakerPhotoPermissionAt: next?.permissionAt ?? null },
        )
        .where(eq(members.id, memberId));
      // Last, so a write that fails above leaves the old file where the record
      // names it. 🛑 One that will not delete is one the record must go on
      // naming, so an erasure can find it: the change fails.
      if (old && old !== key && !(await deleteObject(old, { everywhere: true }))) throw stuck;
    });
  } catch (e) {
    await putBack();
    if (e === stuck) return "storage";
    throw e;
  }
  return { binned: kept ? binId : null };
}

/** When a change was made, on the database's clock: `changedSince`'s `since`. */
export async function photoClock(): Promise<string> {
  const [row] = await db.execute<{ now: string }>(sql`select clock_timestamp()::text as now`);
  return row!.now;
}

/**
 * Has this person's photo of that kind changed since a moment, or since the
 * change that binned `binId`? Ask holding their row, so none can follow the answer.
 */
export async function photoChanged(tx: DbOrTx, memberId: string, kind: PhotoKind, mark: { since: string } | { binId: string }): Promise<boolean> {
  const from = "since" in mark ? sql`${mark.since}::timestamptz` : sql`(select deleted_at from site_files_bin where id = ${mark.binId})`;
  const [later] = await tx
    .select({ id: siteFilesBin.id })
    .from(siteFilesBin)
    .where(and(sql`${siteFilesBin.row} ->> 'photoOf' = ${memberId}`, sql`${siteFilesBin.row} ->> 'kind' = ${kind}`, gt(siteFilesBin.deletedAt, from)))
    .limit(1);
  return Boolean(later);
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
  // Who confirmed it may be gone since (erased). A permission with nobody named
  // is none, so the date goes with them.
  const [by] = permissionBy ? await tx.select({ id: members.id }).from(members).where(eq(members.id, permissionBy)).limit(1) : [];
  return {
    key: row.storageKey,
    next: { bytes: read.bytes, contentType: mimeOf(row.storageKey), ext: extOf(row.storageKey), permissionBy: by?.id ?? null, permissionAt: by && permissionAt ? new Date(permissionAt) : null },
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

/** A person's photos still in the bin, for their data export: named like the
 *  live ones, by path, with when each was replaced or removed. */
export async function binnedPhotosOf(memberId: string): Promise<{ kind: PhotoKind; path: string; replacedOrRemovedAt: string }[]> {
  const rows = await db.select().from(siteFilesBin).where(photosBinnedFor([memberId])).orderBy(siteFilesBin.deletedAt);
  return rows.map((r) => ({ kind: r.row.kind as PhotoKind, path: r.storageKey, replacedOrRemovedAt: r.deletedAt.toISOString() }));
}

/** For erasure: every binned photo of these records. */
export const photosBinnedFor = (memberIds: string[]): SQL => inArray(sql`${siteFilesBin.row} ->> 'photoOf'`, memberIds);

/**
 * After an erasure's rows are gone: whatever is still in each record's folder,
 * a file no row names included, and the bin rows of a change made while it ran.
 * Returns the records whose folder could not be listed or emptied. Their bin
 * rows stay, so the nightly purge tries those files again once they are
 * `BIN_DAYS` old. Never throws: the record is gone by now.
 */
export async function sweepErasedPhotos(memberIds: string[]): Promise<string[]> {
  const left: string[] = [];
  const emptied: string[] = [];
  for (const id of memberIds) {
    let clear = true;
    try {
      let keys: string[];
      try {
        keys = await listKeys(`members/${id}/`);
      } catch (e) {
        clear = false;
        console.error(`[photo-bin] Erasure could not list members/${id}/`, e);
        // The files the bin rows name can still go.
        keys = (await db.select({ key: siteFilesBin.storageKey }).from(siteFilesBin).where(photosBinnedFor([id]))).map((r) => r.key);
      }
      for (const key of keys) {
        if (await deleteObject(key, { everywhere: true })) continue;
        clear = false;
        console.error(`[photo-bin] Erasure left a file: ${key}`);
      }
    } catch (e) {
      clear = false;
      console.error(`[photo-bin] Erasure could not empty members/${id}/`, e);
    }
    (clear ? emptied : left).push(id);
  }
  try {
    if (emptied.length) await db.delete(siteFilesBin).where(photosBinnedFor(emptied));
  } catch (e) {
    // The files are gone; the nightly purge takes the rows.
    console.error("[photo-bin] Erasure could not remove its bin rows", e);
  }
  return left;
}
