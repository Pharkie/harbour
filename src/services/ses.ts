import { markCredentialLinksUntracked } from "../lib/email-links.js";
import { AwsClient } from "aws4fetch";

import { env } from "../lib/env.js";
import { applyEmailRedirect, redirectTargets, redirectWarning } from "../lib/email-redirect.js";
import { emailModeRefusal, isStaffOnly, onlyToAddresses, onlyToWarning, STAFF_ONLY_WARNING } from "../lib/email-only-to.js";
import { headerText } from "../lib/email-headers.js";
import { DEFAULT_FROM_HEADER } from "../lib/email-senders.js";

// Amazon SES v2 sender: a SigV4-signed fetch via aws4fetch, no AWS SDK. Without
// AWS credentials AND the kill switch, sendSes() returns { ok:false,
// reason:"not_configured" }: nothing is sent, so nothing is logged. A
// ConfigurationSet, when set, makes SES publish delivery, bounce, complaint,
// open and click events back to us.

const ACCESS_KEY = env("AWS_ACCESS_KEY_ID");
const SECRET_KEY = env("AWS_SECRET_ACCESS_KEY");
const REGION = env("AWS_REGION") ?? "eu-west-2";
const FROM = env("EMAIL_FROM") ?? DEFAULT_FROM_HEADER;
const CONFIG_SET = env("SES_CONFIGURATION_SET");

/** True once AWS creds are in the env. Gate delivery on this. */
export const isSesConfigured = (): boolean => Boolean(ACCESS_KEY && SECRET_KEY);

// 🛑 THE KILL SWITCH IS AT THE TRANSPORT, beside the keys. Every message ends in
// `sendSes`, the campaign drain and the two test sends included, which call it
// directly; a switch only `sendEmail` asked would stop the receipts and leave the
// bulk sends, the ones most worth stopping, going out. The literal `true`: `=1`
// leaves sending off.
const SENDING_ENABLED = env("EMAIL_SENDING_ENABLED") === "true";

/** EMAIL_SENDING_ENABLED, the kill switch. `isEmailConfigured()` in
 *  services/email.ts is this AND the keys.
 *
 *  🛑 FALSE WHILE THE DELIVERY MODE IS REFUSED: EMAIL_ONLY_TO and
 *  EMAIL_REDIRECT_TO both set, or EMAIL_ONLY_TO set to a value Harbour does not
 *  know (lib/email-only-to.ts). Nothing is sent rather than a guess at which
 *  was meant; campaigns stay queued and every caller sees email as off. */
export const isSendingEnabled = (): boolean => SENDING_ENABLED && emailModeRefusal() === null;

// ── The redirect, announced once ─────────────────────────────────────────────
//
// 🛑 ONE LOUD LINE AT STARTUP, DELIBERATELY NOT A CRASH. Harbour is the
// Society's website as well as its mail sender, so refusing to boot would turn
// a mail-routing mistake into an outage of the public site. A redirect's
// failure is that members get nothing: recoverable, and nothing leaks.
// `email:check` returns a STOP row naming the addresses when HARBOUR_ENV is
// production (scripts/lib/email-check.ts), and docs/cut-over.md carries the
// step that clears the variable before the welcome send.
//
// Printed at module load, so once per process rather than once per message: a
// campaign to 700 people must not be 700 log lines.
// EMAIL_ONLY_TO (staff, or a list) gets the same line, and a refused pair of modes gets an
// error line naming why nothing is sent.
{
  const refusal = emailModeRefusal();
  const targets = redirectTargets();
  const listed = onlyToAddresses();
  const line = refusal ? null : targets.length > 0 ? `🛑 ${redirectWarning(targets)}` : isStaffOnly() ? `🛑 ${STAFF_ONLY_WARNING}` : listed.length > 0 ? `🛑 ${onlyToWarning(listed)}` : null;
  if (refusal) console.error(`🛑 ${refusal}`);
  else if (line && env("HARBOUR_ENV") === "production") console.error(`${line} THIS IS PRODUCTION — clear it (docs/cut-over.md §6).`);
  else if (line) console.warn(line);
}

/** A file sent with the message: an event's feedback report (services/event-feedback-report.ts). */
export type EmailAttachment = { filename: string; contentType: string; content: Uint8Array };

export type SesMessage = { to: string | string[]; subject: string; text: string; html?: string; replyTo?: string; from?: string; attachments?: EmailAttachment[];
  /** A campaign: it skips every listed address, a Mailchimp-only one included. */
  bulk?: boolean;
  /** The footer's own unsubscribe address (`RenderedEmail.unsubscribeUrl`): it
   *  goes out as the RFC 2369 and RFC 8058 headers a mail app's Unsubscribe
   *  button reads. Marketing only. */
  listUnsubscribe?: string };

