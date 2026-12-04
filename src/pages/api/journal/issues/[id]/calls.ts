import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { addIssueCall, listIssueCalls, nextIssueNudge } from "../../../../../services/journal-calls.js";
import { listJournalCallAudiences } from "../../../../../services/campaigns.js";
import { JOURNAL_CALL_CATEGORY } from "../../../../../lib/journal-calls.js";
import { isEmailCategory } from "../../../../../lib/email-prefs.js";

// The calls for contributions an issue sends: list them, add one.
// Cancelling a single call lives at ./calls/[callId].
//
// Journal-gated inside the services, like every other route under here.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const calls = await listIssueCalls(locals.actor, params.id ?? "");
  // The picker's options travel with the list so the screen makes one request
  // rather than two — and so the audience names it offers are sized for the
  // category these actually send under, not for whatever the composer defaults
  // to. `listJournalCallAudiences` asserts journal:write, so a read-only journal
  // admin gets the list without the options, which is exactly right: they can
  // see what is scheduled and cannot add one.
  const category = isEmailCategory(JOURNAL_CALL_CATEGORY) ? JOURNAL_CALL_CATEGORY : "newsletter";
  let audiences: Awaited<ReturnType<typeof listJournalCallAudiences>> = [];
  try {
    audiences = await listJournalCallAudiences(locals.actor, category);
  } catch {
    /* read-only journal admin — no options, and the screen hides the Add control */
  }
  // The "set up the next issue" prompt rides this response rather than a
  // route of its own: it is drawn in the same block and is one query.
  const nextIssue = await nextIssueNudge(locals.actor, params.id ?? "");
  return Response.json({ calls, audiences, nextIssue });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { offsetDays?: number; audienceKey?: string; template?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const created = await addIssueCall(locals.actor, params.id ?? "", Number(body.offsetDays), String(body.audienceKey ?? ""), String(body.template ?? "call"));
  return Response.json(created);
});
