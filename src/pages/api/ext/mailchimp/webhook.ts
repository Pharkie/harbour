import type { APIRoute } from "astro";

import { applyMailchimpEvent, type MailchimpWebhookEvent } from "../../../../services/mailchimp-sync.js";
import { extensionLive, extensionSecret } from "../../../../services/extensions.js";
import { secretsMatch } from "../../../../services/secrets-match.js";

// Mailchimp → Harbour. The half that keeps consent honest: an unsubscribe made
// inside a Mailchimp newsletter is written back to Harbour's own record, so someone
// who opts out there is opted out everywhere (docs/extensions.md).
//
// AUTH: Mailchimp does NOT sign its webhooks — there's no HMAC to verify, unlike
// SES/SNS or Zoom. So the endpoint is authenticated by a shared secret in the URL
// (?key=…), a credential of the extension (stored encrypted, like its API key),
// and everything in the body is treated as untrusted. Fail-closed: no configured
// secret means no requests are accepted.
//
// Mailchimp also GETs this URL to validate it when the webhook is created, and posts
// form-encoded (not JSON) bodies.
export const prerender = false;

/** Mailchimp's validation ping — it won't save the webhook without a 200 here. */
export const GET: APIRoute = async () => new Response("ok", { status: 200 });

export const POST: APIRoute = async ({ request, url }) => {
  if (!(await extensionLive("mailchimp"))) return new Response("extension off", { status: 404 });

  const webhookSecret = await extensionSecret("mailchimp", "MAILCHIMP_WEBHOOK_SECRET");
  const provided = url.searchParams.get("key") ?? "";
  // Constant-time, failing closed: no configured secret accepts nothing.
  if (!webhookSecret || !secretsMatch(provided, webhookSecret)) return new Response("bad key", { status: 403 });

  // Form-encoded: type=unsubscribe&data[email]=…&data[reason]=…
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("bad body", { status: 400 });
  const event: MailchimpWebhookEvent = {
    type: String(form.get("type") ?? ""),
    data: {
      email: String(form.get("data[email]") ?? ""),
      reason: String(form.get("data[reason]") ?? ""),
      new_email: String(form.get("data[new_email]") ?? ""),
      old_email: String(form.get("data[old_email]") ?? ""),
    },
  };

  try {
    await applyMailchimpEvent(event);
  } catch (err) {
    // Always 200: Mailchimp disables a webhook that keeps failing, which would lose
    // every FUTURE event to save one. A lost unsubscribe IS replayed — the nightly
    // job reconciles opt-outs from the live audience (nightlyReconcileOptOuts) — but
    // that's a once-a-day net, so a swallowed failure is still worth recording where
    // the admin looks.
    console.error("[mailchimp-webhook]", err);
    const { recordExtensionSync } = await import("../../../../services/extensions.js");
    await recordExtensionSync("mailchimp", {
      ok: false,
      error: `A Mailchimp ${event.type} event failed to apply and will NOT be retried — check the logs and run the opt-out reconcile script. ${err instanceof Error ? err.message : ""}`.trim(),
    }).catch(() => {});
  }
  return new Response("ok", { status: 200 });
};
