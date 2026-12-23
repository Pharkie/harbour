import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { emailCampaigns, events, eventProposalCalls, journalIssueCalls, journalIssues } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import type { EmailBlock } from "./email-templates.js";
import { isAllowedSender } from "../lib/email-senders.js";
import { putObject } from "./storage.js";
import { downscaleImage, type Downscaled } from "./image.js";
import { DEFAULT_CAMPAIGN_CATEGORY, isEmailCategory, type EmailCategory } from "../lib/email-prefs.js";
import { conferenceCallTemplate } from "../lib/conference-calls.js";
import { issueName } from "../lib/issue-name.js";
import { callTemplate } from "../lib/journal-calls.js";
import { audienceCountForMembers, listAudiences, parseAudienceKey, audienceKeyOf } from "./campaigns-audience.js";
import { scheduleDigest, liveReach } from "./campaigns-schedule.js";

// Campaign drafts: images, saving a draft, journal and conference call
// campaigns, and loading a draft into the editor.

const BASE_URL = baseUrl();

/** Per-campaign "view in browser" URL (public, renders the campaign in the frame). */
export const campaignViewUrl = (campaignId: string): string => `${BASE_URL}/emails/view/${campaignId}`;

// ── Newsletter image blocks ────────────────────────────────────────────────
export const CAMPAIGN_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const MAX_CAMPAIGN_IMAGE_BYTES = 8 * 1024 * 1024; // accept large originals; we shrink them
const MAX_IMAGE_WIDTH = 1200; // retina for the ~600px email column; never upscale

/**
 * Store an uploaded image for a newsletter block. We never store the raw upload:
 * it's re-encoded to an email/web-ready file — capped at 1200px wide, metadata
 * stripped, JPEG recompressed (q82) — so a 6 MB phone photo doesn't ship in an
 * email. JPEG stays JPEG; everything else (PNG/WebP/GIF, may be transparent) →
 * PNG. Returns an absolute public URL (emails need a full URL). Admin only.
 */
export async function uploadCampaignImage(actor: Actor, bytes: Uint8Array, contentType: string): Promise<{ url: string } | { error: string }> {
  assertSection(actor, "emails", "write");
  if (!CAMPAIGN_IMAGE_TYPES.includes(contentType)) return { error: "Use a JPEG, PNG, WebP or GIF image." };
  if (bytes.length > MAX_CAMPAIGN_IMAGE_BYTES) return { error: "Image too large (max 8 MB)." };

  let down: Downscaled;
  try {
    down = await downscaleImage(bytes, contentType, MAX_IMAGE_WIDTH);
  } catch {
    return { error: "Couldn't process that image — try a JPEG or PNG." };
  }

  const file = `${crypto.randomUUID()}.${down.ext}`;
  const ok = await putObject(`campaign-images/${file}`, down.bytes, down.contentType);
  return ok ? { url: `${BASE_URL}/campaign-images/${file}` } : { error: "Upload failed — try again." };
}

export type SaveDraftInput = { id?: string; subject: string; blocks: EmailBlock[]; audienceKey?: string | null; audienceMemberIds?: string[]; category?: string; testEmails?: string[]; fromAddress?: string | null; respectOptOut?: boolean };
export type CampaignDraft = { id: string; subject: string; blocks: EmailBlock[]; audienceKey: string | null; audienceMemberIds: string[]; category: EmailCategory; status: string; segment: string; recipientCount: number; testEmails: string[]; scheduledAt: string | null; fromAddress: string | null; respectOptOut: boolean; call: CallCampaign | null };

/**
 * The scheduled email a campaign belongs to, when it is one: an issue's call
 * for contributions (services/journal-calls.ts) or a conference's call for
 * proposals (services/conference-calls.ts).
 *
 * 🛑 THE COMPOSER DOES NOT EDIT ONE. Both send the template's words, poured
 * again when they fire, so a paragraph added here would be silently replaced
 * on the day. The composer shows the draft read-only, naming where it is set,
 * and `saveDraft` refuses it. "Cancel schedule" stays: one click stops a group
 * send nobody is watching go out.
 */
