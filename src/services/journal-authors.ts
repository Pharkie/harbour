import { and, asc, eq, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { otherPrintedNames } from "./article-byline.js";
import { articleAuthors, journalArticles, journalAuthorAliases, journalAuthors, journalIssues, members } from "../db/schema/index.js";
import { isDerivedAuthorKey, recomputeAuthorSourceRef } from "../lib/journal-authors.js";
import { nameOf } from "../lib/member-name.js";
import { normaliseOrcid, orcidError } from "../lib/orcid.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { viaApiKey } from "./api-key-guard.js";
import { issueName } from "../lib/issue-name.js";
import { UUID_RE } from "../lib/ids.js";

/**
 * The author register: rename, merge, delete. It replaces hand-written SQL
 * against prod (docs/journal-content-corrections.md, "Author name changes").
 *
 * Three rules, enforced here:
 *
 *  1. **A rename recomputes `source_ref`**, in the scheme the row was minted in
 *     (lib/journal-authors.ts). Forget it and the next import inserts a
 *     duplicate with `member_id` null and orphans the original.
 *  2. **The old key survives as an alias**, so a byline that still carries the
 *     old spelling upstream resolves onto this row rather than minting a
 *     stranger, whether or not anybody renames it upstream too.
 *  3. **`member_id` survives a rename and is not re-linked.**
 *     `linkAuthorsToMembers` only fills nulls, and the new name probably will
 *     not match the member record anyway.
 *
 * An author's MEMBER record is out of scope: a member record is an account,
 * not publication metadata.
 */

export type AdminAuthorRow = {
  id: string;
  name: string;
  affiliation: string | null;
  orcid: string | null;
  memberId: string | null;
  memberName: string | null;
  /** The identity key an importer looks this author up under. */
  sourceRef: string | null;
  articleCount: number;
  /** Old keys that now resolve here — renames and merges. */
  aliasCount: number;
};

export type AuthorArticle = { id: string; title: string; issueRef: string; published: string | null };

export type AdminAuthorFull = AdminAuthorRow & {
  articles: AuthorArticle[];
  aliases: { sourceRef: string; name: string }[];
  /** The other names their articles were printed under ("Also published as"). */
  printedNames: string[];
};

/** Every author, with what a rename or a merge has to know about each. */
export async function listAuthorsForAdmin(actor: Actor): Promise<AdminAuthorRow[]> {
  assertSection(actor, "journal", "read");
  const rows = await db
    .select({
      id: journalAuthors.id,
      name: journalAuthors.name,
      affiliation: journalAuthors.affiliation,
      orcid: journalAuthors.orcid,
      memberId: journalAuthors.memberId,
      memberFullName: members.fullName,
      memberFirst: members.firstName,
      memberLast: members.lastName,
      sourceRef: journalAuthors.sourceRef,
      articleCount: sql<number>`(select count(*)::int from ${articleAuthors} where ${articleAuthors.authorId} = ${journalAuthors.id})`,
      aliasCount: sql<number>`(select count(*)::int from ${journalAuthorAliases} where ${journalAuthorAliases.authorId} = ${journalAuthors.id})`,
    })
    .from(journalAuthors)
    .leftJoin(members, eq(members.id, journalAuthors.memberId))
    .orderBy(asc(journalAuthors.name));
  // Which authors are members is a fact about people the byline does not
  // publish, so an API key gets the author as published: no member link.
  const linked = !viaApiKey(actor);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    affiliation: r.affiliation,
    orcid: r.orcid,
    memberId: linked ? r.memberId : null,
    memberName: linked && r.memberId ? nameOf({ fullName: r.memberFullName, firstName: r.memberFirst, lastName: r.memberLast }) || null : null,
    sourceRef: r.sourceRef,
    articleCount: r.articleCount,
    aliasCount: r.aliasCount,
  }));
}

/** One author, with the articles a merge or a delete turns on. */
export async function getAuthorForAdmin(actor: Actor, id: string): Promise<AdminAuthorFull | null> {
  assertSection(actor, "journal", "read");
  if (!UUID_RE.test(id)) return null;
  const rows = await listAuthorsForAdmin(actor);
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  return { ...row, articles: await articlesOf(id), aliases: await aliasesOf(id), printedNames: await otherPrintedNames(id) };
}

/** Every article this author is on the byline of, newest issue first. */
async function articlesOf(authorId: string): Promise<AuthorArticle[]> {
  const rows = await db
    .select({
      id: journalArticles.id,
      title: journalArticles.title,
      volume: journalIssues.volume,
      number: journalIssues.number,
      publishedAt: journalArticles.publishedAt,
    })
    .from(articleAuthors)
    .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(eq(articleAuthors.authorId, authorId))
    .orderBy(asc(journalArticles.title));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    issueRef: issueName(r),
    published: r.publishedAt ? r.publishedAt.toISOString().slice(0, 10) : null,
  }));
}

