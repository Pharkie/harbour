import type { APIRoute } from "astro";

import { assertSuperadmin, jsonRoute } from "../../../services/authz.js";
import { setExtensionEnabled, setExtensionSecrets, setExtensionSettings } from "../../../services/extensions.js";
import { enqueueMailchimpSync } from "../../../services/jobs.js";

// Turn one add-on on/off, save its settings or its credentials, or trigger a sync.
// Superadmin, for every action.
//
// CREDENTIALS ARE ACCEPTED HERE: an add-on whose credentials could only be set
// over SSH is one the office cannot actually add. They are stored encrypted
// (services/secret-box.ts) and NEVER read back — the response carries the status,
// which says whether each credential is set and where it came from, never a value.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  assertSuperadmin(locals.actor);
  const key = params.key ?? "";
  let body: { enabled?: boolean; settings?: Record<string, unknown>; secrets?: Record<string, unknown>; action?: string; at?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  if (body.action === "sync") {
    // Fire-and-forget: the job self-gates on the extension being live.
    await enqueueMailchimpSync();
    return Response.json({ ok: true, queued: true });
  }

  if (body.action === "confirm-archive" && key === "mailchimp") {
    const { confirmHeldArchive } = await import("../../../services/mailchimp-sync.js");
    await confirmHeldArchive(locals.actor, String(body.at ?? ""));
    await enqueueMailchimpSync();
    return Response.json({ ok: true, queued: true });
  }

  let status = null;
  // Credentials first: saving a key and switching the add-on on in one request has
  // to store the key BEFORE the enable check runs, or turning it on is refused for
  // a credential the same request just supplied.
  if (body.secrets) status = await setExtensionSecrets(locals.actor, key, body.secrets);
  if (body.settings) status = await setExtensionSettings(locals.actor, key, body.settings);
  if (typeof body.enabled === "boolean") status = await setExtensionEnabled(locals.actor, key, body.enabled);
  if (!status) return Response.json({ error: "Nothing to change." }, { status: 400 });
  return Response.json({ status });
});
