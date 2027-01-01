import { createHash } from "node:crypto";

import { and, asc, desc, eq } from "drizzle-orm";

import { db, tryDatabaseSessionLock } from "../db/client.js";
import { articleGalleys, articleRevisions, journalArticles, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { deleteObject, getObject, putObject, readObject } from "./storage.js";
import { nameOf } from "../lib/member-name.js";

/**
 * Keeping what an article WAS, when a rebuild from a corrected PDF replaces it.
 *
 * Rebuilding regenerates the text, the JATS and the HTML together, so the three
 * cannot describe different versions of the same article. That makes a rebuild
 * destructive, and a journal of record cannot have a destructive edit with no
 * way back.
 *
 * 🛑 THE HARD PART IS THE FILES, NOT THE ROW. A galley's storage key is fixed per
 * article — `journal/<articleId>/<format>.<ext>` in services/galleys.ts — so a
 * rebuild writing to the same key destroys the bytes the revision is supposed to
 * preserve. Every superseded file is therefore COPIED to an archival key first,
 * and the live key is only overwritten afterwards. The live key never changes.
 */

export type RevisionGalley = {
  format: string;
  /** The archival copy. Empty for an `unchanged` entry: there is no copy, and a
   *  cleanup by this key must never be able to reach the live file. Read the
   *  bytes through `revisionGalleyKey`. */
  storage_key: string;
  size_bytes: number | null;
  label: string | null;
  /** True when the edit that created this revision left this format's bytes as
   *  they were, so no copy was made. The bytes are those of the next newer
   *  revision that holds a copy of the format, or the live file when none does. */
  unchanged?: boolean;
};

export type GalleyFormat = "pdf" | "jats" | "html";

export type ArticleRevision = {
  id: string;
  articleId: string;
  title: string | null;
  reason: string | null;
  supersededByLabel: string | null;
  supersededAt: Date;
  galleys: RevisionGalley[];
};

/** Where a superseded file is parked. Never the live key. */
export function supersededKey(articleId: string, revisionId: string, format: string, ext: string): string {
  return `journal/${articleId}/superseded/${revisionId}/${format}.${ext}`;
}

const EXT: Record<string, string> = { pdf: "pdf", jats: "xml", html: "html" };

/**
 * Copy the article's current galleys and body aside, and record why.
 *
 * `changing` names the formats whose bytes the caller is about to replace with
 * different bytes. Only those are copied; a format left out is recorded as
 * `unchanged` and its bytes stay where they are (a text correction that leaves
 * the PDF alone no longer copies a megabyte-sized PDF each time). Omitted, every
 * format is copied. Naming a format that does not in fact change only costs a
 * copy; leaving out one that does would lose the old bytes, so a caller names a
 * format unchanged only after comparing the bytes.
 *
 * Returns the revision id. The caller writes the NEW content afterwards, so that
 * a failure to preserve the old version stops the rebuild before anything is
 * overwritten. A caller whose write can fail passes it as `write`, which answers
 * nothing when it stored, or why not: `takeBack` only when the live file is
 * known to be the old one still, and then nothing is recorded. Otherwise the
 * version is kept, and the Activity entry says the replacement was only tried.
 *
 * 🛑 A COPY THAT FAILS MUST STOP THE REBUILD. `putObject` returns false rather
 * than throwing when the backend refuses, so its result is checked. Losing the
 * only copy of the superseded text is exactly the outcome this table exists to
 * prevent, and it would be silent.
 */
export async function supersedeArticle(
  actor: Actor,
  articleId: string,
  opts: {
    reason: string | null;
    changing?: readonly GalleyFormat[];
    action?: "journal.article.superseded" | "journal.article.pdf_replaced";
    write?: () => Promise<{ message: string; takeBack: boolean } | null>;
  },
): Promise<string> {
  assertSection(actor, "journal", "write");

  const [article] = await db.select().from(journalArticles).where(eq(journalArticles.id, articleId)).limit(1);
  if (!article) throw new ServiceError("not_found", "No such article.");

  const live = await db.select().from(articleGalleys).where(eq(articleGalleys.articleId, articleId));

  // Galleys are archived BEFORE the revision row exists, so a failed copy
  // ("Nothing has been changed") leaves no revision claiming what the error
  // denies. The id is minted up front because the storage key carries it.
  const revisionId = crypto.randomUUID();
  const archived: RevisionGalley[] = [];
  for (const g of live) {
    if (opts.changing && !(opts.changing as readonly string[]).includes(g.format)) {
      archived.push({ format: g.format, storage_key: "", size_bytes: g.sizeBytes, label: g.label, unchanged: true });
      continue;
    }
    const bytes = await getObject(g.fileKey);
    if (!bytes) {
      // The row says there is a file and the store disagrees. Say so rather than
      // recording a revision that points at nothing.
      throw new ServiceError(
        "invalid",
        `The current ${g.format.toUpperCase()} galley is missing from storage (${g.fileKey}), so the existing version cannot be kept. Nothing has been changed.`,
      );
    }
    const key = supersededKey(articleId, revisionId, g.format, EXT[g.format] ?? "bin");
    const ok = await putObject(key, bytes, g.mime);
    if (!ok) {
      throw new ServiceError(
        "invalid",
        `Could not archive the current ${g.format.toUpperCase()} galley, so the rebuild has been stopped. Nothing has been changed.`,
      );
    }
    archived.push({ format: g.format, storage_key: key, size_bytes: g.sizeBytes, label: g.label });
  }

  const [revision] = await db
    .insert(articleRevisions)
    .values({
      id: revisionId,
      articleId,
      title: article.title,
      bodyHtml: article.bodyHtml,
      galleys: archived,
      reason: opts.reason,
      supersededByLabel: await actorLabel(actor),
    })
    .returning();

  const refused = await opts.write?.();
  if (refused?.takeBack) {
    await db.delete(articleRevisions).where(eq(articleRevisions.id, revisionId));
    for (const g of archived) if (g.storage_key) await deleteObject(g.storage_key);
    throw new ServiceError("invalid", refused.message);
  }

  await recordAudit({
    actor,
    action: refused ? "journal.article.pdf_unconfirmed" : (opts.action ?? "journal.article.superseded"),
    subjectLabel: article.title,
    detail: { articleId, revisionId: revision!.id, galleys: archived.length, reason: opts.reason },
  });

  if (refused) throw new ServiceError("invalid", refused.message);
  return revision!.id;
}

/** The article's live PDF as a sha256, or null where it has none to read. */
export async function livePdfHash(articleId: string): Promise<string | null> {
  const [g] = await db.select({ fileKey: articleGalleys.fileKey }).from(articleGalleys).where(and(eq(articleGalleys.articleId, articleId), eq(articleGalleys.format, "pdf"))).limit(1);
  const bytes = g ? await getObject(g.fileKey) : null;
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}

/**
 * Run a write of an article's PDF: one at a time for an article, and only over
 * the file `expected` names, else `changed` is the refusal. Two at once would
 * each keep the same earlier file, and the first one's new PDF would be lost.
 *
 * A session lock on its own connection, tried and never waited for: the work
 * inside takes pool connections while it waits on storage.
 */
export async function overArticlePdf<T>(articleId: string, expected: string | null, changed: string, run: () => Promise<T>): Promise<T> {
  const locked = await tryDatabaseSessionLock(`article-pdf:${articleId}`, async () => {
    if ((await livePdfHash(articleId)) !== expected) throw new ServiceError("invalid", changed);
    return run();
  });
  if (!locked.ran) throw new ServiceError("invalid", changed);
  return locked.value;
}

/** Every superseded version of one article, newest first. */
export async function listArticleRevisions(actor: Actor, articleId: string): Promise<ArticleRevision[]> {
  assertSection(actor, "journal", "read");
  const rows = await db
    .select()
    .from(articleRevisions)
    .where(eq(articleRevisions.articleId, articleId))
    .orderBy(desc(articleRevisions.supersededAt));
  return rows.map((r) => ({
    id: r.id,
    articleId: r.articleId,
    title: r.title,
    reason: r.reason,
    supersededByLabel: r.supersededByLabel,
    supersededAt: r.supersededAt,
    galleys: (r.galleys as RevisionGalley[]) ?? [],
  }));
}

/** An article's revisions in the order the edits happened. Resolution of an
 *  `unchanged` entry and the one-off dedupe both walk this, so they agree. */
export async function revisionsOldestFirst(articleId: string): Promise<{ id: string; galleys: unknown }[]> {
  return db
    .select({ id: articleRevisions.id, galleys: articleRevisions.galleys })
    .from(articleRevisions)
    .where(eq(articleRevisions.articleId, articleId))
    .orderBy(asc(articleRevisions.createdAt), asc(articleRevisions.supersededAt), asc(articleRevisions.id));
}

/**
 * Where the bytes of one revision's format are. A revision with its own copy
 * answers with it. One marked `unchanged` has none: its bytes are those the
 * article held after that edit, which are the next newer revision's copy of the
 * format, or the live file when no newer revision holds one (an `unchanged`
 * newer revision passes the question on).
 */
export async function revisionGalleyKey(revisionId: string, format: string): Promise<string | null> {
  const [row] = await db.select().from(articleRevisions).where(eq(articleRevisions.id, revisionId)).limit(1);
  if (!row) return null;
  const own = ((row.galleys as RevisionGalley[]) ?? []).find((x) => x.format === format);
  if (!own) return null;
  if (!own.unchanged) return own.storage_key;
  const after = await revisionsOldestFirst(row.articleId);
  const from = after.findIndex((r) => r.id === revisionId);
  for (const r of after.slice(from + 1)) {
    const g = ((r.galleys as RevisionGalley[]) ?? []).find((x) => x.format === format);
    if (g && !g.unchanged) return g.storage_key;
  }
  const [live] = await db
    .select({ fileKey: articleGalleys.fileKey })
    .from(articleGalleys)
    .where(and(eq(articleGalleys.articleId, row.articleId), eq(articleGalleys.format, format as GalleyFormat)))
    .limit(1);
  return live?.fileKey ?? null;
}

/**
 * Called by storage.ts before a live journal galley is overwritten (`incoming`
 * is the new bytes) or deleted (null). If the newest revision holding an entry
 * for the format is `unchanged`, its bytes are the live file about to go: copy
 * them into that revision's own slot first, then clear `unchanged`. Copy first,
 * then the record, so a crash leaves a spare copy and never a record without
 * bytes. Returns false when the copy could not be made; the write is refused.
 * Writing identical bytes changes nothing and needs no copy.
 */
export async function preserveBeforeChange(key: string, incoming: Uint8Array | null): Promise<boolean> {
  const m = /^journal\/([0-9a-f-]{36})\/(pdf|jats|html)\.(?:pdf|xml|html)$/.exec(key);
  if (!m) return true;
  const [, articleId, format] = m as unknown as [string, string, GalleyFormat];
  try {
    const revisions = await revisionsOldestFirst(articleId);
    for (const r of [...revisions].reverse()) {
      const entry = ((r.galleys as RevisionGalley[]) ?? []).find((g) => g.format === format);
      if (!entry) continue;
      if (!entry.unchanged) return true; // a newer copy holds the bytes already
      // Under the revision's row lock, re-checked: two writers racing for the
      // same galley cannot copy the first one's new bytes over its old copy.
      const slot = supersededKey(articleId, r.id, format, EXT[format] ?? "bin");
      return await db.transaction(async (tx) => {
        const [row] = await tx.select({ galleys: articleRevisions.galleys }).from(articleRevisions).where(eq(articleRevisions.id, r.id)).for("update");
        const galleys = (row?.galleys as RevisionGalley[]) ?? [];
        if (!galleys.some((g) => g.format === format && g.unchanged)) return true; // another writer kept it
        const read = await readObject(key);
        if (read.status === "absent") return true; // nothing there to lose
        if (read.status === "unreadable") {
          console.error(`[article-revisions] the live ${format} of ${articleId} could not be read, so it was not changed`);
          return false;
        }
        if (incoming && Buffer.from(incoming).equals(Buffer.from(read.bytes))) return true;
        if (!(await putObject(slot, read.bytes, "application/octet-stream"))) return false;
        const next = galleys.map((g) => {
          if (g.format !== format) return g;
          const { unchanged: _gone, ...rest } = g;
          return { ...rest, storage_key: slot };
        });
        await tx.update(articleRevisions).set({ galleys: next }).where(eq(articleRevisions.id, r.id));
        return true;
      });
    }
    return true;
  } catch (e) {
    console.error(`[article-revisions] could not keep the old ${format} of ${articleId}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** One superseded file, for download. Staff only — it is not public history. */
export async function getRevisionGalley(
  actor: Actor,
  revisionId: string,
  format: string,
): Promise<{ bytes: Uint8Array; filename: string } | null> {
  assertSection(actor, "journal", "read");
  const key = await revisionGalleyKey(revisionId, format);
  if (!key) return null;
  const bytes = await getObject(key);
  if (!bytes) return null;
  return { bytes, filename: `${format}.${EXT[format] ?? "bin"}` };
}

/** Who to name on a revision — a NAME, not a uuid; same pattern as the page
 *  version history in site-pages.ts. Null actor (a script) is "System". */
async function actorLabel(actor: Actor): Promise<string> {
  if (!actor?.id) return actor?.role ? `System (${actor.role})` : "System";
  const [who] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!who) return "A deleted account";
  return nameOf(who) || who.email;
}
