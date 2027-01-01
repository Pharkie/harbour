import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { CAMPAIGN_CATEGORIES, emailCategoryLabel, type EmailCategory } from "../lib/email-prefs.js";
import { DEFAULT_SENDER, EMAIL_SENDERS, isAllowedSender } from "../lib/email-senders.js";
import { baseUrl } from "../lib/env.js";
import { mcpToolRequest } from "../lib/mcp-tools.js";
import { ServiceError } from "./authz.js";
import { changesOf, countPeople, localTime, READ_ONLY, screened, UNTRUSTED, UNTRUSTED_NOTE, untrusted, uuid, WRITE_ARGS, type McpCaller, INLINE_BASE64_MAX, INLINE_NOTE } from "./mcp-shared.js";
import type { EmailBlock } from "./email-templates.js";
import { BLOCK_ACTIONS, blockRef, changedBlocks } from "./agent-campaign-blocks.js";

// THE MCP ENDPOINT'S EMAIL TOOLS (services/mcp.ts): audiences and campaign
// drafts, sending one, and the wording of the emails Harbour
// sends by itself (phase B). Phase 2's ordinary writes:
// changing a draft, stopping a send, a test to the key's owner, saving a
// template. Phase 3a's (services/agent-emails.ts): deleting a draft
// or a template, cancelling a send for good, resuming one, and who a campaign
// went to.

/** A campaign's state as the Emails list shows it: a draft with a send time is scheduled. */
const CAMPAIGN_STATUSES = ["draft", "scheduled", "starting", "sending", "paused", "sent", "failed", "cancelled"] as const;
const campaignStatus = (c: { status: string; scheduledAt: string | null }): string => (c.status === "draft" && c.scheduledAt ? "scheduled" : c.status);

/** The campaign categories by key and label: "event-reminders (Events)". */
const CATEGORY_LIST = CAMPAIGN_CATEGORIES.map((c) => `${c.key} (${c.label})`).join(", ");

/** Text typed with blank lines between paragraphs, as the composer's text blocks. */
const paragraphs = (body: string): EmailBlock[] =>
  body
    .split(/\n\s*\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => ({ type: "text" as const, text }));

/** 🛑 WORDS REPLACE WORDS ONLY: a body sent as text would drop a heading, an
 *  image, a button or a divider without a word said. */
function assertWordsOnly(blocks: EmailBlock[], what: string): void {
  if (blocks.some((b) => b.type !== "text")) {
    const where = what === "draft" ? "change its words part by part, with change_campaign_block" : "change its words in Harbour";
    throw new ServiceError("invalid", `This ${what} has headings, images, buttons or other parts besides paragraphs: ${where}. Nothing was changed.`);
  }
}

/** Why a test did not leave, in plain words. */
function testRefusal(reason: string | undefined): string {
  if (reason === "not_configured") return "Email is not set up on this Harbour, so nothing was sent.";
  if (reason === "withheld") return "This Harbour sends email only to some addresses while it is tested, and the key owner's is not one of them, so nothing was sent.";
  if (reason === "no_account") return "The key's owner has no email address in Harbour, so nothing was sent.";
  return `It could not be sent (${reason ?? "unknown"}).`;
}

/** An 8 MB image as base64. */

/** A part of an email as an agent reads it: its kind, and what was typed into it. */
function shownBlock({ type, ...fields }: EmailBlock): Record<string, unknown> {
  return { block_type: type, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => [k, untrusted(v as string)])) };
}