export type CallCampaign = {
  kind: "journal" | "conference";
  /** The issue's or the event's id, for the link to where it is set. */
  ownerId: string;
  /** "Journal of Example Studies 38.1", or the conference's title. */
  ownerLabel: string;
  /** The event's category, for whether the reader may open it; null for an issue. */
  ownerCategory: string | null;
  /** The catalogued email whose words it sends. */
  systemEmailKey: string;
};

export async function callCampaignOf(campaignId: string): Promise<CallCampaign | null> {
  if (!UUID_RE.test(campaignId)) return null;
  const [j] = await db
    .select({ kind: journalIssueCalls.kind, issueId: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number })
    .from(journalIssueCalls)
    .innerJoin(journalIssues, eq(journalIssues.id, journalIssueCalls.issueId))
    .where(eq(journalIssueCalls.campaignId, campaignId))
    .limit(1);
  if (j) return { kind: "journal", ownerId: j.issueId, ownerLabel: issueName(j), ownerCategory: null, systemEmailKey: callTemplate(j.kind).systemEmailKey };
  const [c] = await db
    .select({ kind: eventProposalCalls.kind, eventId: events.id, title: events.title, category: events.category })
    .from(eventProposalCalls)
    .innerJoin(events, eq(events.id, eventProposalCalls.eventId))
    .where(eq(eventProposalCalls.campaignId, campaignId))
    .limit(1);
  if (c) return { kind: "conference", ownerId: c.eventId, ownerLabel: c.title, ownerCategory: c.category, systemEmailKey: conferenceCallTemplate(c.kind).systemEmailKey };
  return null;
}

/** Create or update a DRAFT campaign — work-in-progress you can leave and come
 *  back to. Only drafts are editable; a sent campaign is immutable. */
export async function saveDraft(actor: Actor, input: SaveDraftInput): Promise<{ id: string }> {
  assertSection(actor, "emails", "write");
  const subject = input.subject.trim();
  const blocks = input.blocks ?? []; // keep everything (incl. empty blocks) so the draft round-trips
  const testEmails = input.testEmails ?? [];
  const category: EmailCategory = isEmailCategory(input.category) ? input.category : DEFAULT_CAMPAIGN_CATEGORY;
  // From-identity: only a mailbox on the allowlist is stored; anything else → default sender.
  const fromAddress = input.fromAddress && isAllowedSender(input.fromAddress) ? input.fromAddress : null;
  // Respecting consent is the default and is FORCED for bulk (view/event) sends —
  // only an ad-hoc, hand-picked list may opt out of the marketing gate (for an
  // essential/transactional notice). Suppression is applied either way downstream.
  const respectOptOut = input.audienceKey === "members" ? input.respectOptOut !== false : true;
  // Resolve the audience (saved view OR past event) for the stored name + count. The
  // count is category-aware (what would actually send) so the composer is honest.
  let segment = "";
  let recipientCount = 0;
  let audienceViewId: string | null = null;
  let audienceEventId: string | null = null;
  let audienceMemberIds: string[] | null = null;
  if (input.audienceKey === "members") {
    // Ad-hoc individuals: keep only valid ids; count reflects what would send.
    const ids = (input.audienceMemberIds ?? []).filter((x) => UUID_RE.test(x));
    audienceMemberIds = ids.length ? ids : null;
    if (audienceMemberIds) {
      segment = `${audienceMemberIds.length} selected ${audienceMemberIds.length === 1 ? "person" : "people"}`;
      recipientCount = await audienceCountForMembers(audienceMemberIds, true, respectOptOut, category);
    }
  } else {
    const parsed = parseAudienceKey(input.audienceKey);
    if (parsed) {
      const aud = (await listAudiences(actor, category)).find((a) => a.key === input.audienceKey);
      if (aud) {
        segment = aud.name;
        if (parsed.kind === "view") audienceViewId = parsed.id;
        else audienceEventId = parsed.id;
        // 🛑 THE NUMBER `listAudiences` JUST COMPUTED, not a second computation
        // of it: a second derivation doubles the cost of every draft save and
        // can disagree with the picker's figure (see `audiencesFor`). One
        // expression cannot disagree with itself.
        recipientCount = aud.count;
      }
    }
  }
  if (input.id) {
    if (!UUID_RE.test(input.id)) throw new ServiceError("not_found", "Unknown draft");
    const [c] = await db.select({ status: emailCampaigns.status, scheduledAt: emailCampaigns.scheduledAt }).from(emailCampaigns).where(eq(emailCampaigns.id, input.id)).limit(1);
    if (!c) throw new ServiceError("not_found", "Unknown draft");
    if (c.status !== "draft") throw new ServiceError("invalid", "This campaign has already been sent — it can't be edited.");
    const call = await callCampaignOf(input.id);
    if (call) throw new ServiceError("invalid", `This email's words come from its template, and its date from ${call.ownerLabel}.`);
    const values = { subject, blocks, category, segment, recipientCount, audienceViewId, audienceEventId, audienceMemberIds, testEmails, fromAddress, respectOptOut };
    // A person signed in may edit a scheduled email: what it will send is now this.
    const scheduledDigest = c.scheduledAt ? scheduleDigest(values, c.scheduledAt) : null;
    const scheduledRecipients = c.scheduledAt ? await liveReach(values) : null;
    const [saved] = await db.update(emailCampaigns).set({ ...values, scheduledDigest, scheduledRecipients })
      .where(and(eq(emailCampaigns.id, input.id), eq(emailCampaigns.status, "draft")))
      .returning({ id: emailCampaigns.id });
    if (!saved) throw new ServiceError("invalid", "This campaign has already been sent — it can't be edited.");
    return { id: input.id };
  }
  const [camp] = await db.insert(emailCampaigns).values({ subject, blocks, category, segment, recipientCount, audienceViewId, audienceEventId, audienceMemberIds, testEmails, fromAddress, respectOptOut, status: "draft" }).returning({ id: emailCampaigns.id });
  return { id: camp!.id };
}


