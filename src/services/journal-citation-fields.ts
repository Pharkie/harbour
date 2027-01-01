import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { type DbOrTx } from "../db/client.js";
import { citationFields, citations, journalArticles } from "../db/schema/index.js";
import { checkCitationFields, renderReference, type CitationFieldInput, type RenderFieldSpan } from "../lib/journal-references.js";

export type CitationMeta = {
  kind?: string | null;
  confidence?: number | null;
  placed?: boolean | null;
  source?: string | null;
  parserVersion?: string | null;
  parsedAt?: Date | null;
};

/**
 * Replace a reference's fields (and its kind, confidence and the rest). The
 * fields are checked first: each value must equal the raw text at its span
 * (Unicode code points) and every vocabulary must be known. Nothing is written
 * when anything is wrong, and the write is one transaction.
 *
 * A person's work is never overwritten by a parser or Crossref write: their
 * fields stay, an incoming field for a slot they hold is dropped, and their
 * kind, confidence and the rest are left as they are.
 */
export async function setCitationFields(exec: DbOrTx, citationId: string, fields: CitationFieldInput[], meta: CitationMeta = {}): Promise<void> {
  await exec.transaction(async (tx) => {
    const [row] = await tx.select({ rawText: citations.rawText, source: citations.source }).from(citations).where(eq(citations.id, citationId)).limit(1);
    if (!row) throw new Error(`No reference ${citationId}.`);
    const problems = checkCitationFields(row.rawText, fields, meta);
    if (problems.length) throw new Error(`Reference ${citationId}: ${problems.join("; ")}`);

    const personMeta = row.source === "person" && meta.source !== "person";
    const set = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined));
    if (!personMeta && Object.keys(set).length) await tx.update(citations).set(set).where(eq(citations.id, citationId));

    // Under a person's hand a non-person write replaces only non-person fields.
    const writingPerson = fields.some((f) => f.source === "person");
    const held = await tx.select({ field: citationFields.field, ordinal: citationFields.ordinal, source: citationFields.source }).from(citationFields).where(eq(citationFields.citationId, citationId));
    const personHeld = new Set(held.filter((h) => h.source === "person").map((h) => `${h.field}:${h.ordinal}`));
    await tx.delete(citationFields).where(and(eq(citationFields.citationId, citationId), writingPerson ? undefined : ne(citationFields.source, "person")));
    const toWrite = fields.filter((f) => f.source === "person" || !personHeld.has(`${f.field}:${f.ordinal ?? 0}`));
    if (toWrite.length) {
      await tx.insert(citationFields).values(
        toWrite.map((f) => ({
          citationId,
          field: f.field,
          ordinal: f.ordinal ?? 0,
          spanStart: f.spanStart,
          spanEnd: f.spanEnd,
          value: f.value,
          styled: f.styled ?? null,
          source: f.source,
          confidence: f.confidence ?? null,
        })),
      );
    }
  });
}

/**
 * Replace an article's references with `refs`, as the importer and the rebuild
 * both do, keeping what was stored about a reference whose raw text is unchanged
 * (found by its text, wherever it now sits): its kind, confidence, placed, source, parser version,
 * and its fields (the spans still hold, the text being the same). Same rule as
 * apply-article-references.ts for DOIs. Call inside a transaction.
 */
export async function replaceArticleCitations(exec: DbOrTx, articleId: string, refs: { position: number; raw: string; doi: string | null }[]): Promise<void> {
  await exec.transaction((tx) => replaceIn(tx, articleId, refs));
}

