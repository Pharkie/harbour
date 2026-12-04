import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { getEditableEmail, resetSystemEmailOverride, setSystemEmailOverride, type SystemEmailFields } from "../../../../services/system-emails.js";

// Editable copy for one system email — the office reweords the fixed automated
// mail. Superadmin-only (enforced in the service). GET the current copy +
// preview, PUT to save an override (blank fields inherit the default; all blank
// deletes it), DELETE to revert to the built-in default.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const view = await getEditableEmail(locals.actor, params.key ?? "");
  if (!view) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(view, { headers: { "Cache-Control": "no-store" } });
});

export const PUT: APIRoute = jsonRoute(async ({ params, locals, request }) => {
  const body = (await request.json().catch(() => ({}))) as Partial<SystemEmailFields>;
  const fields: SystemEmailFields = {
    subject: body.subject ?? null,
    heading: body.heading ?? null,
    body: body.body ?? null,
    ctaLabel: body.ctaLabel ?? null,
    footerNote: body.footerNote ?? null,
  };
  const res = await setSystemEmailOverride(locals.actor, params.key ?? "", fields);
  return Response.json(res);
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const res = await resetSystemEmailOverride(locals.actor, params.key ?? "");
  return Response.json(res);
});
