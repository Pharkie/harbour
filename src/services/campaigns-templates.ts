import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { emailCampaignTemplates } from "../db/schema/index.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { recordAudit } from "./audit.js";
import type { EmailBlock } from "./email-templates.js";

// Saved campaign templates.

// ── Saved templates ────────────────────────────────────────────────────────
// A named, reusable subject + block set. Pure content — audience/recipients are
// always chosen per send, never stored on a template.
export type TemplateSummary = { id: string; name: string; updatedAt: string };
export type CampaignTemplate = { id: string; name: string; subject: string; blocks: EmailBlock[] };

/** Templates the composer can start from (name + when last saved). */
export async function listCampaignTemplates(actor: Actor): Promise<TemplateSummary[]> {
  assertSection(actor, "emails", "read");
  const rows = await db
    .select({ id: emailCampaignTemplates.id, name: emailCampaignTemplates.name, updatedAt: emailCampaignTemplates.updatedAt })
    .from(emailCampaignTemplates)
    .orderBy(emailCampaignTemplates.name);
  return rows.map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt.toISOString() }));
}

/** A single template's content, to load into the composer. */
export async function getCampaignTemplate(actor: Actor, id: string): Promise<CampaignTemplate | null> {
  assertSection(actor, "emails", "read");
  if (!UUID_RE.test(id)) return null;
  const [t] = await db.select().from(emailCampaignTemplates).where(eq(emailCampaignTemplates.id, id)).limit(1);
  return t ? { id: t.id, name: t.name, subject: t.subject, blocks: t.blocks ?? [] } : null;
}

/** Save a template (create, or update by id). Name required. */
export async function saveCampaignTemplate(
  actor: Actor,
  input: { id?: string; name: string; subject: string; blocks: EmailBlock[] },
): Promise<{ id: string }> {
  assertSection(actor, "emails", "write");
  const name = input.name.trim();
  if (!name) throw new ServiceError("invalid", "A template name is required.");
  const subject = input.subject.trim();
  const blocks = input.blocks ?? [];
  if (input.id) {
    if (!UUID_RE.test(input.id)) throw new ServiceError("not_found", "Unknown template");
    const [t] = await db.select({ id: emailCampaignTemplates.id }).from(emailCampaignTemplates).where(eq(emailCampaignTemplates.id, input.id)).limit(1);
    if (!t) throw new ServiceError("not_found", "Unknown template");
    await db.update(emailCampaignTemplates).set({ name, subject, blocks, updatedAt: new Date() }).where(eq(emailCampaignTemplates.id, input.id));
    return { id: input.id };
  }
  const [row] = await db.insert(emailCampaignTemplates).values({ name, subject, blocks, createdBy: actor?.id ?? null }).returning({ id: emailCampaignTemplates.id });
  return { id: row!.id };
}

/** Delete a template. */
export async function deleteCampaignTemplate(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "emails", "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "Unknown template");
  const gone = await db.delete(emailCampaignTemplates).where(eq(emailCampaignTemplates.id, id)).returning({ name: emailCampaignTemplates.name });
  if (gone.length > 0) await recordAudit({ actor, action: "campaign.template_deleted", subjectLabel: gone[0]!.name, detail: { templateId: id } });
}
