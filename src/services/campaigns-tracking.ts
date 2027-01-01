import { eq, sql, isNull, and } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { emailCampaigns, emailRecipients, members } from "../db/schema/index.js";
import { keptRecordId } from "./member-kept.js";

// Recording what a campaign led to: conversions and unsubscribes.

/**
 * Attribute a booking to a campaign: if this member was a recipient and hasn't
 * already converted, mark them converted and bump the campaign's count. Called
 * from the booking endpoint when the booker arrived with a campaign ref (?cref).
 * Idempotent — only the first booking per recipient counts. UUID-guarded.
 */
export async function recordConversion(campaignId: string, memberId: string): Promise<void> {
  if (!UUID_RE.test(campaignId) || !UUID_RE.test(memberId)) return;
  const updated = await db
    .update(emailRecipients)
    .set({ convertedAt: new Date() })
    .where(and(eq(emailRecipients.campaignId, campaignId), eq(emailRecipients.memberId, memberId), isNull(emailRecipients.convertedAt)))
    .returning({ id: emailRecipients.id });
  if (updated.length > 0) {
    await db
      .update(emailCampaigns)
      .set({ convertedCount: sql`${emailCampaigns.convertedCount} + 1` })
      .where(eq(emailCampaigns.id, campaignId));
  }
}

/** One-click unsubscribe: flip the member's marketing consent off. Idempotent. */
export async function recordUnsubscribe(linkId: string): Promise<{ ok: boolean; name?: string }> {
  const memberId = await keptRecordId(linkId);
  const [m] = await db
    .update(members)
    .set({ marketingOptIn: false, unsubscribedAt: new Date() })
    .where(eq(members.id, memberId))
    .returning({ first: members.firstName });
  if (!m) return { ok: false };
  // Push the opt-out straight to Mailchimp rather than waiting for the nightly
  // sync: the whole point is that one unsubscribe holds everywhere, immediately.
  // No-ops when the extension is off. Best-effort — never fail their unsubscribe.
  const { syncMailchimpMember } = await import("./mailchimp-sync.js");
  await syncMailchimpMember(memberId).catch(() => {});
  return { ok: true, name: m.first };
}
