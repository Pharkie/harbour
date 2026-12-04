import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { depositArticle } from "../../../services/doi.js";
import { deleteArticle, getArticleForAdmin, updateArticle, type ArticleUpdate } from "../../../services/journal.js";

// A single article with all editable fields, for the admin editor. A save
// queues the article's DOI for re-deposit when it has one.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const id = params.id ?? "";
  const article = await getArticleForAdmin(locals.actor, id);
  if (!article) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ article });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: ArticleUpdate;
  try {
    body = (await request.json()) as ArticleUpdate;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const article = await updateArticle(locals.actor, params.id ?? "", body);
  if (!article) return Response.json({ error: "not found" }, { status: 404 });
  await depositArticle(locals.actor, article.id);
  return Response.json({ article });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteArticle(locals.actor, params.id ?? "");
  if (!ok) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ ok: true });
});
