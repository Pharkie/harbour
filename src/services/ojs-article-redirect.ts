import { and, asc, eq, like } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleGalleys, journalArticles } from "../db/schema/index.js";
import { ojsSubmissionId, RETIRED_OJS_SUBMISSIONS, type OjsArticleAddress } from "../lib/ojs-article-urls.js";
import { pathIsOffline } from "../lib/site-sections.js";
import { articleIsPublic } from "./journal.js";
import { offlineSections, siteIsOffline } from "./settings.js";

// Where an old OJS article address goes (lib/ojs-article-urls.ts): its own
// Harbour article's page, or for a download its PDF. The middleware asks only
// for an address that already parsed as one, so no other request reaches here.
//
// One small map (about 1,400 rows) held for ten minutes, never a query per
// request: `source_ref` has no index, and a crawler walking the old archive
// would otherwise scan the table once per address.

type Target = { slug: string; pdfGalleyId: string | null };
type Targets = Map<number, Target>;

const TTL_MS = 10 * 60_000;
const LOAD_TIMEOUT_MS = 5_000;
let cached: { at: number; map: Promise<Targets> } | null = null;

async function loadTargets(): Promise<Targets> {
  const rows = await db
    .select({ ref: journalArticles.sourceRef, slug: journalArticles.slug, articleId: journalArticles.id, galleyId: articleGalleys.id })
    .from(journalArticles)
    .leftJoin(articleGalleys, and(eq(articleGalleys.articleId, journalArticles.id), eq(articleGalleys.format, "pdf")))
    // Published articles only, the rule the article page applies: an address
    // never reveals a draft's slug.
    .where(and(like(journalArticles.sourceRef, "ojs:sub:%"), articleIsPublic()))
    // `source_ref` is not unique, so two articles on one OJS id are possible:
    // the oldest wins, every time, rather than whichever row Postgres returns.
    .orderBy(asc(journalArticles.createdAt), asc(journalArticles.id), asc(articleGalleys.position));
  const out: Targets = new Map();
  const owner = new Map<number, string>();
  const duplicated = new Set<number>();
  for (const r of rows) {
    const id = ojsSubmissionId(r.ref);
    if (id == null) continue;
    const seen = out.get(id);
    if (!seen) {
      out.set(id, { slug: r.slug, pdfGalleyId: r.galleyId });
      owner.set(id, r.articleId);
    } else if (owner.get(id) !== r.articleId) duplicated.add(id);
    else if (!seen.pdfGalleyId && r.galleyId) seen.pdfGalleyId = r.galleyId;
  }
  if (duplicated.size) console.warn(`[ojs-redirect] more than one published article holds OJS ids ${[...duplicated].join(", ")}; the oldest is used`);
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e: unknown) => (clearTimeout(t), reject(e instanceof Error ? e : new Error(String(e)))),
    );
  });
}

function targets(load: () => Promise<Targets>, timeoutMs: number): Promise<Targets> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.map;
  // A hung database fails every waiting request at the timeout, not never.
  const map = withTimeout(load(), timeoutMs);
  cached = { at: Date.now(), map };
  // A failed load is not kept: the next request tries again.
  map.catch(() => {
    if (cached?.map === map) cached = null;
  });
  return map;
}

/** Forget the held map, so the next lookup reads the table again. For tests. */
export function clearOjsArticleTargets(): void {
  cached = null;
}

export type OjsRedirect =
  /** Send the reader here. A page is 301; a download is 302, because the
   *  galley's id changes when its PDF is replaced or the journal reimported. */
  | { kind: "redirect"; status: 301 | 302; location: string }
  /** The map could not be read: answer 503, never the section-level 301 to
   *  /journal, which a browser and a search engine would keep for good. */
  | { kind: "unavailable" }
  /** The site or the journal is offline: no lookup and no redirect, so the
   *  offline gate answers as it does for every other address. */
  | { kind: "offline" }
  /** Harbour holds no published article for this id: the section-level map
   *  in lib/redirects.ts takes it, as before. */
  | { kind: "unknown" };

/** Where an old OJS article address should go. `deps` is for tests. */
export async function ojsArticleRedirect(
  address: OjsArticleAddress,
  deps: { load?: () => Promise<Targets>; timeoutMs?: number } = {},
): Promise<OjsRedirect> {
  if ((await siteIsOffline()) || pathIsOffline("/journal", await offlineSections())) return { kind: "offline" };
  let map: Targets;
  try {
    map = await targets(deps.load ?? loadTargets, deps.timeoutMs ?? LOAD_TIMEOUT_MS);
  } catch (err) {
    console.error("[ojs-redirect] could not read the article map", err);
    return { kind: "unavailable" };
  }
  const kept = RETIRED_OJS_SUBMISSIONS[address.ojsId];
  const t = map.get(address.ojsId) ?? (kept != null ? map.get(kept) : undefined);
  if (!t) return { kind: "unknown" };
  if (address.download && t.pdfGalleyId) return { kind: "redirect", status: 302, location: `/api/journal/galley/${t.pdfGalleyId}` };
  return { kind: "redirect", status: 301, location: `/journal/${t.slug}` };
}