export function registerEmailTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;

  server.registerTool(
    "email_audiences",
    {
      description: `The audiences an email campaign can go to, by key, with each one's name and how many people it reaches, for a category (${CATEGORY_LIST}; ${CAMPAIGN_CATEGORIES[0]!.key} if none). Makes nothing. Audience names come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { category: z.enum(CAMPAIGN_CATEGORIES.map((c) => c.key) as [string, ...string[]]).optional() },
    },
    (args) =>
      screened(caller, "email_audiences", args, async () => {
        const { listAudiences } = await import("./campaigns.js");
        const category = (args.category ?? CAMPAIGN_CATEGORIES[0]!.key) as EmailCategory;
        const audiences = await listAudiences(actor, category);
        return {
          category,
          categories: CAMPAIGN_CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
          audiences: audiences.map((a) => ({ key: a.key, name: untrusted(a.name), people: a.count })),
        };
      }),
  );

  server.registerTool(
    "list_campaigns",
    {
      description: `Email campaigns, newest first: drafts, scheduled, sending and sent, each with its subject and audience as {"${UNTRUSTED}": ...}, how many it reaches, and for a sent one how many it reached, clicked a link and booked through it. One sending now also says how far it has got. With status, only those. Who one went to is campaign_recipients.`,
      annotations: READ_ONLY,
      inputSchema: { status: z.enum(CAMPAIGN_STATUSES).optional(), limit: z.number().int().min(1).max(200).optional() },
    },
    (args) =>
      screened(caller, "list_campaigns", args, async () => {
        const { activeSends, listCampaigns } = await import("./campaigns.js");
        const [all, active] = await Promise.all([listCampaigns(actor), activeSends(actor)]);
        const progress = new Map(active.map((a) => [a.id, a]));
        const rows = all.map((c) => ({ c, status: campaignStatus(c) })).filter((r) => !args.status || r.status === args.status);
        const shown = rows.slice(0, args.limit ?? 50);
        return {
          total: rows.length,
          campaigns: shown.map(({ c, status }) => {
            const p = progress.get(c.id);
            return {
              id: c.id,
              subject: untrusted(c.subject),
              status,
              audience: untrusted(c.segment),
              recipients: c.recipientCount,
              sends_at: c.scheduledAt,
              sent_at: c.sentAt,
              sent_by: untrusted(c.sentBy),
              ...(c.status === "draft" ? {} : { delivered: c.sent, clicked: c.clicked, booked: c.booked, suppressed: c.suppressedCount }),
              ...(p ? { progress: { total: p.total, sent: p.sent, queued: p.queued, failed: p.failed, cancelled: p.cancelled } } : {}),
              harbour_link: `${baseUrl()}/admin/emails/${c.id}`,
            };
          }),
        };
      }),
  );

  server.registerTool(
    "get_campaign",
    {
      description: `One email campaign by id, from list_campaigns: its subject and words, its category, who it comes from, its audience and how many it reaches, when it sends or sent, and for a sent one how many it reached, clicked a link and booked through it. Typed text comes back as {"${UNTRUSTED}": ...}. Who it went to is campaign_recipients.`,
      annotations: READ_ONLY,
      inputSchema: { campaign_id: uuid },
    },
    (args) =>
      screened(caller, "get_campaign", args, async () => {
        const { getCampaign, getCampaignForEdit } = await import("./campaigns.js");
        const [view, draft] = await Promise.all([getCampaign(actor, args.campaign_id), getCampaignForEdit(actor, args.campaign_id)]);
        if (!view || !draft) throw new ServiceError("not_found", "No such campaign: list_campaigns lists them by id.");
        const status = campaignStatus(view);
        return {
          id: view.id,
          subject: untrusted(view.subject),
          status,
          category: draft.category,
          from_address: draft.fromAddress ?? DEFAULT_SENDER.address,
          words: untrusted(view.messageText),
          // Each part, as change_campaign_block names it.
          blocks: draft.blocks.map((b, position) => ({ position, block_ref: blockRef(b), ...shownBlock(b) })),
          audience: untrusted(view.segment),
          audience_key: draft.audienceKey,
          people_picked_by_hand: draft.audienceMemberIds.length,
          leaves_out_opted_out: draft.respectOptOut,
          recipients: view.recipientCount,
          sends_at: view.scheduledAt,
          sent_at: view.sentAt,
          sent_by: untrusted(view.sentBy),
          ...(view.status === "draft" ? {} : { delivered: view.sent, clicked: view.clicked, booked: view.booked, suppressed: view.suppressedCount }),
          // A call for contributions or proposals: its words and date are set there, not in the composer.
          set_by: draft.call ? { kind: draft.call.kind, name: untrusted(draft.call.ownerLabel) } : null,
          harbour_link: `${baseUrl()}/admin/emails/${view.id}`,
        };
      }),
  );

  server.registerTool(
    "campaign_templates",
    {
      description: `The saved templates an email campaign can start from, by id and name. With template_id, that template's subject and words. Names and words come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { template_id: uuid.optional() },
    },
    (args) =>
      screened(caller, "campaign_templates", args, async () => {
        const { getCampaignTemplate, listCampaignTemplates } = await import("./campaigns.js");
        if (!args.template_id) {
          return { templates: (await listCampaignTemplates(actor)).map((t) => ({ id: t.id, name: untrusted(t.name), updated_at: t.updatedAt })) };
        }
        const t = await getCampaignTemplate(actor, args.template_id);
        if (!t) throw new ServiceError("not_found", "No such template: campaign_templates lists them by id.");
        const { campaignBodyText } = await import("./email-templates.js");
        return { id: t.id, name: untrusted(t.name), subject: untrusted(t.subject), words: untrusted(campaignBodyText(t.blocks)) };
      }),
  );

  server.registerTool(
    "create_campaign_draft",
    {
      description: `Draft an email campaign in Harbour without sending it: subject, body (paragraphs separated by a blank line), category by key (${CATEGORY_LIST}), optionally the address it comes from (${EMAIL_SENDERS.map((e) => e.address).join(", ")}; ${DEFAULT_SENDER.address} if none) and its audience by key, from email_audiences; with none, it is chosen in Harbour. Nothing is sent: a person checks it, sends a test, and sends or schedules it in Harbour (harbour_link); pass that on.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(50_000),
        category: z.enum(CAMPAIGN_CATEGORIES.map((c) => c.key) as [string, ...string[]]),
        from_address: z.string().max(320).optional(),
        audience: z.string().max(200).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "create_campaign_draft", args, async () => {
        const { listAudiences, saveDraft } = await import("./campaigns.js");
        if (args.from_address && !isAllowedSender(args.from_address)) {
          throw new ServiceError("invalid", `An email comes from one of ${EMAIL_SENDERS.map((e) => e.address).join(", ")}, or ${DEFAULT_SENDER.address} if none is given.`);
        }
        const category = args.category as EmailCategory;
        const audiences = await listAudiences(actor, category);
        const chosen = args.audience ? audiences.find((a) => a.key === args.audience) : undefined;
        if (args.audience && !chosen) {
          throw new ServiceError("invalid", "No such audience: email_audiences lists them by key. No draft was made.");
        }
        // 🛑 DIRECT MESSAGES PASS EVERY CATEGORY OPT-OUT, so never to a list.
        if (chosen && category === "ad-hoc") {
          throw new ServiceError("invalid", `${emailCategoryLabel(category)} can't go to a list: they reach people whatever kinds of email they turned off. Choose another category. No draft was made.`);
        }
        const blocks = args.body
          .split(/\n\s*\n/)
          .map((t) => t.trim())
          .filter(Boolean)
          .map((text) => ({ type: "text" as const, text }));
        const { id } = await saveDraft(actor, { subject: args.subject, blocks, category, fromAddress: args.from_address ?? null, audienceKey: args.audience ?? null });
        const { noteKeyCreated } = await import("./api-key-guard.js");
        await noteKeyCreated(caller.key.id, mcpToolRequest("create_campaign_draft", args).path, id);
        const { recordAudit } = await import("./audit.js");
        await recordAudit({ actor, action: "campaign.drafted", subjectLabel: args.subject, detail: { campaignId: id } });
        return {
          created: true,
          id,
          sent: false,
          audience: chosen ? untrusted(chosen.name) : null,
          recipients: chosen ? chosen.count : null,
          harbour_link: `${baseUrl()}/admin/emails/${id}`,
          still_to_do_in_harbour: [chosen ? null : "Choose its audience", "Check it and send a test", "Send or schedule it"].filter((t): t is string => t !== null),
        };
      }),
  );

  server.registerTool(
    "send_campaign",
    {
      description:
        "Send an email draft to its audience, or schedule it with send_at (YYYY-MM-DDTHH:mm, London time). It goes through Harbour's own send, with its wait before anything leaves, or its schedule, which does not send an email whose words or audience change after. A draft to Everyone (or to a view that narrows nothing, which is Everyone by another name), to Archived or to people picked by hand, one already scheduled, and one longer than 4,000 characters are sent in Harbour.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { campaign_id: uuid, send_at: localTime.optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "send_campaign", args, async () => {
        const { sendCampaignForKey } = await import("./agent-wide-changes.js");
        const done = await sendCampaignForKey(actor, args.campaign_id, args);
        return done.scheduledFor
          ? { scheduled: true, id: done.id, sends_at: done.scheduledFor, harbour_link: `${baseUrl()}/admin/emails/${done.id}` }
          : { sending: true, id: done.id, recipients: done.recipients, first_sends_at: done.sendsAt, harbour_link: `${baseUrl()}/admin/emails/${done.id}` };
      }),
  );

  server.registerTool(
    "system_emails",
    {
      description: `Every email Harbour sends by itself, by key and name, with when each goes and whether a key may change its wording (change_system_email: every one with wording but the API key alert, password reset and the two sign-in email change emails). Each also carries the words the System emails screen shows: sending_status (Sending, Not sending or Never sent), and if not sending, why and where in Harbour it is switched on; trigger (what sets it off, such as Sent on user action or Sent by staff); opt_out (the email preference a member can turn it off with, as Opt-out: Events, or null: sent regardless); sending_record (such as Sent 6 in the last 30 days); and the counts behind it: last 30 days, last year, held back by the beta's sending limit, and the last send. With email_key, that one email with the same status words (sending_status, trigger, opt_out, sending_record and the counts) and its wording now: subject, heading, body, button and footer note, each as {"${UNTRUSTED}": ...}, and the {placeholders} it may use; the two event reminders are built from the event, with no wording of their own. Only a superadmin's key, with Emails.`,
      annotations: READ_ONLY,
      inputSchema: { email_key: z.string().max(100).optional() },
    },
    (args) =>
      screened(caller, "system_emails", args, async () => {
        const { getEditableEmail, keyMayEditEmail, listSystemEmails, systemEmailFactsByKey } = await import("./system-emails.js");
        const { EMAIL_STATE_LABEL, SENT_BY_LABEL, emailState, optOutLabel, usageLine } = await import("../lib/system-email-status.js");
        const statusFields = (f: Awaited<ReturnType<typeof systemEmailFactsByKey>>[string]) => ({
          sending_status: EMAIL_STATE_LABEL[emailState(f.status, f.usage)],
          ...(f.status.sends ? {} : { not_sending: { why: f.status.why, switch_on_in: f.status.where.label } }),
          trigger: SENT_BY_LABEL[f.sentBy], opt_out: optOutLabel(f.preference), sending_record: usageLine(f.usage),
          sent_last_30_days: f.usage.month, sent_last_year: f.usage.year, held_last_year: f.usage.held, last_sent: f.usage.last,
        });
        if (!args.email_key) {
          const facts = await systemEmailFactsByKey(actor);
          return {
            emails: listSystemEmails(actor).map((e) => {
              return {
                key: e.key, name: e.name, when: e.when, category: e.category, has_wording: e.editable, key_may_change: e.editable && keyMayEditEmail(e.key),
                ...statusFields(facts[e.key]!),
              };
            }),
          };
        }
        const facts = (await systemEmailFactsByKey(actor))[args.email_key];
        const view = await getEditableEmail(actor, args.email_key);
        if (!view) {
          const built = listSystemEmails(actor).find((e) => e.key === args.email_key);
          if (!built) throw new ServiceError("not_found", "No such system email: system_emails lists them by key.");
          return { key: built.key, name: built.name, when: built.when, has_wording: false, key_may_change: false, ...(facts ? statusFields(facts) : {}) };
        }
        const c = view.effective;
        return {
          key: view.def.key,
          name: view.def.name,
          when: view.def.when,
          changed_from_default: view.override !== null,
          has_wording: true,
          key_may_change: keyMayEditEmail(view.def.key),
          ...(facts ? statusFields(facts) : {}),
          wording: { subject: untrusted(c.subject), heading: untrusted(c.heading), body: untrusted(c.body), button: untrusted(c.ctaLabel), footer_note: untrusted(c.footerNote) },
          placeholders: view.def.placeholders.map((p) => `{${p.token}}`),
        };
      }),
  );

  server.registerTool(
    "change_system_email",
    {
      description:
        "Change the wording of an email Harbour sends by itself, by its key from system_emails: give only the parts to change (subject, heading, body, cta_label, footer_note), each as it should read in full; an empty one goes back to Harbour's default. Only a superadmin's key, with Emails at Edit. A part may change by at most 400 characters in one place, and may not add a link, a web address, a phone number or a word that mixes alphabets. Every email with wording may be changed but the API key alert, password reset and the two sign-in email change emails, which are changed in Harbour, signed in.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        email_key: z.string().min(1).max(100),
        subject: z.string().max(300).optional(),
        heading: z.string().max(300).optional(),
        body: z.string().max(20_000).optional(),
        cta_label: z.string().max(100).optional(),
        footer_note: z.string().max(2_000).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "change_system_email", args, async () => {
        const { changeSystemEmail } = await import("./agent-changes.js");
        const done = await changeSystemEmail(actor, args);
        return { changed: true, email_key: done.email, name: done.name, parts: done.changed, harbour_link: `${baseUrl()}/admin/emails/system/${done.email}` };
      }),
  );

  // ── Phase 2: ordinary writes ────────────────────────────────────────────────

  /** A draft as the composer saves it, with this call's changes, or the
   *  refusal the screen would give. Read again when the call runs. */
  const draftChange = async (args: { campaign_id: string; subject?: string; body?: string; category?: string; from_address?: string; audience?: string }) => {
    const { getCampaignForEdit, listAudiences } = await import("./campaigns.js");
    const draft = await getCampaignForEdit(actor, args.campaign_id);
    if (!draft) throw new ServiceError("not_found", "No such campaign: list_campaigns lists them by id.");
    if (draft.status !== "draft") throw new ServiceError("invalid", "This email has been sent, or is sending: it can't be changed.");
    if (draft.scheduledAt) throw new ServiceError("invalid", "This email is scheduled: take it off its schedule first (stop_send), or change it in Harbour. Nothing was changed.");
    if (draft.call) throw new ServiceError("invalid", `This email's words come from its template, and its date from ${draft.call.ownerLabel}: change them there. Nothing was changed.`);
    if (args.from_address && !isAllowedSender(args.from_address)) {
      throw new ServiceError("invalid", `An email comes from one of ${EMAIL_SENDERS.map((e) => e.address).join(", ")}, or ${DEFAULT_SENDER.address} if none is given.`);
    }
    if (args.body !== undefined) assertWordsOnly(draft.blocks, "draft");
    const category = (args.category ?? draft.category) as EmailCategory;
    const audienceKey = args.audience ?? draft.audienceKey;
    const picked = audienceKey === "members";
    const audiences = await listAudiences(actor, category);
    const chosen = audienceKey && !picked ? audiences.find((a) => a.key === audienceKey) : undefined;
    if (audienceKey && !picked && !chosen) {
      throw new ServiceError("invalid", args.audience ? "No such audience for this category: email_audiences lists them by key. Nothing was changed." : "Its audience can't receive that category: choose another with audience (email_audiences). Nothing was changed.");
    }
    // 🛑 DIRECT MESSAGES PASS EVERY CATEGORY OPT-OUT, so never to a list.
    if (chosen && category === "ad-hoc") {
      throw new ServiceError("invalid", `${emailCategoryLabel(category)} can't go to a list: they reach people whatever kinds of email they turned off. Choose another category. Nothing was changed.`);
    }
    const { campaignBodyText } = await import("./email-templates.js");
    const now = { subject: draft.subject, words: campaignBodyText(draft.blocks), category: draft.category, from_address: draft.fromAddress ?? DEFAULT_SENDER.address, audience: draft.audienceKey };
    const input = {
      id: draft.id,
      subject: args.subject ?? draft.subject,
      blocks: args.body !== undefined ? paragraphs(args.body) : draft.blocks,
      category,
      fromAddress: args.from_address ?? draft.fromAddress,
      audienceKey,
      audienceMemberIds: draft.audienceMemberIds,
      respectOptOut: draft.respectOptOut,
      testEmails: draft.testEmails,
    };
    return { draft, input, now, audience: chosen ?? null };
  };
  const DRAFT_FIELDS = { subject: "subject", body: "words", category: "category", from_address: "from_address", audience: "audience" };

  server.registerTool(
    "update_campaign_draft",
    {
      description: `Change a draft email campaign by id, from list_campaigns: give only what changes. The subject, the body (paragraphs separated by a blank line, replacing the words in full), the category by key (${CATEGORY_LIST}), the address it comes from (${EMAIL_SENDERS.map((e) => e.address).join(", ")}) and its audience by key, from email_audiences. A draft with headings, images or buttons is changed part by part, with change_campaign_block; a scheduled one is taken off its schedule first (stop_send). Nothing is sent: a person sends or schedules it in Harbour (harbour_link).`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        campaign_id: uuid,
        subject: z.string().min(1).max(200).optional(),
        body: z.string().min(1).max(50_000).optional(),
        category: z.enum(CAMPAIGN_CATEGORIES.map((c) => c.key) as [string, ...string[]]).optional(),
        from_address: z.string().max(320).optional(),
        audience: z.string().max(200).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(
        caller,
        "update_campaign_draft",
        args,
        async () => {
          const { saveDraft } = await import("./campaigns.js");
          const { input, now, audience } = await draftChange(args);
          const changed = changesOf(now, args, DRAFT_FIELDS).map((c) => c.field);
          await saveDraft(actor, input);
          const { recordAudit } = await import("./audit.js");
          await recordAudit({ actor, action: "campaign.draft_changed", subjectLabel: input.subject, detail: { campaignId: input.id, fields: changed } });
          return {
            updated: true,
            id: input.id,
            fields: changed,
            sent: false,
            ...(audience ? { audience: untrusted(audience.name), recipients: audience.count } : {}),
            harbour_link: `${baseUrl()}/admin/emails/${input.id}`,
            still_to_do_in_harbour: [input.audienceKey ? null : "Choose its audience", "Check it and send a test", "Send or schedule it"].filter((t): t is string => t !== null),
          };
        },
        async () => {
          const { now, audience } = await draftChange(args);
          return { id: args.campaign_id, changes: changesOf(now, args, DRAFT_FIELDS), ...(audience ? { recipients: audience.count } : {}) };
        },
      ),
  );

  /** What stopping a send does now, from its state, or the refusal. */
  const stopOf = async (id: string): Promise<{ subject: string; does: "unschedule" | "cancel" | "pause"; call: string | null }> => {
    const { getCampaignForEdit } = await import("./campaigns.js");
    const c = await getCampaignForEdit(actor, id);
    if (!c) throw new ServiceError("not_found", "No such campaign: list_campaigns lists them by id.");
    const call = c.call?.ownerLabel ?? null;
    if (c.status === "draft" && c.scheduledAt) return { subject: c.subject, does: "unschedule", call };
    if (c.status === "starting") return { subject: c.subject, does: "cancel", call };
    if (c.status === "sending") return { subject: c.subject, does: "pause", call };
    if (c.status === "paused") throw new ServiceError("invalid", "This send is already paused. It is resumed with resume_send, or cancelled for good with cancel_send.");
    if (c.status === "draft") throw new ServiceError("invalid", "This email is a draft that is not scheduled: there is nothing to stop.");
    throw new ServiceError("invalid", "This send has finished: there is nothing to stop.");
  };
  const STOP_NOTE = {
    unschedule: "Taken off its schedule: it is a draft again, and nothing was sent.",
    cancel: "Stopped before anything left: it is a draft again.",
    pause: "Paused: what has gone has gone, and the rest waits until someone resumes it (resume_send), or cancels it for good (cancel_send).",
  } as const;
  /** A call's email off its schedule is back only when the call is added again
   *  on its issue or conference, as Emails' Cancel schedule. */
  const stopNote = (does: keyof typeof STOP_NOTE, call: string | null): string =>
    does === "unschedule" && call ? `${STOP_NOTE.unschedule} It is a call for ${call}: it goes on a schedule again only when the call is added again there.` : STOP_NOTE[does];

  server.registerTool(
    "stop_send",
    {
      description:
        "Stop an email campaign by id, from list_campaigns, as its state allows: a scheduled one is taken off its schedule (a draft again), one counting down before its send is stopped before anything leaves (a draft again), and one sending is paused, the rest waiting. A paused send is resumed with resume_send, or cancelled for good with cancel_send.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { campaign_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(
        caller,
        "stop_send",
        args,
        async () => {
          const { cancelCountdown, pauseCampaign, unscheduleCampaign } = await import("./campaigns.js");
          const { subject, does, call } = await stopOf(args.campaign_id);
          let status: string;
          if (does === "unschedule") {
            await unscheduleCampaign(actor, args.campaign_id);
            const { recordAudit } = await import("./audit.js");
            await recordAudit({ actor, action: "campaign.unscheduled", subjectLabel: subject, detail: { campaignId: args.campaign_id } });
            status = "draft";
            // 🛑 THE COUNTDOWN ONLY: a countdown that ended since the read is
            // refused, never cancelled for good (that can't be undone).
          } else if (does === "cancel") status = (await cancelCountdown(actor, args.campaign_id)).status;
          else status = (await pauseCampaign(actor, args.campaign_id)).status;
          return { stopped: true, id: args.campaign_id, status, note: stopNote(does, call), harbour_link: `${baseUrl()}/admin/emails/${args.campaign_id}` };
        },
        async () => {
          const { subject, does, call } = await stopOf(args.campaign_id);
          return { id: args.campaign_id, subject: untrusted(subject), note: stopNote(does, call) };
        },
      ),
  );

  /** The test this call would send, or the refusal. */
  const testOf = async (args: { campaign_id?: string; email_key?: string }): Promise<{ what: string; send: () => Promise<{ ok: boolean; reason?: string; to?: string }> }> => {
    if (Boolean(args.campaign_id) === Boolean(args.email_key)) throw new ServiceError("invalid", "Give campaign_id or email_key: one email to test.");
    const { consume } = await import("./rate-limit.js");
    if (args.campaign_id) {
      const { getCampaignForEdit, sendTestCampaign } = await import("./campaigns.js");
      const { assertSection } = await import("./authz.js");
      assertSection(actor, "emails", "write");
      const c = await getCampaignForEdit(actor, args.campaign_id);
      if (!c) throw new ServiceError("not_found", "No such campaign: list_campaigns lists them by id.");
      return {
        what: c.subject,
        // The screen's own limit, in the same count (api/campaigns/test.ts).
        send: async () => ((await consume(`test-send:${actor.id}`, 10, 60 * 60)) ? sendTestCampaign(actor, { subject: c.subject, blocks: c.blocks }) : { ok: false, reason: "rate_limited" }),
      };
    }
    const { assertSystemEmailAccess, listSystemEmails, sendSystemEmailTest } = await import("./system-emails.js");
    assertSystemEmailAccess(actor, "edit");
    const def = listSystemEmails(actor).find((e) => e.key === args.email_key);
    if (!def) throw new ServiceError("not_found", "No such system email: system_emails lists them by key.");
    return {
      what: def.name,
      send: async () => ((await consume(`system-test:${actor.id}`, 20, 60 * 60)) ? sendSystemEmailTest(actor, def.key) : { ok: false, reason: "rate_limited" }),
    };
  };

  server.registerTool(
    "send_test_email",
    {
      description:
        "Send a test of one email to the key owner's own address, and no one else's: a campaign by campaign_id (list_campaigns), as it now reads, or an email Harbour sends by itself by email_key (system_emails; only a superadmin's key). Its subject starts [Test]. Up to 10 campaign tests and 20 system email tests an hour, as in Harbour.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: { campaign_id: uuid.optional(), email_key: z.string().min(1).max(100).optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(
        caller,
        "send_test_email",
        args,
        async () => {
          const test = await testOf(args);
          const res = await test.send();
          if (res.reason === "rate_limited") throw new ServiceError("rate_limited", "Too many test sends in the last hour: try again later.");
          if (res.ok) {
            const { recordAudit } = await import("./audit.js");
            await recordAudit({ actor, action: "email.test_sent", subjectLabel: test.what, detail: args.campaign_id ? { campaignId: args.campaign_id } : { emailKey: args.email_key } });
          }
          return res.ok ? { sent: true, email: untrusted(test.what), to: res.to } : { sent: false, email: untrusted(test.what), note: testRefusal(res.reason) };
        },
        async () => {
          const test = await testOf(args);
          return { email: untrusted(test.what), note: "Sent without dry_run, it goes to the key owner's own address only." };
        },
      ),
  );

  /** The template as this call would save it, or the refusal. */
  const templateChange = async (args: { template_id?: string; name?: string; subject?: string; body?: string }) => {
    const { getCampaignTemplate } = await import("./campaigns.js");
    const { assertSection } = await import("./authz.js");
    assertSection(actor, "emails", "write");
    if (!args.template_id) {
      if (!args.name || !args.subject || !args.body) throw new ServiceError("invalid", "A new template needs a name, a subject and a body. Nothing was saved.");
      return { now: null, input: { name: args.name, subject: args.subject, blocks: paragraphs(args.body) } };
    }
    const t = await getCampaignTemplate(actor, args.template_id);
    if (!t) throw new ServiceError("not_found", "No such template: campaign_templates lists them by id.");
    if (args.body !== undefined) assertWordsOnly(t.blocks, "template");
    const { campaignBodyText } = await import("./email-templates.js");
    return {
      now: { name: t.name, subject: t.subject, words: campaignBodyText(t.blocks) },
      input: { id: t.id, name: args.name ?? t.name, subject: args.subject ?? t.subject, blocks: args.body !== undefined ? paragraphs(args.body) : t.blocks },
    };
  };
  const TEMPLATE_FIELDS = { name: "name", subject: "subject", body: "words" };

  server.registerTool(
    "save_template",
    {
      description: `Save an email template a campaign can start from: with template_id (campaign_templates), change that one, giving only what changes; without, a new one, with its name, subject and body (paragraphs separated by a blank line). A template with headings, images or buttons has its words changed in Harbour. A template is deleted with delete_template.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        template_id: uuid.optional(),
        name: z.string().min(1).max(200).optional(),
        subject: z.string().min(1).max(200).optional(),
        body: z.string().min(1).max(50_000).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(
        caller,
        "save_template",
        args,
        async () => {
          const { saveCampaignTemplate } = await import("./campaigns.js");
          const { now, input } = await templateChange(args);
          const { id } = await saveCampaignTemplate(actor, input);
          const { noteKeyCreated } = await import("./api-key-guard.js");
          await noteKeyCreated(caller.key.id, mcpToolRequest("save_template", args).path, id);
          const { recordAudit } = await import("./audit.js");
          await recordAudit({ actor, action: "campaign.template_saved", subjectLabel: input.name, detail: { templateId: id, created: now === null } });
          return { saved: true, created: now === null, id, ...(now ? { fields: changesOf(now, args, TEMPLATE_FIELDS).map((c) => c.field) } : {}) };
        },
        async () => {
          const { now } = await templateChange(args);
          return now ? { id: args.template_id, changes: changesOf(now, args, TEMPLATE_FIELDS) } : { created: true, name: untrusted(args.name) };
        },
      ),
  );

  const HELD_WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

  server.registerTool(
    "delete_campaign_draft",
    {
      description: `Delete a draft email campaign by id, from list_campaigns, for good: nothing restores it. A draft that is scheduled is taken off its schedule first (stop_send); a sent email, or one any of which went before it was cancelled, stays as the record of what people received.`,
      annotations: HELD_WRITE,
      inputSchema: { campaign_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_campaign_draft", args, async () => {
        const { deleteDraftForKey } = await import("./agent-emails.js");
        const done = await deleteDraftForKey(actor, args.campaign_id);
        return { deleted: true, id: args.campaign_id, subject: untrusted(done.subject), harbour_link: `${baseUrl()}/admin/emails` };
      }),
  );

  server.registerTool(
    "delete_template",
    {
      description: `Delete a saved email template by id, from campaign_templates, for good: nothing restores it. Emails already started from it keep their words.`,
      annotations: HELD_WRITE,
      inputSchema: { template_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_template", args, async () => {
        const { deleteTemplateForKey } = await import("./agent-emails.js");
        await deleteTemplateForKey(actor, args.template_id);
        return { deleted: true, id: args.template_id };
      }),
  );

  server.registerTool(
    "cancel_send",
    {
      description: `Cancel an email campaign's send for good, by id, from list_campaigns: one sending or paused. Everyone not yet sent it never gets it, it can't be resumed, and the email stays in Emails with who it reached. One counting down is stopped with stop_send, which gives the draft back.`,
      annotations: { ...HELD_WRITE, idempotentHint: true },
      inputSchema: { campaign_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "cancel_send", args, async () => {
        const { cancelSendForKey } = await import("./agent-emails.js");
        const done = await cancelSendForKey(actor, args.campaign_id);
        return { cancelled: true, id: args.campaign_id, never_sent: done.cancelled, harbour_link: `${baseUrl()}/admin/emails/${args.campaign_id}` };
      }),
  );

  server.registerTool(
    "resume_send",
    {
      description: `Resume an email campaign's paused send, by id, from list_campaigns, so it goes to everyone not yet sent it; or start one counting down at once, skipping the rest of its wait. One longer than 4,000 characters, or with a word mixing alphabets, is resumed in Harbour. A cancelled send can't be resumed, and one stopped with the key that sent it is resumed by a person, in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { campaign_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "resume_send", args, async () => {
        const { resumeSendForKey } = await import("./agent-emails.js");
        const done = await resumeSendForKey(actor, args.campaign_id);
        return { sending: true, id: args.campaign_id, [done.does === "resume" ? "resumed" : "started_now"]: true, harbour_link: `${baseUrl()}/admin/emails/${args.campaign_id}` };
      }),
  );

  server.registerTool(
    "campaign_recipients",
    {
      description: `Who an email campaign went to, by id, from list_campaigns: each person's id, name and email, and what became of their email (sent, delivered, bounced, complained, failed, suppressed, cancelled or still queued). Names and emails are sent only to a key with Name and email. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { campaign_id: uuid, dry_run: WRITE_ARGS.dry_run },
    },
    (args) =>
      screened(caller, "campaign_recipients", args, async () => {
        const { assertRecipientsCall } = await import("./agent-emails.js");
        await assertRecipientsCall(actor, args);
        const { getCampaign } = await import("./campaigns.js");
        const view = await getCampaign(actor, args.campaign_id);
        if (!view) throw new ServiceError("not_found", "No such campaign: list_campaigns lists them by id.");
        const { forKey } = await import("../lib/api-key-grants.js");
        const shown = forKey(actor, view.recipients, { basic: ["name", "email"] });
        // A recipient merged away or erased has no record, but is still a person read.
        await countPeople(actor, shown.map((r) => r.memberId ?? `recipient:${r.id}`));
        return {
          id: view.id,
          subject: untrusted(view.subject),
          count: shown.length,
          recipients: shown.map((r) => ({ person_id: r.memberId, name: untrusted(r.name), email: r.email, status: r.status })),
          harbour_link: `${baseUrl()}/admin/emails/${view.id}`,
        };
      }),
  );

  server.registerTool(
    "email_settings",
    {
      description:
        "Email settings, read only: the From name and From address Harbour's emails go out with, and the delay in seconds before a live send starts (0 is none). Only a superadmin's key, with Emails at View. mailchimp_archive_waiting is how many contacts a Mailchimp sync has stopped short of archiving (0 when none): a superadmin confirms it in Harbour, signed in, on the Add-ons screen (Settings, then Add-ons: add_ons_link), and no key can. Changes are made in Harbour on the Email settings screen (Emails, then Email settings: harbour_link), signed in.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "email_settings", args, async () => {
        const { readPanelForKey } = await import("./settings.js");
        const email = await readPanelForKey(actor, "email");
        const { heldArchive } = await import("./mailchimp-sync.js");
        return {
          mailchimp_archive_waiting: (await heldArchive())?.contacts.length ?? 0,
          add_ons_link: `${baseUrl()}/admin/settings/add-ons`,
          from_name: email.fromName,
          from_address: email.fromEmail,
          delay_before_live_send_seconds: email.bulkSendCountdownSeconds,
          harbour_link: `${baseUrl()}/admin/emails/settings`,
        };
      }),
  );

  server.registerTool(
    "add_campaign_image",
    {
      description: `Put an image into a draft email campaign by campaign_id, as the composer's image block: at the end, or after the first after parts of it (0 puts it first). alt describes it; caption shows under it. The image: upload_id, after upload_link with for email_image and record_id the campaign, or content_base64 with content_type. ${INLINE_NOTE} JPEG, PNG, WebP or GIF, 8 MB and 50 megapixels at most. A scheduled email is refused. The key's owner can undo it in Harbour; change_campaign_block edits, moves or removes it. Nothing is sent.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        campaign_id: uuid,
        upload_id: uuid.optional(),
        content_base64: z.string().min(1).max(INLINE_BASE64_MAX).optional(),
        content_type: z.string().max(100).optional(),
        alt: z.string().min(1).max(300),
        caption: z.string().max(300).optional(),
        after: z.number().int().min(0).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) => {
      const target = { uploadFor: "email_image" as const, recordId: args.campaign_id };
      const plan = async () => {
        const { assertSection } = await import("./authz.js");
        assertSection(actor, "emails", "write");
        const { input } = await draftChange({ campaign_id: args.campaign_id });
        const { bytesOf } = await import("./agent-links.js");
        return { input, got: await bytesOf(caller.key.id, args, target) };
      };
      return screened(caller, "add_campaign_image", args, async () => {
        const { input, got } = await plan();
        const { uploadCampaignImage, changeDraftBlocks } = await import("./campaigns.js");
        const { block, subject } = await got.spend(async () => {
          const up = await uploadCampaignImage(actor, got.bytes, got.mime);
          if ("error" in up) throw new ServiceError("invalid", up.error);
          const block: EmailBlock = { type: "image", url: up.url, alt: args.alt, ...(args.caption ? { caption: args.caption } : {}) };
          // Put into the draft as it stands now, refused if it has been scheduled or sent.
          const saved = await changeDraftBlocks(actor, input.id!, (blocks) => blocks.toSpliced(args.after ?? blocks.length, 0, block));
          return { block, subject: saved.subject };
        });
        const { recordAudit } = await import("./audit.js");
        await recordAudit({ actor, action: "email.image_added", subjectLabel: subject, detail: { campaignId: input.id } });
        return { added: true, id: input.id, image_address: (block as { url: string }).url, harbour_link: `${baseUrl()}/admin/emails/${input.id}` };
      }, async () => {
        const { got } = await plan();
        return { would_add: { campaign_id: args.campaign_id, bytes: got.bytes.byteLength } };
      });
    },
  );
  server.registerTool(
    "change_campaign_block",
    {
      description: `Edit, move or remove one part of a draft email, as the composer does: its paragraphs (text), headings, callouts, images, image-with-text parts, buttons and dividers. get_campaign lists them: give position and block_ref as it lists the part. action edit: give only what changes, in full, of what that kind takes: text, heading and callout: text; image: alt, caption, href (where it links; empty takes the link or caption off); imageText: alt, text; button: label, url. action move: to, its new position from 0. action remove: nothing more. Adding an image is add_campaign_image. A scheduled or sent email is refused. The key's owner can undo it in Harbour. Nothing is sent: a person sends or schedules it in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        campaign_id: uuid,
        position: z.number().int().min(0),
        block_ref: z.string().min(1).max(40),
        action: z.enum(BLOCK_ACTIONS),
        to: z.number().int().min(0).optional(),
        text: z.string().max(50_000).optional(),
        alt: z.string().max(300).optional(),
        caption: z.string().max(300).optional(),
        href: z.string().max(2_000).optional(),
        label: z.string().max(100).optional(),
        url: z.string().max(2_000).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "change_campaign_block", args, async () => {
        const { input } = await draftChange({ campaign_id: args.campaign_id });
        const { changeDraftBlocks } = await import("./campaigns.js");
        let done!: ReturnType<typeof changedBlocks>;
        // Made to the draft as it stands when saved, under its lock.
        const { subject } = await changeDraftBlocks(actor, input.id!, (blocks) => (done = changedBlocks(blocks, args)).blocks);
        const { recordAudit } = await import("./audit.js");
        await recordAudit({ actor, action: "campaign.draft_changed", subjectLabel: subject, detail: { campaignId: input.id, block: done.was.type, change: args.action } });
        return {
          updated: true,
          id: input.id,
          action: args.action,
          block_type: done.was.type,
          was_at: done.from,
          ...(done.now ? { position: done.to, block_ref: blockRef(done.now) } : {}),
          was: shownBlock(done.was),
          sent: false,
          harbour_link: `${baseUrl()}/admin/emails/${input.id}`,
        };
      }, async () => {
        const { draft } = await draftChange({ campaign_id: args.campaign_id });
        const done = changedBlocks(draft.blocks, args);
        return { id: args.campaign_id, action: args.action, was_at: done.from, was: shownBlock(done.was), ...(done.now ? { position: done.to, now: shownBlock(done.now) } : {}) };
      }),
  );
}
