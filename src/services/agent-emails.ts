
import { and, desc, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, emailCampaigns, emailCampaignTemplates, emailRecipients } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { fullDateTime } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { assertVisible, lookalikesIn } from "./agent-changes.js";
import { BODY_SHOWN, heldBodyText } from "./agent-wide-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import type { EmailBlock } from "./email-templates.js";

// EMAILS' HELD WRITES THROUGH A KEY (phase 3a, as services/agent-committee.ts):
// what the Emails screens do that can't be undone or sends email, one act
// each, every one held for the key's owner. A draft deleted, a template
// deleted, a send cancelled for good, a paused send resumed or a countdown
// skipped. Each goes through the screen's own service (services/campaigns.ts),
// so its gate (Emails at Edit), its refusals and its Activity line are the
// screen's; the card is read from Harbour's records, with a snapshot of what
// the owner was shown.
//
// Who a campaign went to (`campaign_recipients`) is a held read, built in
// services/mcp-emails.ts with `assertRecipientsCall` below.

const emailInHarbour = (id: string): string => `${baseUrl()}/admin/emails/${id}`;
const NO_CAMPAIGN = "No such campaign: list_campaigns lists them by id.";
const NO_TEMPLATE = "No such template: campaign_templates lists them by id.";

type Campaign = typeof emailCampaigns.$inferSelect;

async function campaignOf(id: string | null | undefined): Promise<Campaign | null> {
  if (!id || !UUID_RE.test(id)) return null;
  const [c] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  return c ?? null;
}

/** How far its send has got: messages that left, and those still queued. */
async function progressOf(id: string): Promise<{ sent: number; queued: number }> {
  const [row] = await db
    .select({
      sent: sql<number>`count(*) filter (where ${emailRecipients.sentAt} is not null)`,
      queued: sql<number>`count(*) filter (where ${emailRecipients.status} = 'queued')`,
    })
    .from(emailRecipients)
    .where(eq(emailRecipients.campaignId, id));
  return { sent: Number(row?.sent ?? 0), queued: Number(row?.queued ?? 0) };
}

/** Was its last pause the halt of a key that was stopped (`haltKeySends`)? */
async function lastPause(id: string): Promise<{ by: string; at: Date; withKey: boolean } | null> {
  const [row] = await db
    .select({ by: auditLog.actorLabel, at: auditLog.createdAt, detail: auditLog.detail })
    .from(auditLog)
    .where(and(eq(auditLog.action, "campaign.paused"), sql`${auditLog.detail}->>'campaignId' = ${id}`))
    .orderBy(desc(auditLog.createdAt))
    .limit(1);
  return row ? { by: row.by, at: row.at, withKey: Boolean((row.detail as { stoppedWithKey?: boolean } | null)?.stoppedWithKey) } : null;
}

// ── Deleting a draft ─────────────────────────────────────────────────────────

/** May `actor` delete this draft? Emails at Edit, a draft that is not
 *  scheduled, or a send cancelled before anything left (the service's own
 *  rule, `deleteCampaign`). */
export async function assertDraftDelete(actor: Actor, id: string): Promise<Campaign> {
  assertSection(actor, "emails", "write");
  const c = await campaignOf(id);
  if (!c) throw new ServiceError("not_found", NO_CAMPAIGN);
  if (c.status === "draft" && c.scheduledAt) throw new ServiceError("invalid", `This email is scheduled for ${fullDateTime(c.scheduledAt)}: take it off its schedule first (stop_send). Nothing was deleted.`);
  if (c.status !== "draft" && c.status !== "cancelled") throw new ServiceError("invalid", "This email has been sent, or is sending, so it stays as the record of what people received. Nothing was deleted.");
  if (c.status === "cancelled" && (await progressOf(c.id)).sent > 0) throw new ServiceError("invalid", "Some of this email went before it was cancelled, so it stays as the record of what people received. Nothing was deleted.");
  return c;
}

export async function deleteDraftForKey(actor: Actor, id: string): Promise<{ subject: string }> {
  const c = await assertDraftDelete(actor, id);
  const { deleteCampaign } = await import("./campaigns.js");
  await deleteCampaign(actor, id);
  return { subject: c.subject };
}

// ── Deleting a template ──────────────────────────────────────────────────────

async function templateOf(id: string | null | undefined) {
  if (!id || !UUID_RE.test(id)) return null;
  const [t] = await db.select().from(emailCampaignTemplates).where(eq(emailCampaignTemplates.id, id)).limit(1);
  return t ?? null;
}