/**
 * One change to a draft's blocks, made to the blocks as they stand when it is
 * written, with the row held: what somebody else saved meanwhile stays.
 *
 * 🛑 UNSCHEDULED DRAFTS ONLY, and the schedule's digest is never written. A
 * schedule made while this waits carries the old blocks' digest, so it does not
 * send (services/campaigns-send.ts `runScheduledSend`).
 */
export async function changeDraftBlocks(actor: Actor, id: string, change: (blocks: EmailBlock[]) => EmailBlock[]): Promise<{ subject: string }> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown draft");
  const call = await callCampaignOf(id);
  if (call) throw new ServiceError("invalid", `This email's words come from its template, and its date from ${call.ownerLabel}.`);
  return db.transaction(async (tx) => {
    const [c] = await tx
      .select({ subject: emailCampaigns.subject, status: emailCampaigns.status, scheduledAt: emailCampaigns.scheduledAt, blocks: emailCampaigns.blocks })
      .from(emailCampaigns)
      .where(eq(emailCampaigns.id, id))
      .for("update");
    if (!c) throw new ServiceError("not_found", "Unknown draft");
    if (c.status !== "draft") throw new ServiceError("invalid", "This campaign has already been sent — it can't be edited.");
    if (c.scheduledAt) throw new ServiceError("invalid", "This email is scheduled to send, so it can't be changed here.");
    await tx.update(emailCampaigns).set({ blocks: change(c.blocks ?? []) }).where(eq(emailCampaigns.id, id));
    return { subject: c.subject };
  });
}

/** Load a campaign's editable state (drafts, for the composer). */
export async function getCampaignForEdit(actor: Actor, id: string): Promise<CampaignDraft | null> {
  assertSection(actor, "emails", "read");
  if (!UUID_RE.test(id)) return null;
  const [c] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, id)).limit(1);
  if (!c) return null;
  return { id: c.id, subject: c.subject, blocks: c.blocks ?? [], audienceKey: audienceKeyOf(c), category: isEmailCategory(c.category) ? c.category : DEFAULT_CAMPAIGN_CATEGORY, status: c.status, segment: c.segment, recipientCount: c.recipientCount, testEmails: c.testEmails ?? [], scheduledAt: c.scheduledAt ? c.scheduledAt.toISOString() : null, fromAddress: c.fromAddress ?? null, audienceMemberIds: c.audienceMemberIds ?? [], respectOptOut: c.respectOptOut, call: await callCampaignOf(c.id) };
}