async function replaceIn(tx: DbOrTx, articleId: string, refs: { position: number; raw: string; doi: string | null }[]): Promise<void> {
  // A change of one reference's kind (services/article-corrections.ts) holds the
  // same lock: read before it, its kind would be lost here.
  await tx.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.id, articleId)).for("update");
  const old = await tx.select().from(citations).where(eq(citations.articleId, articleId)).orderBy(asc(citations.position));
  const oldFields = old.length
    ? await tx.select().from(citationFields).where(inArray(citationFields.citationId, old.map((o) => o.id)))
    : [];
  // Match on exact raw text (so inserting a reference does not shift the rest),
  // preferring the same position among identical texts, as mergeDois does.
  const byText = new Map<string, typeof old>();
  for (const o of old) byText.set(o.rawText, [...(byText.get(o.rawText) ?? []), o]);
  const claimed = new Set<string>();
  const keptFor = new Map<number, (typeof old)[number]>();
  for (const r of refs) {
    const pool = (byText.get(r.raw) ?? []).filter((o) => !claimed.has(o.id));
    const pick = pool.find((o) => o.position === r.position) ?? pool[0];
    if (pick) {
      claimed.add(pick.id);
      keptFor.set(r.position, pick);
    }
  }

  await tx.delete(citations).where(eq(citations.articleId, articleId));
  if (!refs.length) return;

  const inserted = await tx
    .insert(citations)
    .values(
      refs.map((r) => {
        const same = keptFor.get(r.position) ?? null;
        return {
          articleId,
          position: r.position,
          rawText: r.raw,
          doi: r.doi,
          kind: same?.kind ?? null,
          confidence: same?.confidence ?? null,
          placed: same?.placed ?? null,
          source: same?.source ?? null,
          parserVersion: same?.parserVersion ?? null,
          parsedAt: same?.parsedAt ?? null,
        };
      }),
    )
    .returning({ id: citations.id, position: citations.position, rawText: citations.rawText });

  const carried = inserted.flatMap((n) => {
    const kept = keptFor.get(n.position);
    if (!kept) return [];
    return oldFields
      .filter((f) => f.citationId === kept.id)
      .map((f) => ({ citationId: n.id, field: f.field, ordinal: f.ordinal, spanStart: f.spanStart, spanEnd: f.spanEnd, value: f.value, styled: f.styled, source: f.source, confidence: f.confidence }));
  });
  if (carried.length) await tx.insert(citationFields).values(carried);
}

export type ReadReference = {
  id: string;
  articleId: string;
  position: number;
  text: string;
  doi: string | null;
  kind: string | null;
  placed: boolean;
  /** HTML of the reference (docs/journal-references.md §3); the escaped raw text when not placed. */
  html: string;
  /** Raw text plus the quote marks the renderer added. */
  plain: string;
  fields: RenderFieldSpan[];
};

/** A reference as the article screen reads it. */
export const adminReference = (r: ReadReference) => ({ id: r.id, html: r.html, text: r.text, doi: r.doi, kind: r.kind });

/**
 * References with their fields and rendered form, in order. One article, or
 * (no id) every article, as the export reads them.
 */
export async function readReferences(exec: DbOrTx, articleId?: string): Promise<ReadReference[]> {
  const rows = await exec
    .select({ id: citations.id, articleId: citations.articleId, position: citations.position, rawText: citations.rawText, doi: citations.doi, kind: citations.kind, placed: citations.placed })
    .from(citations)
    .where(articleId ? eq(citations.articleId, articleId) : undefined)
    .orderBy(asc(citations.position));
  const fieldRows = rows.length
    ? await exec
        .select({ citationId: citationFields.citationId, field: citationFields.field, ordinal: citationFields.ordinal, spanStart: citationFields.spanStart, spanEnd: citationFields.spanEnd, value: citationFields.value, styled: citationFields.styled })
        .from(citationFields)
        .where(articleId ? inArray(citationFields.citationId, rows.map((r) => r.id)) : undefined)
    : [];
  const byCitation = new Map<string, RenderFieldSpan[]>();
  for (const f of fieldRows) byCitation.set(f.citationId, [...(byCitation.get(f.citationId) ?? []), f]);
  return rows.map((r) => {
    const fields = byCitation.get(r.id) ?? [];
    const rendered = renderReference(r.rawText, { kind: r.kind, placed: r.placed, fields });
    return { id: r.id, articleId: r.articleId, position: r.position, text: r.rawText, doi: r.doi, kind: r.kind, placed: Boolean(r.placed), html: rendered.html, plain: rendered.plain, fields };
  });
}
