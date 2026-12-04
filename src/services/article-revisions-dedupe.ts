import { createHash } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleGalleys, articleRevisions } from "../db/schema/index.js";
import { revisionsOldestFirst, supersededKey, type GalleyFormat, type RevisionGalley } from "./article-revisions.js";
import { deleteObject, getObject } from "./storage.js";

/**
 * One-off: stop superseded copies that are byte-for-byte the article's current
 * file from costing space (scripts/ops/dedupe-superseded-galleys.ts).
 *
 * Every journal correction used to copy all of an article's galleys aside, PDF
 * included, whether or not the PDF changed. A revision whose copy equals the
 * live file is marked `unchanged` instead and its copy deleted; the bytes it
 * stands for are still held (the next newer revision's copy, or the live file),
 * so a restore gives the same bytes as before.
 *
 * A copy is only dropped when BOTH hold, checked by hash, newest revision first:
 * it equals the live file, and it equals what its entry would resolve to once
 * it is dropped (the next newer revision still holding a copy, else the live
 * file). A copy that differs from the live file is never touched.
 *
 * Run with no journal writes in flight (a correction run, an import). Writes
 * that do come through are safe regardless: storage.ts copies the live bytes
 * into the revision that relies on them before changing or deleting the file
 * (`preserveBeforeChange`); the live file is re-hashed just before each drop.
 */

export type DedupeResult = {
  articles: number;
  /** Revisions whose copy is dropped (or was, with `commit`). */
  copies: number;
  bytes: number;
  /** Copies that could not be read: left alone, and everything older with them. */
  unreadable: number;
  /** Dropped in the database but the file refused to go: re-run to finish. */
  failedDeletes: number;
  /** Files left behind by an earlier run's failed delete, removed now. */
  swept: number;
};

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export async function dedupeSupersededGalleys(opts: { commit: boolean; format?: GalleyFormat; log?: (line: string) => void }): Promise<DedupeResult> {
  const format = opts.format ?? "pdf";
  const out: DedupeResult = { articles: 0, copies: 0, bytes: 0, unreadable: 0, failedDeletes: 0, swept: 0 };
  const articleIds = (
    await db.execute<{ article_id: string }>(sql`select distinct article_id from article_revisions order by article_id`)
  ).map((r) => r.article_id);

  for (const articleId of articleIds) {
    const liveGalley = (
      await db.select({ fileKey: articleGalleys.fileKey, format: articleGalleys.format }).from(articleGalleys).where(eq(articleGalleys.articleId, articleId))
    ).find((g) => g.format === format);
    if (!liveGalley) continue;
    const liveBytes = await getObject(liveGalley.fileKey);
    if (!liveBytes) continue;
    const liveSha = sha(liveBytes);

    const revisions = (await revisionsOldestFirst(articleId)).reverse();
    // What the next newer revision's resolution would give: the live file to start.
    let nextSha: string | null = liveSha;
    let dropped = 0;
    for (const r of revisions) {
      const galleys = (r.galleys as RevisionGalley[]) ?? [];
      const entry = galleys.find((g) => g.format === format);
      if (!entry || entry.unchanged) continue;
      if (!entry.storage_key.includes("/superseded/")) continue; // never the live key
      const copy = await getObject(entry.storage_key);
      if (!copy) {
        out.unreadable++;
        nextSha = null;
        continue;
      }
      const copySha = sha(copy);
      if (copySha === liveSha && copySha === nextSha) {
        // Just before the drop: the live file may have changed since it was read.
        const again = opts.commit ? await getObject(liveGalley.fileKey) : liveBytes;
        if (!again || sha(again) !== liveSha) continue;
        out.copies++;
        out.bytes += copy.length;
        dropped++;
        if (opts.commit) {
          // The record first: a crash then leaves an orphan file, never a record
          // naming a file that is gone.
          const done = await db.transaction(async (tx) => {
            const [row] = await tx.select({ galleys: articleRevisions.galleys }).from(articleRevisions).where(eq(articleRevisions.id, r.id)).for("update");
            const now = ((row?.galleys as RevisionGalley[]) ?? []).map((g) => (g.format === format && !g.unchanged && g.storage_key === entry.storage_key ? { ...g, storage_key: "", unchanged: true } : g));
            await tx.update(articleRevisions).set({ galleys: now }).where(eq(articleRevisions.id, r.id));
            return true;
          });
          // `everywhere`: with R2 on, the box volume holds a mirror copy that the
          // nightly mirror never deletes, and that copy is what the backup tars.
          if (done && !(await deleteObject(entry.storage_key, { everywhere: true }))) out.failedDeletes++;
        }
      } else {
        nextSha = copySha;
      }
    }
    if (dropped) {
      out.articles++;
      opts.log?.(`${articleId}  ${dropped} ${format} ${dropped === 1 ? "copy" : "copies"}`);
    }
    // An entry marked `unchanged` holds no copy: a file still at its slot is the
    // leftover of a delete that failed after the record was written. Never the
    // live key (the slot is under superseded/).
    if (opts.commit) {
      for (const r of await revisionsOldestFirst(articleId)) {
        for (const g of (r.galleys as RevisionGalley[]) ?? []) {
          if (g.format !== format || !g.unchanged) continue;
          const slot = supersededKey(articleId, r.id, format, format === "jats" ? "xml" : format);
          if (!(await getObject(slot))) continue;
          // Under the row lock and re-checked, so a copy the storage guard is
          // just making for this entry is never swept.
          const removed = await db.transaction(async (tx) => {
            const [row] = await tx.select({ galleys: articleRevisions.galleys }).from(articleRevisions).where(eq(articleRevisions.id, r.id)).for("update");
            if (!((row?.galleys as RevisionGalley[]) ?? []).some((x) => x.format === format && x.unchanged)) return false;
            return deleteObject(slot, { everywhere: true });
          });
          if (removed) out.swept++;
        }
      }
    }
  }
  return out;
}
