import type { APIRoute } from "astro";

import { verifySnsMessage } from "../../../lib/sns-verify.js";
import { applySesEvent } from "../../../services/email-events.js";

// SES → SNS → here. Updates per-recipient delivery status (delivered/click)
// and suppresses bounced/complained addresses. Trust is established by verifying
// the SNS message SIGNATURE (fail-closed): a forged or unsigned request is
// rejected, so this is safe even before SES is switched on. The TopicArn is also
// checked when configured, to pin it to OUR topic. See docs/email-crm.md.
export const prerender = false;

function env(n: string): string | undefined {
  return process.env[n] ?? (import.meta.env[n] as string | undefined);
}
const TOPIC = env("SES_SNS_TOPIC_ARN");

type SesNotification = {
  eventType?: string;
  notificationType?: string;
  mail?: { messageId?: string };
  bounce?: { bounceType?: string; bouncedRecipients?: { emailAddress?: string }[] };
  complaint?: { complainedRecipients?: { emailAddress?: string }[] };
};

export const POST: APIRoute = async ({ request }) => {
  const raw = await request.text();
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return new Response("bad json", { status: 400 });
  }

  // Cryptographic gate: only genuine, AWS-signed SNS messages proceed.
  if (!(await verifySnsMessage(msg))) return new Response("bad signature", { status: 403 });
  // Pin to our topic when we know it (a validly-signed message from another
  // topic is still someone else's).
  if (TOPIC && msg.TopicArn !== TOPIC) return new Response("wrong topic", { status: 403 });

  const type = String(request.headers.get("x-amz-sns-message-type") ?? msg.Type ?? "");

  // One-time subscription handshake: confirm by fetching the AWS-issued URL,
  // once the message is signature-verified.
  //
  // 🛑 BUT ONLY INTO A TOPIC WE NAMED. A signature proves the message came from
  // Amazon, not from the Society's Amazon. Anyone with an AWS account can create a
  // topic, subscribe this endpoint to it and send a genuinely AWS-signed
  // SubscriptionConfirmation; with SES_SNS_TOPIC_ARN unset the check above is
  // skipped, so Harbour would confirm it and then accept that stranger's
  // "bounce" and "complaint" events as its own. Refusing when the ARN is unset
  // is the fail-closed reading of the rule the notification path applies, and
  // a beta is exactly where an unset ARN happens.
  if (type === "SubscriptionConfirmation") {
    if (!TOPIC) {
      console.error(
        "🛑 SNS SubscriptionConfirmation REFUSED: SES_SNS_TOPIC_ARN is not set, so there is no topic to confirm against and any AWS account's topic would be accepted. Set it to this installation's topic ARN and restart. Offered: " +
          String(msg.TopicArn ?? "(none)"),
      );
      return new Response("topic not configured", { status: 403 });
    }
    const sub = String(msg.SubscribeURL ?? "");
    if (/^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com\//.test(sub)) await fetch(sub, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    return new Response("ok");
  }

  if (type === "Notification") {
    let ev: SesNotification;
    try {
      ev = JSON.parse(String(msg.Message ?? "{}")) as SesNotification;
    } catch {
      return new Response("ok");
    }
    await applySesEvent({
      eventType: ev.eventType ?? ev.notificationType ?? "",
      messageId: ev.mail?.messageId,
      bounceType: ev.bounce?.bounceType,
      recipients: (ev.bounce?.bouncedRecipients ?? ev.complaint?.complainedRecipients)?.flatMap((r) => (r.emailAddress ? [r.emailAddress] : [])),
    });
    return new Response("ok");
  }

  return new Response("ok");
};