async function aliasesOf(authorId: string): Promise<{ sourceRef: string; name: string }[]> {
  return db
    .select({ sourceRef: journalAuthorAliases.sourceRef, name: journalAuthorAliases.name })
    .from(journalAuthorAliases)
    .where(eq(journalAuthorAliases.authorId, authorId))
    .orderBy(asc(journalAuthorAliases.name));
}

export type AuthorPatch = { name?: string; affiliation?: string | null; orcid?: string | null };

/**
 * Edit an author. A changed name recomputes `source_ref` and leaves the old key
 * behind as an alias, both in the same transaction as the rename.
 */
export async function updateAuthor(actor: Actor, id: string, patch: AuthorPatch): Promise<AdminAuthorFull> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "That author doesn’t exist.");
  const [current] = await db.select().from(journalAuthors).where(eq(journalAuthors.id, id)).limit(1);
  if (!current) throw new ServiceError("not_found", "That author doesn’t exist.");

  const name = patch.name === undefined ? current.name : patch.name.trim();
  if (!name) throw new ServiceError("invalid", "An author needs a name.");
  const orcidRefused = patch.orcid === undefined ? null : orcidError(patch.orcid);
  if (orcidRefused) throw new ServiceError("invalid", orcidRefused);
  // Stored in the one form the deposit and the article page read: the https URL.
  const orcid = patch.orcid === undefined ? current.orcid : normaliseOrcid(patch.orcid);
  const affiliation = patch.affiliation === undefined ? current.affiliation : patch.affiliation?.trim() || null;

  const renamed = name !== current.name;
  const nextRef = renamed ? recomputeAuthorSourceRef(current.sourceRef, name) : current.sourceRef;

  if (renamed && nextRef !== null && nextRef !== current.sourceRef) {
    // Two live rows cannot hold one key: an import resolving it would have to
    // choose. Merging is the act that answers this, so the refusal names it.
    const [clash] = await db
      .select({ name: journalAuthors.name })
      .from(journalAuthors)
      .where(and(eq(journalAuthors.sourceRef, nextRef), ne(journalAuthors.id, id)))
      .limit(1);
    if (clash) throw new ServiceError("invalid", `${clash.name} already holds that name. Merge the two records instead.`);
    // 🛑 NOR AN ALIAS: the key a merge or an earlier rename left behind. It
    // sends that name's future bylines to the author who holds it; taking it
    // over would delete it below and quietly hand them to this row instead.
    // An alias of this same author is its own former name, and taking that
    // back is a rename.
    const [alias] = await db
      .select({ was: journalAuthorAliases.name, holder: journalAuthors.name })
      .from(journalAuthorAliases)
      .innerJoin(journalAuthors, eq(journalAuthors.id, journalAuthorAliases.authorId))
      .where(and(eq(journalAuthorAliases.sourceRef, nextRef), ne(journalAuthorAliases.authorId, id)))
      .limit(1);
    if (alias) throw new ServiceError("invalid", `${alias.holder} already holds the name ${alias.was}. Merge the two records instead.`);
  }

  await db.transaction(async (tx) => {
    if (renamed && current.sourceRef && nextRef && nextRef !== current.sourceRef) {
      await tx
        .insert(journalAuthorAliases)
        .values({ sourceRef: current.sourceRef, authorId: id, name: current.name })
        .onConflictDoUpdate({ target: journalAuthorAliases.sourceRef, set: { authorId: id, name: current.name } });
      // The only alias that can wear the new key is this author's own former
      // name (another author's is refused above). A live row's key beats an
      // alias, so it is dead weight the next reader would have to reason about.
      await tx.delete(journalAuthorAliases).where(eq(journalAuthorAliases.sourceRef, nextRef));
    }
    await tx.update(journalAuthors).set({ name, affiliation, orcid, sourceRef: nextRef }).where(eq(journalAuthors.id, id));
  });

  if (renamed) {
    const { recordAudit } = await import("./audit.js");
    await recordAudit({
      actor,
      action: "journal.author_renamed",
      // 🛑 `subjectLabel`, NEVER `subjectId`. `audit_log.subject_id` is a
      // FOREIGN KEY to `members` (db/schema/audit.ts) — an author id violates
      // it, and `recordAudit` swallows the error, so the record simply does not
      // appear. Every non-member audit names its subject in the label.
      subjectLabel: name,
      detail: { authorId: id, from: current.name, to: name, sourceRefFrom: current.sourceRef, sourceRefTo: nextRef },
    });
  }
  return (await getAuthorForAdmin(actor, id))!;
}

