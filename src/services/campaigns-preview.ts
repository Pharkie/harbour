import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { emailCampaigns, members } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { renderCampaign, type EmailBlock } from "./email-templates.js";
import { sendSes } from "./ses.js";
import { normaliseTestRecipients } from "../lib/test-recipients.js";
import { campaignViewUrl } from "./campaigns-drafts.js";

// Rendering a campaign to view in a browser, the editor's preview, and test sends.

/** Public "view in browser": render a sent campaign's HTML by id (no recipient
 *  data, no unsubscribe token — it's the generic browser copy). Null if unknown
 *  or still a draft. */
export async function renderCampaignForView(campaignId: string): Promise<{ subject: string; html: string } | null> {
  if (!UUID_RE.test(campaignId)) return null;
  const [camp] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
  if (!camp || camp.status === "draft") return null;
  const { html } = renderCampaign({
    subject: camp.subject,
    blocks: camp.blocks ?? undefined,
    // 🛑 THE MARKETING FOOTER, WITHOUT ITS LINKS. Each member's copy carried
    // their own unsubscribe and preferences links (drainCampaign), which are
    // tokens for one person, so this shared page cannot. With no footer links
    // at all the frame says "This is a service email, so it has no unsubscribe
    // link", which a campaign never is. An empty set gives the line the email
    // itself carried, and no links.
    footerLinks: {},
    viewUrl: campaignViewUrl(camp.id),
  });
  return { subject: camp.subject, html };
}

export type ComposeInput = { subject: string; blocks?: EmailBlock[]; toEmails?: string[] };

/** Render the composed blocks inside the locked frame, for the live preview. The
 *  unsubscribe/view links show (so staff see the full standard) but are inert
 *  (#) — there's no campaign or recipient yet. Admin only. */
export function previewCampaign(actor: Actor, input: ComposeInput): { html: string } {
  assertSection(actor, "emails", "read");
  const { html } = renderCampaign({
    subject: input.subject.trim() || "(no subject yet)",
    blocks: input.blocks,
    footerLinks: { unsubscribe: { url: "#", label: "these emails" }, preferencesUrl: "#" },
    viewUrl: "#",
  });
  return { html };
}

/** Send the composed message to test recipients (the acting admin's own
 *  address by default), so they see the real thing in an inbox before the live
 *  send. Dormant until SES is configured (then it returns
 *  { ok:false, reason:'not_configured' }). */
export async function sendTestCampaign(actor: Actor, input: ComposeInput): Promise<{ ok: boolean; reason?: string; to?: string }> {
  assertSection(actor, "emails", "write");
  if (!actor?.id) return { ok: false, reason: "no_account" };
  // 🛑 A KEY'S TEST GOES TO ITS OWNER ALONE, whatever its caller passes.
  if (actor.viaKey && (input.toEmails?.length ?? 0) > 0) throw new ServiceError("forbidden", "A test sent with an API key goes to the key owner's own address only.");
  // Recipients: the explicit list (picked members / typed addresses), else the
  // acting admin's own address. Validated + de-duped + capped by the one rule
  // the picker itself uses (lib/test-recipients.ts).
  let emails = normaliseTestRecipients(input.toEmails ?? []);
  if (emails.length === 0) {
    const [me] = await db.select({ email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
    if (!me?.email) return { ok: false, reason: "no_account" };
    emails = [me.email];
  }
  const rendered = renderCampaign({
    subject: input.subject.trim() || "(no subject)",
    blocks: input.blocks,
    footerLinks: { unsubscribe: { url: "#", label: "these emails" }, preferencesUrl: "#" },
    viewUrl: "#",
  });
  let lastFail: string | undefined;
  for (const to of emails) {
    const res = await sendSes({ to, subject: `[Test] ${input.subject.trim()}`, text: rendered.text, html: rendered.html });
    // `withheld`: EMAIL_ONLY_TO does not let this address through.
    if (!res.ok) lastFail = res.reason;
    else if (res.withheld) lastFail = "withheld";
  }
  return lastFail ? { ok: false, reason: lastFail, to: emails.join(", ") } : { ok: true, to: emails.join(", ") };
}
