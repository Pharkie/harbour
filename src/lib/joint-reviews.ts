// The printed joint book reviews: reviews of two or more books, which the OJS
// import held as one item per book. Each is ONE item now: the first in print
// is kept and the others are retired. The list is the Society's own data
// (`src/site/joint-reviews.ts`); the rest of this file is the logic over it.
// `scripts/ops/retire-joint-reviews.ts` does the data change; this list is
// what keeps a retired address working afterwards (lib/redirects.ts), keeps
// its slug from being taken again (journalSlugTaken) and credits its OJS-era
// readership to the kept review (articleIdsByOjsSubmission).
//
// Pure and client-safe (its one import is plain data). A retired item's DOI is
// aliased to the kept DOI at Crossref.

import { JOINT_REVIEWS } from "../site/joint-reviews.js";

export type JointReviewItem = { doi: string; ojsId: number; slug: string; book: string };

export type JointReview = {
  /** Harbour's issue label, "volume.number". */
  issue: string;
  /** The printed range of the whole review. 34.1's first group is 193–196:
   *  the next review starts on p. 196 and Harbour held 197 for the kept item. */
  pages: [number, number];
  /** The kept item's last page as Harbour held it, where that was wrong. */
  keptLastPageWas?: number;
  kept: JointReviewItem;
  retired: JointReviewItem[];
  /** The kept item's title afterwards: `Book Review: A / B`, the 2.1 Rogers shape. */
  title: string;
  /** Its reviewed-work fields afterwards, joined with " / ". Books from
   *  different years carry the year in the publisher and leave `year` empty. */
  reviewedWork: { title: string; authors: string; publisher: string; year: number | null };
  /** Wording in the kept body that differs from print, corrected to print
   *  (the maintainer's ruling: print is the authority, except a correct spelling online
   *  is kept where print's word is not a word). Each `before` is the body's
   *  HTML exactly as Harbour holds it and must occur exactly once, or the run
   *  is refused. the import pipeline's merge applies the same list. */
  corrections?: readonly BodyCorrection[];
};

export type BodyCorrection = { before: string; after: string };

export { JOINT_REVIEWS };

const KEPT_BY_RETIRED_SLUG = new Map(JOINT_REVIEWS.flatMap((g) => g.retired.map((r) => [r.slug, g.kept.slug] as const)));

/** Each retired OJS submission id → the kept item's OJS submission id. Readership
 *  credits a retired id's OJS-era days to the kept review through it, and it is
 *  the list that fills the OJS-address redirects' retired map after cut-over. */
export const KEPT_OJS_BY_RETIRED_OJS: ReadonlyMap<number, number> = new Map(
  JOINT_REVIEWS.flatMap((g) => g.retired.map((r) => [r.ojsId, g.kept.ojsId] as const)),
);

/** True when a journal slug belonged to a retired item: nothing may take it again. */
export function isRetiredArticleSlug(slug: string): boolean {
  return KEPT_BY_RETIRED_SLUG.has(slug);
}

/** Where a retired item's Harbour address goes: the kept review's page. Null for any other path. */
export function retiredArticleRedirect(path: string): string | null {
  const harbour = path.match(/^\/journal\/([^/]+)$/);
  const kept = harbour ? KEPT_BY_RETIRED_SLUG.get(harbour[1]!) : undefined;
  return kept ? `/journal/${kept}` : null;
}

// ── Run-on bodies ────────────────────────────────────────────────────────────
// Seven kept bodies run on into the review printed after them: the next
// review's header line and opening paragraphs sit under the reviewer's
// signature. The retire script cuts them; the import pipeline's merge makes the
// same cut by the same rule, so the source galley and Harbour agree.

const MIN_PARA = 60;

/** Text reduced to lower-case letters and digits, tags and entities dropped. */
export function normaliseText(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&[#\w]+;/g, " ")
    .toLowerCase()
    .replace(/[^0-9a-z]+/g, "");
}

/** The normalised text of each paragraph long enough to identify it. */
export function longParagraphs(markup: string): string[] {
  return [...markup.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => normaliseText(m[1]!)).filter((t) => t.length >= MIN_PARA);
}

/**
 * Cut a body that runs on into the next item: before the first block that is
 * the next item's header line (it names the next item's title) or one of the
 * next item's own paragraphs. A blockquote open at that point is cut whole.
 * `removed` is null when the body does not run on.
 */
export function trimRunOn(body: string, next: { title: string; bodyHtml: string } | null): { body: string; removed: string | null } {
  if (!next) return { body, removed: null };
  const nextText = normaliseText(next.bodyHtml);
  const title = normaliseText(next.title.replace(/^Book Review:\s*/i, ""));
  let cut: number | null = null;
  for (const m of body.matchAll(/<(p|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = normaliseText(m[2]!);
    if ((title.length >= 12 && t.includes(title.slice(0, 40)) && t.length < 400) || (t.length >= MIN_PARA && nextText.includes(t))) {
      cut = m.index!;
      break;
    }
  }
  if (cut === null) return { body, removed: null };
  const open = outermostOpenBlockquote(body.slice(0, cut));
  if (open !== null) cut = open;
  return { body: body.slice(0, cut).trimEnd(), removed: body.slice(cut) };
}

/** Where the outermost blockquote still open at the end of `markup` starts, or null. */
export function outermostOpenBlockquote(markup: string): number | null {
  let depth = 0;
  let start: number | null = null;
  for (const m of markup.matchAll(/<(\/?)blockquote\b/gi)) {
    if (m[1]) depth = Math.max(0, depth - 1);
    else if (depth++ === 0) start = m.index!;
  }
  return depth > 0 ? start : null;
}

/** Why a run-on cut cannot stand: it left no paragraph of the review, or took most of it. */
export function cutRefusals(before: string, cut: { body: string; removed: string | null }): string[] {
  if (cut.removed === null) return [];
  const why: string[] = [];
  if (longParagraphs(cut.body).length === 0) why.push("would lose every paragraph to the run-on cut");
  if (cut.removed.length > before.length / 2) why.push(`would lose ${cut.removed.length} of its ${before.length} characters to the run-on cut, more than half`);
  return why;
}

/** The body with each correction applied; `refused` names any whose `before` is not there exactly once. */
export function applyCorrections(body: string, corrections: readonly BodyCorrection[] | undefined): { body: string; applied: number; refused: string[] } {
  let out = body;
  const refused: string[] = [];
  for (const c of corrections ?? []) {
    const n = out.split(c.before).length - 1;
    if (n !== 1) {
      refused.push(`has "${c.before.slice(0, 50)}" ${n} times, not once`);
      continue;
    }
    out = out.replace(c.before, () => c.after);
  }
  return { body: out, applied: (corrections?.length ?? 0) - refused.length, refused };
}

/** Why a body cannot be kept as it stands: no paragraph at all, a paragraph of the next item, or one paragraph twice. */
export function bodyRefusals(body: string, next: { doi: string | null; bodyHtml: string } | null): string[] {
  const why: string[] = [];
  const seen = new Set<string>();
  const paras = longParagraphs(body);
  if (paras.length === 0) why.push("has no paragraph of text");
  for (const p of paras) {
    if (seen.has(p)) why.push(`holds one paragraph twice ("${p.slice(0, 40)}…")`);
    seen.add(p);
  }
  if (next) {
    const text = normaliseText(body);
    if (longParagraphs(next.bodyHtml).some((p) => text.includes(p))) why.push(`holds a paragraph of the next item, ${next.doi ?? "(no DOI)"}`);
  }
  return why;
}
