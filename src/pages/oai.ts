import type { APIRoute } from "astro";

import {
  oaiDatestamp,
  oaiEarliestDatestamp,
  oaiError,
  oaiGetArticle,
  oaiGetRecord,
  oaiIdentify,
  oaiListArticles,
  oaiListIdentifiers,
  oaiListMetadataFormats,
  oaiListRecords,
  OAI_VERBS,
  slugFromOaiId,
  type OaiContext,
  type OaiVerb,
} from "../services/oai.js";

// OAI-PMH 2.0 endpoint for the journal (GET or POST, per spec). Dublin Core only.
export const prerender = false;

const XML = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/xml; charset=utf-8" } });

/** Parse an OAI date arg (YYYY-MM-DD or full UTC). Returns null when absent,
 *  "invalid" on a bad value. A date-only value is whole-day inclusive, so an
 *  `until` resolves to the END of that day (23:59:59Z) — otherwise the final
 *  day's records are silently dropped. */
function parseDate(s: string | null, endOfDay = false): Date | null | "invalid" {
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/.test(s)) return "invalid";
  const iso = s.length === 10 ? `${s}T${endOfDay ? "23:59:59" : "00:00:00"}Z` : s;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "invalid" : d;
}

async function handle(params: URLSearchParams, baseUrl: string): Promise<Response> {
  const ctx: OaiContext = { baseUrl, responseDate: oaiDatestamp(new Date()), requestArgs: {} };
  const errCtx = (): OaiContext => ({ ...ctx, requestArgs: {} });
  const verb = params.get("verb");

  if (!verb || !OAI_VERBS.includes(verb as OaiVerb)) {
    return XML(oaiError(errCtx(), "badVerb", "Illegal or missing OAI verb."), 400);
  }
  const v = verb as OaiVerb;
  // Echo the request args back on a successful response.
  const okCtx = (extra: Record<string, string>): OaiContext => ({ ...ctx, requestArgs: { verb: v, ...extra } });

  switch (v) {
    case "Identify":
      return XML(oaiIdentify(okCtx({}), { earliest: await oaiEarliestDatestamp() }));

    case "ListMetadataFormats":
      return XML(oaiListMetadataFormats(okCtx({})));

    case "ListSets":
      // No set hierarchy is exposed.
      return XML(oaiError(errCtx(), "noSetHierarchy", "This repository does not support sets."), 422);

    case "GetRecord": {
      const identifier = params.get("identifier");
      const prefix = params.get("metadataPrefix");
      if (!identifier || !prefix) return XML(oaiError(errCtx(), "badArgument", "GetRecord requires identifier and metadataPrefix."), 400);
      if (prefix !== "oai_dc") return XML(oaiError(errCtx(), "cannotDisseminateFormat", "Only oai_dc is supported."), 400);
      const slug = slugFromOaiId(identifier);
      const article = slug ? await oaiGetArticle(slug) : null;
      if (!article) return XML(oaiError(errCtx(), "idDoesNotExist", "No published item with that identifier."), 404);
      return XML(oaiGetRecord(okCtx({ identifier, metadataPrefix: prefix }), article));
    }

    case "ListIdentifiers":
    case "ListRecords": {
      if (params.get("resumptionToken")) return XML(oaiError(errCtx(), "badResumptionToken", "Resumption tokens are not used; the list is complete."), 400);
      const prefix = params.get("metadataPrefix");
      if (!prefix) return XML(oaiError(errCtx(), "badArgument", `${v} requires metadataPrefix.`), 400);
      if (prefix !== "oai_dc") return XML(oaiError(errCtx(), "cannotDisseminateFormat", "Only oai_dc is supported."), 400);
      const from = parseDate(params.get("from"));
      const until = parseDate(params.get("until"), true);
      if (from === "invalid" || until === "invalid") return XML(oaiError(errCtx(), "badArgument", "from/until must be YYYY-MM-DD or YYYY-MM-DDThh:mm:ssZ."), 400);
      const articles = await oaiListArticles({ from: from ?? undefined, until: until ?? undefined });
      if (articles.length === 0) return XML(oaiError(errCtx(), "noRecordsMatch", "No published items match the request."), 404);
      const echo: Record<string, string> = { metadataPrefix: prefix };
      if (params.get("from")) echo.from = params.get("from")!;
      if (params.get("until")) echo.until = params.get("until")!;
      const builder = v === "ListRecords" ? oaiListRecords : oaiListIdentifiers;
      return XML(builder(okCtx(echo), articles));
    }
  }
}

export const GET: APIRoute = async ({ url }) => handle(url.searchParams, url.origin);

export const POST: APIRoute = async ({ request, url }) => {
  const form = await request.formData().catch(() => null);
  const params = new URLSearchParams();
  if (form) for (const [k, val] of form.entries()) if (typeof val === "string") params.set(k, val);
  return handle(params, url.origin);
};
