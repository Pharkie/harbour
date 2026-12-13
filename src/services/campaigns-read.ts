import { desc, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { toCsv } from "../lib/csv.js";
import { recipientOutcome } from "../lib/campaign-outcome.js";
import { UUID_RE } from "../lib/ids.js";
import { emailCampaigns, emailRecipients, members } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { recordAudit } from "./audit.js";
import { campaignBodyText } from "./email-templates.js";
import { DEFAULT_CAMPAIGN_CATEGORY, isEmailCategory } from "../lib/email-prefs.js";
import { nameOf } from "../lib/member-name.js";
import { liveViewReach } from "./campaigns-audience.js";
import { orgFileName } from "../lib/org.js";

// Reading campaigns: the list, one campaign with its recipients, and the
// recipients export.

export type CampaignSummary = {
  id: string;
  subject: string;
  segment: string;
  status: string;
  recipientCount: number;
  suppressedCount: number;
  sent: number;
  clicked: number;
  booked: number;
  sentBy: string | null;
  sentAt: string | null;
  scheduledAt: string | null;
  createdAt: string;
};

export async function actorLabel(actor: Actor): Promise<string> {
  if (actor?.id) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, actor.id)).limit(1);
    if (m) return nameOf(m);
  }
  return "Harbour staff";
}

/**
 * What the Emails list and a campaign's own page both call "Delivered".
 *
 * 🛑 'sent' IS NOT IN HERE. 'sent' means SES accepted the message; delivery is
 * confirmed later by a separate event and may never come. Counting it would
 * inflate the figure by exactly the messages whose fate is unknown, the
 * population the number exists to expose.
 *
 * 'clicked' stays: it implies the message arrived. One definition for the
 * per-campaign and the list roll-ups (docs/reports.md).
 */
const DELIVERED = sql`${emailRecipients.status} in ('delivered','clicked')`;

// Rolled-up per-campaign delivery stats from the recipient rows.
async function recipientStats(campaignId: string): Promise<{ sent: number; clicked: number }> {
  const [stats] = await db
    .select({
      sent: sql<number>`count(*) filter (where ${DELIVERED})::int`,
      clicked: sql<number>`count(*) filter (where ${emailRecipients.clickedAt} is not null)::int`,
    })
    .from(emailRecipients)
    .where(eq(emailRecipients.campaignId, campaignId));
  return { sent: stats?.sent ?? 0, clicked: stats?.clicked ?? 0 };
}

function toSummary(c: typeof emailCampaigns.$inferSelect, stats: { sent: number; clicked: number }): CampaignSummary {
  return {
    id: c.id,
    subject: c.subject,
    segment: c.segment,
    status: c.status,
    recipientCount: c.recipientCount,
    suppressedCount: c.suppressedCount,
    sent: stats.sent,
    clicked: stats.clicked,
    booked: c.convertedCount,
    sentBy: c.sentBy,
    sentAt: c.sentAt ? c.sentAt.toISOString() : null,
    scheduledAt: c.scheduledAt ? c.scheduledAt.toISOString() : null,
    createdAt: c.createdAt.toISOString(),
  };
}

/** All campaigns, newest first, with rolled-up recipient stats. */
export async function listCampaigns(actor: Actor): Promise<CampaignSummary[]> {
  assertSection(actor, "emails", "read");
  const rows = await db.select().from(emailCampaigns).orderBy(desc(emailCampaigns.createdAt));
  if (rows.length === 0) return [];
  // One grouped roll-up for every campaign, not a stats query per row.
  const statRows = await db
    .select({
      campaignId: emailRecipients.campaignId,
      sent: sql<number>`count(*) filter (where ${DELIVERED})::int`,
      clicked: sql<number>`count(*) filter (where ${emailRecipients.clickedAt} is not null)::int`,
    })
    .from(emailRecipients)
    .groupBy(emailRecipients.campaignId);
  const byId = new Map(statRows.map((s) => [s.campaignId, { sent: s.sent, clicked: s.clicked }]));
  // 🛑 A SCHEDULED DRAFT SHOWS WHO IT WOULD REACH TODAY, the figure the
  // journal's and the conference's own screens show for the same email
  // (`listCalls` in services/scheduled-emails.ts), not the count from the day
  // it was scheduled. Scheduled drafts on a saved view only: they are the ones
  // that will go without anybody opening them again.
  const cache = new Map<string, Promise<number | null>>();
  const live = new Map<string, number>();
  for (const c of rows) {
    if (c.status !== "draft" || !c.scheduledAt || !c.audienceViewId) continue;
    const reach = await liveViewReach(c.audienceViewId, isEmailCategory(c.category) ? c.category : DEFAULT_CAMPAIGN_CATEGORY, cache);
    if (reach != null) live.set(c.id, reach);
  }
  return rows.map((c) => ({ ...toSummary(c, byId.get(c.id) ?? { sent: 0, clicked: 0 }), recipientCount: live.get(c.id) ?? c.recipientCount }));
}

/**
 * One recipient as the campaign page lists them: who, and whether it reached
 * them. 🛑 NOT whether they followed a link or booked through one (decision 7,
 * #817): the status is `recipientOutcome`, and the clicks and bookings are the
 * campaign's counts only.
 */
export type CampaignRecipientRow = {
  id: string;
  memberId: string | null;
  /** Joined member name; null when the member was deleted (email remains). */
  name: string | null;
  email: string;
  status: string;
};

export type CampaignView = CampaignSummary & {
  /** Readable body text, from the blocks. */
  messageText: string;
  recipients: CampaignRecipientRow[];
};

/** One campaign with its message body and the per-recipient outcomes (delivery,
 *  never clicks: `CampaignRecipientRow`). */
export async function getCampaign(actor: Actor, id: string): Promise<CampaignView | null> {
  assertSection(actor, "emails", "read");
  if (!UUID_RE.test(id)) return null;
  const [c] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!c) return null;
  const stats = await recipientStats(c.id);
  const recips = await db
    .select({
      id: emailRecipients.id,
      memberId: emailRecipients.memberId,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: emailRecipients.email,
      status: emailRecipients.status,
    })
    .from(emailRecipients)
    .leftJoin(members, eq(emailRecipients.memberId, members.id))
    .where(eq(emailRecipients.campaignId, c.id))
    .orderBy(members.lastName, emailRecipients.email);
  return {
    ...toSummary(c, stats),
    messageText: campaignBodyText(c.blocks ?? []),
    recipients: recips.map((r) => ({
      id: r.id,
      memberId: r.memberId,
      name: nameOf(r) || null,
      email: r.email,
      status: recipientOutcome(r.status),
    })),
  };
}



/**
 * A campaign's recipients as a CSV: the rows the page shows under its filter,
 * in its order. Built here, not in the browser, so the file and its Activity
 * line are one operation and the cells go through the shared writer
 * (services/exports.ts). Same gate as the page.
 */
export async function exportCampaignRecipients(actor: Actor, campaignId: string, ids: readonly string[]): Promise<{ filename: string; csv: string; count: number }> {
  const c = await getCampaign(actor, campaignId);
  if (!c) throw new ServiceError("not_found", "Unknown campaign");
  const wanted = new Set(ids);
  const rows = c.recipients.filter((r) => wanted.has(r.id));
  const csv = toCsv(
    ["Name", "Email", "Status"],
    rows.map((r) => [r.name, r.email, r.status]),
  );
  await recordAudit({ actor, action: "export.campaign_recipients", subjectLabel: c.subject, detail: { campaignId: c.id, rows: rows.length } });
  return { filename: orgFileName("campaign-recipients.csv"), csv, count: rows.length };
}