export async function assertTemplateDelete(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "emails", "write");
  if (!(await templateOf(id))) throw new ServiceError("not_found", NO_TEMPLATE);
}

export async function deleteTemplateForKey(actor: Actor, id: string): Promise<void> {
  await assertTemplateDelete(actor, id);
  const { deleteCampaignTemplate } = await import("./campaigns.js");
  await deleteCampaignTemplate(actor, id);
}

// ── Cancelling a send for good ───────────────────────────────────────────────

/** May `actor` cancel this send for good? Emails at Edit, and a send under
 *  way or paused. One counting down is stopped with stop_send, which gives
 *  the draft back. */
export async function assertSendCancel(actor: Actor, id: string): Promise<Campaign> {
  assertSection(actor, "emails", "write");
  const c = await campaignOf(id);
  if (!c) throw new ServiceError("not_found", NO_CAMPAIGN);
  if (c.status === "starting") throw new ServiceError("invalid", "This send is still counting down: stop_send stops it before anything leaves and gives the draft back.");
  if (c.status !== "sending" && c.status !== "paused") throw new ServiceError("invalid", "This email is not sending or paused, so there is nothing to cancel.");
  return c;
}

export async function cancelSendForKey(actor: Actor, id: string): Promise<{ cancelled: number }> {
  await assertSendCancel(actor, id);
  const { cancelCampaign } = await import("./campaigns.js");
  const done = await cancelCampaign(actor, id);
  return { cancelled: done.cancelled };
}

// ── Resuming a send, or starting it now ─────────────────────────────────────

/** May `actor` resume this send, or skip its countdown? Emails at Edit, a
 *  send paused or counting down, and words the owner can read whole, as for
 *  send_campaign. */
export async function assertSendResume(actor: Actor, id: string): Promise<{ camp: Campaign; does: "resume" | "start" }> {
  assertSection(actor, "emails", "write");
  const c = await campaignOf(id);
  if (!c) throw new ServiceError("not_found", NO_CAMPAIGN);
  if (c.status !== "paused" && c.status !== "starting") throw new ServiceError("invalid", c.status === "sending" ? "This email is already sending." : "This send is not paused or counting down, so there is nothing to resume. A cancelled send can't be resumed.");
  const inHarbour = `resume it in Harbour: ${emailInHarbour(id)}`;
  // 🛑 A SEND STOPPED WITH ITS KEY IS A PERSON'S TO RESUME (`haltKeySends`):
  // another key resuming it would make it its own and send the rest, past the
  // stop. Refused when its last pause was that halt, or its key can no longer
  // send.
  const { keyStopsSend } = await import("./campaigns-schedule.js");
  const stopped = c.status === "paused" && (await lastPause(c.id))?.withKey;
  if (stopped || (c.scheduledByKey && (await keyStopsSend(c.scheduledByKey)))) {
    throw new ServiceError("forbidden", `This send stopped when the key that sent it was paused, narrowed or deleted: a person resumes or cancels it, signed in: ${emailInHarbour(id)}`);
  }
  const blocks: EmailBlock[] = c.blocks ?? [];
  assertVisible("subject", "", c.subject);
  assertVisible("body", "", heldBodyText(blocks));
  if (heldBodyText(blocks).length > BODY_SHOWN) throw new ServiceError("invalid", `This email is too long to show its owner in full (${BODY_SHOWN} characters at most): ${inHarbour}`);
  if (lookalikesIn(`${c.subject}\n${heldBodyText(blocks)}`).size > 0) throw new ServiceError("invalid", `This email has a word that mixes alphabets, or one in punycode: ${inHarbour}`);
  return { camp: c, does: c.status === "paused" ? "resume" : "start" };
}

export async function resumeSendForKey(actor: Actor, id: string): Promise<{ does: "resume" | "start" }> {
  const { does } = await assertSendResume(actor, id);
  const { resumeCampaign, startCampaignNow } = await import("./campaigns.js");
  if (does === "resume") await resumeCampaign(actor, id);
  else await startCampaignNow(actor, id);
  return { does };
}

// ── Who a campaign went to (a held read) ─────────────────────────────────────

/** May `actor` read who this campaign went to? Emails at View, as the
 *  campaign's own page, and a campaign that exists. */
export async function assertRecipientsCall(actor: Actor, body: Record<string, unknown>): Promise<Campaign> {
  assertSection(actor, "emails", "read");
  const c = await campaignOf(typeof body.campaign_id === "string" ? body.campaign_id : null);
  if (!c) throw new ServiceError("not_found", NO_CAMPAIGN);
  return c;
}

