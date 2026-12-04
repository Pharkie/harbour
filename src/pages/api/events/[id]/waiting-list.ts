import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { joinWaitingList, listWaitingList } from "../../../../services/event-waiting-list.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";

// An event's waiting list (services/event-waiting-list.ts).
//
// GET is the staff list (events:read, in the service). POST is the PUBLIC join
// from the booking panel of a full event: a signed-in reader joins as
// themselves, a guest gives a name and an email.
//
// TWO REQUEST SHAPES, one path, as /book has: the island posts JSON and reads
// JSON back; a browser with JavaScript off posts the form and gets a 303 back
// to the event page with `?notify=` carrying the outcome, which the panel
// renders.
export const prerender = false;

const REASON_STATUS: Record<string, number> = {
  not_found: 404,
  past: 409,
  cancelled: 409,
  booking_closed: 409,
  members_only: 403,
  need_contact: 422,
  bad_email: 422,
  not_full: 409,
  rate_limited: 429,
};

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const entries = await listWaitingList(locals.actor, params.id ?? "");
  return Response.json({ entries });
});

export const POST: APIRoute = async ({ params, request, locals, redirect, clientAddress }) => {
  const isForm = (request.headers.get("content-type") ?? "").includes("form");
  let form: FormData | null = null;
  if (isForm) form = await request.formData().catch(() => null);
  const slug = String(form?.get("slug") ?? "");
  const back = (flag: string) => redirect(`/events/${encodeURIComponent(slug)}?notify=${encodeURIComponent(flag)}#event-booking-panel`, 303);
  const body = isForm
    ? { name: String(form?.get("name") ?? "") || undefined, email: String(form?.get("email") ?? "") || undefined }
    : ((await request.json().catch(() => ({}))) as { name?: string; email?: string });

  // A guest's join can make a contact, so it is limited per address; a
  // signed-in reader adds only themselves. Refused out loud rather than
  // pretending: a guest told they are on the list when they are not would wait
  // for an email that never comes.
  if (!locals.actor?.id && !(await consume(`waiting-list:${clientIp(request, clientAddress)}`, 10, 60 * 60))) {
    if (isForm) return back("rate_limited");
    return Response.json({ ok: false, reason: "rate_limited" }, { status: REASON_STATUS.rate_limited });
  }

  const result = await joinWaitingList(locals.actor, params.id ?? "", { name: body.name, email: body.email });
  if (!result.ok) {
    if (isForm) return back(result.reason);
    return Response.json(result, { status: REASON_STATUS[result.reason] ?? 400 });
  }
  if (isForm) return back("1");
  return Response.json(result);
};
