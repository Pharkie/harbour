import type { APIRoute } from "astro";

import { commitArticleRebuild, type ApprovedMetadata } from "../../../../../services/article-rebuild.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { depositArticle } from "../../../../../services/doi.js";

// Add or replace the article. On a replacement the previous version is kept
// first; see services/article-revisions.ts for why the order is not negotiable.
// On an addition the office also sends back the front matter it checked — see
// `writeApprovedMetadata`, which is the only path that writes it.
export const prerender = false;

type Body = {
  buildId?: unknown;
  currentPdf?: unknown;
  reason?: string;
  keepUploaded?: unknown;
  metadata?: {
    title?: unknown;
    subtitle?: unknown;
    abstract?: unknown;
    authors?: unknown;
    firstPage?: unknown;
    lastPage?: unknown;
  };
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** A page number, or null. Rejects 0, negatives and anything unparseable. */
const page = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * 🛑 EVERY FIELD IS RE-READ FROM THE REQUEST, not trusted from the plan.
 *
 * The whole point of the check screen is that the office can CORRECT what was
 * read off the PDF, so the posted values are the authority — which also means
 * they are ordinary untrusted input and get the ordinary treatment.
 */
function readMetadata(raw: Body["metadata"]): ApprovedMetadata | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const title = str(raw.title);
  if (!title) return undefined; // no title, nothing to approve
  const authors = Array.isArray(raw.authors)
    ? raw.authors
        .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object")
        .map((a) => ({ name: str(a.name) ?? "", orcid: str(a.orcid), affiliation: str(a.affiliation) }))
        .filter((a) => a.name)
    : [];
  return { title, subtitle: str(raw.subtitle), abstract: str(raw.abstract), authors, firstPage: page(raw.firstPage), lastPage: page(raw.lastPage) };
}

/**
 * Which renditions the office asked to keep as they are.
 *
 * Only the format names are read here. Whether each one is genuinely an
 * override is decided by `commitArticleRebuild` against the article's current
 * rows, not by this request — a tick is a claim, and the claim is checked where
 * the facts are.
 */
const FORMATS = ["pdf", "jats", "html"] as const;
function readKeepUploaded(raw: unknown): ("pdf" | "jats" | "html")[] {
  if (!Array.isArray(raw)) return [];
  return FORMATS.filter((f) => raw.includes(f));
}

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as Body;
  const result = await commitArticleRebuild(locals.actor, params.id!, {
    buildId: str(body.buildId) ?? "",
    reason: body.reason ?? "",
    metadata: readMetadata(body.metadata),
    keepUploaded: readKeepUploaded(body.keepUploaded),
    currentPdf: str(body.currentPdf) ?? undefined,
  });
  // The new PDF is published: its DOI (minted now if it has none) goes to Crossref.
  await depositArticle(locals.actor, params.id!, { mint: true });
  return Response.json(result);
});
