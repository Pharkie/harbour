import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { getCertContext, sendCpdCertificates } from "../../../../services/cpd-certificates.js";

// CPD certificates for an event. GET → the certificate context (default hours +
// the members who hold a ticket, to tick). POST { memberIds, hours } → log a
// certificate for each chosen member and email them; the PDF is generated on
// demand, never stored. Events read for GET, write for POST (the service checks).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ctx = await getCertContext(locals.actor, params.id ?? "");
  if (!ctx) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(ctx);
});

const REASON: Record<string, string> = {
  not_found: "Event not found.",
  no_recipients: "No members selected (or they don't hold a ticket for this event).",
  bad_hours: "Enter the CPD hours (greater than zero).",
};

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { memberIds?: string[]; hours?: number };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const res = await sendCpdCertificates(locals.actor, params.id ?? "", body.memberIds ?? [], Number(body.hours));
  if (!res.ok) return Response.json({ error: REASON[res.reason] ?? "Couldn't send." }, { status: 400 });
  return Response.json({ sent: res.sent });
});
