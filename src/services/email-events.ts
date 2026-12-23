import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailRecipients } from "../db/schema/index.js";
import { recordOwnFailure } from "./email-suppression.js";

// SES delivery events → per-recipient status. Positive events upgrade only
// (never downgrade clicked→delivered); bounce/complaint are terminal and also
// suppress the address so future campaigns skip it. Opens are not tracked, so
// an Open event maps to nothing. Pure mapping split out for unit testing;
// applySesEvent does the DB write.

export type RecipientStatus =
  | "queued"
  | "suppressed"
  | "sent"
  | "delivered"
  | "clicked"
  | "bounced"
  | "complained"
  | "failed";

const RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, clicked: 3 };
const TERMINAL = new Set<RecipientStatus>(["bounced", "complained", "failed"]);

/** Given the stored status and an incoming one, the status to store. */
export function nextStatus(current: RecipientStatus, incoming: RecipientStatus): RecipientStatus {
  if (TERMINAL.has(current)) return current; // already terminal — hold
  if (incoming === "bounced" || incoming === "complained" || incoming === "failed") return incoming;
  return (RANK[incoming] ?? 0) > (RANK[current] ?? 0) ? incoming : current;
}

/** Map an SES eventType → our status + whether the address should be suppressed. */
export function mapSesEvent(eventType: string, bounceType?: string): { status: RecipientStatus | null; suppress?: "bounce" | "complaint" } {
  switch (eventType) {
    case "Delivery":
      return { status: "delivered" };
    case "Click":
      return { status: "clicked" };
    case "Send":
      return { status: "sent" };
    case "Bounce":
      // Only permanent (hard) bounces suppress; transient bounces are recorded.
      return bounceType === "Permanent" ? { status: "bounced", suppress: "bounce" } : { status: "bounced" };
    case "Complaint":
      return { status: "complained", suppress: "complaint" };
    case "Reject":
    case "RenderingFailure":
      return { status: "failed" };
    default:
      return { status: null };
  }
}

/** `destination` is who the message was sent to (`mail.destination`);
 *  `recipients` are the addresses SES names on a bounce or complaint. */
export type SesEvent = { eventType: string; messageId?: string; bounceType?: string; complaintType?: string; recipients?: string[]; destination?: string[] };

/**
 * Whom a failed service email lists. Only an address the message was sent to:
 * SES can name the address mail was forwarded on to. A complaint often names
 * every recipient at that provider, so it lists someone only when the message
 * had one recipient.
 */
function failedAddresses(ev: SesEvent, reason: "bounce" | "complaint"): string[] {
  const sentTo = (ev.destination ?? []).map((a) => a.trim().toLowerCase());
  if (reason === "complaint" && sentTo.length !== 1) return [];
  const named = new Set((ev.recipients ?? []).map((a) => a.trim().toLowerCase()));
  return sentTo.filter((a) => named.has(a));
}

/** Apply one SES event to the recipient(s) with that provider message id. */
export async function applySesEvent(ev: SesEvent): Promise<{ updated: number }> {
  const m = mapSesEvent(ev.eventType, ev.bounceType);
  if (!m.status || !ev.messageId) return { updated: 0 };
  // "Not spam" is someone taking the message out of their spam folder.
  if (ev.eventType === "Complaint" && ev.complaintType === "not-spam") return { updated: 0 };
  const rows = await db
    .select({ id: emailRecipients.id, status: emailRecipients.status, email: emailRecipients.email })
    .from(emailRecipients)
    .where(eq(emailRecipients.providerMessageId, ev.messageId));
  const now = new Date();
  let updated = 0;
  for (const r of rows) {
    const next = nextStatus(r.status as RecipientStatus, m.status);
    await db
      .update(emailRecipients)
      .set({ status: next, lastEventAt: now, ...(m.status === "clicked" ? { clickedAt: now } : {}) })
      .where(eq(emailRecipients.id, r.id));
    updated += 1;
  }
  if (m.suppress) {
    // A campaign's address is its recipient row's. A service email has no row,
    // so it is read off the event.
    for (const email of rows.length ? rows.map((r) => r.email) : failedAddresses(ev, m.suppress)) {
      await recordOwnFailure(email, m.suppress);
    }
  }
  return { updated };
}