export type MergePlan = {
  from: { id: string; name: string; sourceRef: string | null };
  into: { id: string; name: string };
  /** Articles the merged-away author is on. Those already carrying the survivor
   *  are marked: the byline does not gain a second entry, the row just goes. */
  articles: (AuthorArticle & { alreadyOnSurvivor: boolean })[];
  /** Fields the survivor has none of and takes from the merged-away row. */
  adopts: string[];
};

/** What `mergeAuthors` would do, for the dialog to state before it happens. */
export async function planAuthorMerge(actor: Actor, fromId: string, intoId: string): Promise<MergePlan> {
  assertSection(actor, "journal", "read");
  const { from, into } = await pair(fromId, intoId);
  const [fromArticles, survivorArticleIds] = await Promise.all([
    articlesOf(fromId),
    db.select({ id: articleAuthors.articleId }).from(articleAuthors).where(eq(articleAuthors.authorId, intoId)),
  ]);
  const onSurvivor = new Set(survivorArticleIds.map((r) => r.id));
  return {
    from: { id: from.id, name: from.name, sourceRef: from.sourceRef },
    into: { id: into.id, name: into.name },
    articles: fromArticles.map((a) => ({ ...a, alreadyOnSurvivor: onSurvivor.has(a.id) })),
    adopts: adoptions(from, into).fields,
  };
}

type AuthorRow = typeof journalAuthors.$inferSelect;

/**
 * What the survivor takes from the row that goes: only where it has NOTHING.
 *
 * 🛑 NEVER OVERWRITE AN ORCID iD. The same rule the importer keeps: an iD an
 * author verified through ORCID's own sign-in outranks anything an editor
 * typed, and a merge is not evidence about which of two iDs is the person's.
 */
function adoptions(from: AuthorRow, into: AuthorRow): { patch: Partial<AuthorRow>; fields: string[] } {
  const patch: Partial<AuthorRow> = {};
  const fields: string[] = [];
  if (!into.affiliation && from.affiliation) {
    patch.affiliation = from.affiliation;
    fields.push("Affiliation");
  }
  if (!into.orcid && from.orcid) {
    patch.orcid = from.orcid;
    patch.orcidAuthenticated = from.orcidAuthenticated;
    patch.orcidVerifiedAt = from.orcidVerifiedAt;
    fields.push("ORCID iD");
  }
  if (!into.memberId && from.memberId) {
    patch.memberId = from.memberId;
    fields.push("Member link");
  }
  return { patch, fields };
}

async function pair(fromId: string, intoId: string): Promise<{ from: AuthorRow; into: AuthorRow }> {
  if (!UUID_RE.test(fromId) || !UUID_RE.test(intoId)) throw new ServiceError("not_found", "That author doesn’t exist.");
  if (fromId === intoId) throw new ServiceError("invalid", "Choose two different authors to merge.");
  const [from] = await db.select().from(journalAuthors).where(eq(journalAuthors.id, fromId)).limit(1);
  const [into] = await db.select().from(journalAuthors).where(eq(journalAuthors.id, intoId)).limit(1);
  if (!from || !into) throw new ServiceError("not_found", "That author doesn’t exist.");
  return { from, into };
}

export type MergeResult = {
  movedArticles: number;
  droppedDuplicateBylines: number;
  keys: string[];
  /** Moved bylines that took the merged-away author's name as their printed
   *  name (`keepPrintedNames`). */
  printedNamesKept: number;
};

export type MergeOptions = {
  /** A name change, not a correction: each moved byline with no printed name
   *  keeps the merged-away author's name as the name it was printed under.
   *  Off for a misspelling or a garbled name, which should not survive. */
  keepPrintedNames?: boolean;
};

/**
 * Merge `fromId` into `intoId`: the byline rows move, the survivor adopts what
 * it has none of, the merged-away keys resolve here from now on, and the row
 * goes.
 *
 * Irreversible — `article_authors` carries no history, so nothing puts the two
 * rows back apart.
 */
