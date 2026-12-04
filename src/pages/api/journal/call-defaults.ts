import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../services/authz.js";
import { journalCallDefaults, setJournalCallDefaults } from "../../../services/settings.js";

// What a NEW issue's calls for contributions start as.
//
// 🛑 IT IS NOT ON /api/settings, AND THAT IS THE POINT. Settings is superadmin; what the journal asks
// contributors for, and how far ahead, is the EDITOR's judgement, and a
// `journal_admin` has no settings access at all. The gate is in
// `setJournalCallDefaults`, not here — services are the authority and this is a
// thin wrapper (docs/conventions.md).
//
// PUT, not PATCH: the screen sends the whole object it wants stored.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  // The read has no assertion inside the service — the scheduler calls it while
  // acting for an already-gated editor — so the section check is made here.
  assertSection(locals.actor, "journal", "read");
  return Response.json({ defaults: await journalCallDefaults() });
});

export const PUT: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { defaults?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json({ defaults: await setJournalCallDefaults(locals.actor, body.defaults ?? {}) });
});