/**
 * Why a send did not happen and, for a bulk send, whether trying again can help.
 *
 * 🛑 A bulk send writes `failed` on the recipient's row, and only a rejection
 * may do that: a throttle marked failed is a member who never gets the email.
 *
 *  · `throttled`  — the account's per-second rate was exceeded. Retry, slower.
 *  · `transient`  — SES or the network faltered (5xx, timeout, DNS). Retry.
 *  · `rejected`   — SES read the message and refused it (a bad address, a
 *                   suppressed recipient, a malformed body). Retrying sends the
 *                   same message to the same rejection; the row is failed.
 *  · `not_configured` — no credentials. Nothing was attempted and nothing is
 *                   wrong: the row stays queued for when SES is switched on.
 */
export type SesFailure = "not_configured" | "throttled" | "transient" | "rejected";
export type SesResult =
  /** `withheld`: EMAIL_ONLY_TO=staff and no recipient holds a staff role (or a
   *  list, and no recipient is on it), so
   *  SES was not called and `messageId` is empty. Still `ok`: the caller logs
   *  the send as usual, and the row's stamp says the member did not get it. */
  /** `dropped`: recipients left off because they are on the do-not-email list;
   *  the rest were sent to. */
  | { ok: true; messageId: string; withheld?: true; dropped?: string[] }
  /** `neverLeft`: it failed before SES was asked, so nothing can have gone. */
  | { ok: false; reason: SesFailure; detail?: string; neverLeft?: true };

/**
 * Which kind of failure an SES error response is. Pure, and exported so it is
 * tested against the shapes AWS really returns.
 *
 * SESv2 signals throttling by status (429) and by error type, in the
 * `x-amzn-errortype` header and again as `__type` in the JSON body. A substring
 * match covers `TooManyRequestsException`, `Throttling` and
 * `ThrottlingException`, with or without the `:` suffix AWS sometimes adds.
 */
export function classifySesFailure(status: number, errorType: string): "throttled" | "transient" | "rejected" {
  const t = errorType.toLowerCase();
  if (status === 429 || t.includes("throttling") || t.includes("toomanyrequests")) return "throttled";
  // 5xx is AWS's problem, not the message's — the same bytes may well be
  // accepted a second later.
  if (status >= 500) return "transient";
  return "rejected";
}

/** The error type AWS names, from the header first and the body second. Either
 *  can carry `ThrottlingException:` or a trailing URL; only the name matters. */
function errorTypeOf(res: Response, body: string): string {
  const header = res.headers.get("x-amzn-errortype") ?? "";
  if (header) return header.split(/[:\s]/)[0] ?? header;
  try {
    const parsed = JSON.parse(body) as { __type?: string; code?: string };
    return parsed.__type ?? parsed.code ?? "";
  } catch {
    return "";
  }
}

// 🛑 `retries: 0`. aws4fetch otherwise re-sends every 429 and 5xx up to ten
// times by itself, outside bulk-send's limiter: a throttle the limiter is meant
// to back off from gets hammered instead, and a 5xx SES returned after accepting
// the message goes out again. services/bulk-send.ts is the one retry layer.
let _client: AwsClient | null = null;
function client(): AwsClient {
  if (!_client) _client = new AwsClient({ accessKeyId: ACCESS_KEY!, secretAccessKey: SECRET_KEY!, region: REGION, service: "ses", retries: 0 });
  return _client;
}

/** How long one SES call may take. SES answers in well under a second; a call
 *  that hangs would hold a campaign drain with its rows still queued. A timeout
 *  throws, which the callers below already read as a transient failure. */
const SES_TIMEOUT_MS = 10_000;

/**
 * The account's `MaxSendRate` (messages per second SES accepts), or null when
 * it could not be read. The same signed `GetAccount` as
 * scripts/ops/email-check.ts; the IAM policy in docs/email-crm.md grants
 * `ses:GetAccount`.
 *
 * 🛑 CALL IT ONCE PER SEND RUN, NOT PER MESSAGE. It is a network round trip and
 * counts against the account's API rate. `bulkRatePerSec()` in
 * services/bulk-send.ts is the caller.
 */