export async function mergeAuthors(actor: Actor, fromId: string, intoId: string, opts: MergeOptions = {}): Promise<MergeResult> {
  assertSection(actor, "journal", "write");
  const { from, into } = await pair(fromId, intoId);
  const { patch } = adoptions(from, into);
  const keys = [from.sourceRef, ...(await aliasesOf(fromId)).map((a) => a.sourceRef)].filter((k): k is string => Boolean(k));

  let movedArticles = 0;
  let droppedDuplicateBylines = 0;
  let printedNamesKept = 0;
  const keepName = opts.keepPrintedNames === true && from.name !== into.name;
  await db.transaction(async (tx) => {
    // 1. Where the survivor is ALREADY on the byline, the merged row is a
    //    duplicate of it: the primary key is (article_id, author_id), so it
    //    cannot move and must go. The survivor keeps its own position.
    const dropped = await tx
      .delete(articleAuthors)
      .where(
        and(
          eq(articleAuthors.authorId, fromId),
          sql`exists (select 1 from ${articleAuthors} s where s.article_id = ${articleAuthors.articleId} and s.author_id = ${intoId})`,
        ),
      )
      .returning({ articleId: articleAuthors.articleId });
    droppedDuplicateBylines = dropped.length;

    // 2. The rest move, keeping the position the merged-away author held, and
    //    with keepPrintedNames the name they were printed under (a byline that
    //    already records one keeps it).
    const moved = await tx
      .update(articleAuthors)
      .set(keepName ? { authorId: intoId, printedName: sql`coalesce(${articleAuthors.printedName}, ${from.name})` } : { authorId: intoId })
      .where(eq(articleAuthors.authorId, fromId))
      .returning({ articleId: articleAuthors.articleId, printedName: articleAuthors.printedName });
    movedArticles = moved.length;
    if (keepName) printedNamesKept = moved.filter((r) => r.printedName === from.name).length;

    // 3. The survivor takes only what it has none of.
    if (Object.keys(patch).length > 0) await tx.update(journalAuthors).set(patch).where(eq(journalAuthors.id, intoId));

    // 4. Every key that reached the merged-away row now reaches the survivor.
    //    Written BEFORE the delete, because the foreign key cascades.
    for (const key of keys) {
      await tx
        .insert(journalAuthorAliases)
        .values({ sourceRef: key, authorId: intoId, name: from.name })
        .onConflictDoUpdate({ target: journalAuthorAliases.sourceRef, set: { authorId: intoId, name: from.name } });
    }
    // The survivor's own key is a live row's key; an alias of it is noise.
    if (into.sourceRef) await tx.delete(journalAuthorAliases).where(eq(journalAuthorAliases.sourceRef, into.sourceRef));

    await tx.delete(journalAuthors).where(eq(journalAuthors.id, fromId));
  });

  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "journal.author_merged",
    subjectLabel: `${from.name} → ${into.name}`,
    detail: { survivorId: intoId, mergedId: fromId, mergedName: from.name, movedArticles, droppedDuplicateBylines, keys, keepPrintedNames: keepName },
  });
  return { movedArticles, droppedDuplicateBylines, keys, printedNamesKept };
}

/**
 * Delete an author who is on no byline.
 *
 * 🛑 ARTICLES ARE NOT A WARNING HERE, THEY ARE A REFUSAL. `article_authors`
 * cascades on `journal_authors`, so deleting an author with articles silently
 * takes them off their own bylines. An author with articles is merged, not
 * deleted — which is why the screen does not draw the control at all.
 */
export async function deleteAuthor(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "That author doesn’t exist.");
  const [row] = await db.select({ id: journalAuthors.id, name: journalAuthors.name }).from(journalAuthors).where(eq(journalAuthors.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "That author doesn’t exist.");
  const counted = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(articleAuthors)
    .where(eq(articleAuthors.authorId, id));
  const count = counted[0]?.count ?? 0;
  if (count > 0) throw new ServiceError("invalid", `${row.name} is on ${count} article${count === 1 ? "" : "s"}. Merge into another author instead.`);
  await db.delete(journalAuthors).where(eq(journalAuthors.id, id));
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "journal.author_deleted", subjectLabel: row.name, detail: { authorId: id } });
}

/**
 * The author a key reaches: the live row first, then the aliases a rename or a
 * merge left behind. The importer's resolution step
 * (`upsertJatsAuthors` in journal-import.ts) goes through here.
 */
export async function resolveAuthorKey(sourceRef: string): Promise<string | null> {
  const [live] = await db.select({ id: journalAuthors.id }).from(journalAuthors).where(eq(journalAuthors.sourceRef, sourceRef)).limit(1);
  if (live) return live.id;
  const [alias] = await db
    .select({ id: journalAuthorAliases.authorId })
    .from(journalAuthorAliases)
    .where(eq(journalAuthorAliases.sourceRef, sourceRef))
    .limit(1);
  return alias?.id ?? null;
}

export { isDerivedAuthorKey };