export async function sesSendRate(): Promise<number | null> {
  if (!isSesConfigured()) return null;
  try {
    const res = await client().fetch(`https://email.${REGION}.amazonaws.com/v2/email/account`, { method: "GET", signal: AbortSignal.timeout(SES_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { SendQuota?: { MaxSendRate?: number } };
    const rate = data.SendQuota?.MaxSendRate;
    return typeof rate === "number" && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

/** `detail` of a send refused because every recipient is on the do-not-email
 *  list (services/email-suppression.ts). It is `rejected`: the same message
 *  will be refused again, so a bulk send marks the row failed. */
export const SUPPRESSED_DETAIL = "on the do-not-email list";

/** Send one email via SES v2. Never throws — returns a result the caller folds in.
 *  Nothing leaves without the keys AND the kill switch. */
export async function sendSes(msg: SesMessage): Promise<SesResult> {
  if (!isSesConfigured() || !isSendingEnabled()) return { ok: false, reason: "not_configured" };
  let requested = false;
  try {
    // 🛑 STAFF ONLY: the recipients are cut to those holding a staff role, and
    // with none left nothing goes. The lookup is inside the `try`, so a database
    // that cannot answer is a transient failure and never a send to everyone.
    let to = Array.isArray(msg.to) ? msg.to : [msg.to];
    if (isStaffOnly()) {
      const { staffAddressesAmong } = await import("./staff-roles.js");
      const staff = await staffAddressesAmong(to);
      to = to.filter((a) => staff.has(a.trim().toLowerCase()));
      if (to.length === 0) return { ok: true, messageId: "", withheld: true };
    }
    // 🛑 LISTED ONLY: the same cut, to the addresses EMAIL_ONLY_TO names.
    const listed = onlyToAddresses();
    if (listed.length > 0) {
      to = to.filter((a) => listed.includes(a.trim().toLowerCase()));
      if (to.length === 0) return { ok: true, messageId: "", withheld: true };
    }
    // 🛑 THE DO-NOT-EMAIL LIST, FOR EVERY SEND. Inside the `try` like the staff
    // lookup: a database that cannot answer is never a send to everyone.
    const { blockedAmong } = await import("./email-suppression.js");
    const blocked = await blockedAmong(to, { bulk: msg.bulk });
    const dropped = to.filter((a) => blocked.has(a.trim().toLowerCase()));
    if (blocked.size > 0) {
      to = to.filter((a) => !blocked.has(a.trim().toLowerCase()));
      if (to.length === 0) return { ok: false, reason: "rejected", detail: SUPPRESSED_DETAIL };
    }
    // 🛑 THE REDIRECT, AND IT IS THE LAST THING BEFORE THE WIRE. Every field
    // below is read off `out`, never off `msg` — that is what makes the rewrite
    // total rather than a convention. Adding a Cc here means adding it to
    // `RedirectableMessage` first (lib/email-redirect.ts), or it is a recipient
    // the redirect does not cover.
    const out = applyEmailRedirect({ ...msg, to }, redirectTargets());
    //
    // 🛑 EVERY HEADER IS ONE LINE. The relays put a visitor's name into the
    // subject, and a hand-posted form can carry CR or LF in it; this is the one
    // transport, so the bulk sends are covered too (lib/email-headers.ts). The
    // recipients are addresses already checked by the caller.
    const body = {
      FromEmailAddress: headerText(out.from ?? FROM),
      Destination: { ToAddresses: out.to },
      ...(out.replyTo ? { ReplyToAddresses: [headerText(out.replyTo)] } : {}),
      ...(CONFIG_SET ? { ConfigurationSetName: CONFIG_SET } : {}),
      Content: {
        Simple: {
          Subject: { Data: headerText(out.subject) },
          // 🛑 Not SES's ListManagementOptions, which would replace these with
          // its own list and its own page.
          ...(out.listUnsubscribe
            ? {
                Headers: [
                  { Name: "List-Unsubscribe", Value: `<${headerText(out.listUnsubscribe)}>` },
                  { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
                ],
              }
            : {}),
          Body: { Text: { Data: out.text }, ...(out.html ? { Html: { Data: markCredentialLinksUntracked(out.html) } } : {}) },
          ...(out.attachments?.length
            ? {
                Attachments: out.attachments.map((a) => ({
                  RawContent: Buffer.from(a.content).toString("base64"),
                  FileName: headerText(a.filename),
                  ContentType: a.contentType,
                  ContentDisposition: "ATTACHMENT",
                  ContentTransferEncoding: "BASE64",
                })),
              }
            : {}),
        },
      },
    };
    requested = true;
    const res = await client().fetch(`https://email.${REGION}.amazonaws.com/v2/email/outbound-emails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SES_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, reason: classifySesFailure(res.status, errorTypeOf(res, body)), detail: `SES ${res.status}: ${body.slice(0, 300)}` };
    }
    const data = (await res.json().catch(() => ({}))) as { MessageId?: string };
    return { ok: true, messageId: data.MessageId ?? "", ...(dropped.length ? { dropped } : {}) };
  } catch (e) {
    // A throw here is the connection, not the message: DNS, TLS, a timeout, a
    // reset socket. All worth trying again.
    return { ok: false, reason: "transient", detail: e instanceof Error ? e.message : "send failed", ...(requested ? {} : { neverLeft: true as const }) };
  }
}
