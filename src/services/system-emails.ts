import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, membershipTiers, memberships, systemEmailOverrides, systemEmailSends } from "../db/schema/index.js";
import { redirectTargets } from "../lib/email-redirect.js";
import { emailCategoryLabel } from "../lib/email-prefs.js";
import { baseUrl } from "../lib/env.js";
import { editableEmailDef, editableEmails, fillDetails, fillStatus, fillTemplate, type EditableEmailDef, type SystemEmailCategory, type SystemEmailKey, type SystemEmailSubgroup } from "../lib/system-email-templates.js";
import { systemEmailSendStatus, systemEmailSentBy, type SentBy, type EmailPreference, type EmailUsage, type SendStatus, type SystemEmailFacts } from "../lib/system-email-status.js";
import { normaliseTestRecipients } from "../lib/test-recipients.js";
import { holdsRole } from "../lib/capabilities.js";
import { moduleOn } from "../lib/modules.js";
import { assertCan, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { sendEmail, type SendResult } from "./email.js";
import { actionEmail, detailsEmail, noticeEmail, renderCampaign, SOCIETY_SIGN_OFF, type EmailBlock, type FooterLinks, type RenderedEmail } from "./email-templates.js";
import { renderAttendReminder, renderAttendReminderForEvent, renderEventReminder, renderEventReminderForEvent } from "./event-reminders.js";
import { sendSes } from "./ses.js";
import { ukcpRenewalsSetting } from "./settings.js";
import { isBeforeLaunch } from "./stripe-client.js";

// Catalogue of the automated / transactional emails the platform sends itself
// (distinct from marketing campaigns). Read-only: staff preview the look + copy
// here; the real sends happen from the relevant flows (password-reset, stripe,
// accreditation). Each render() is a representative SAMPLE (real heading + copy,
// placeholder data), not a live send.
//
// The list matches what actually sends: add an entry to the catalogue when a
// flow starts sending, and it appears here.

const BASE = baseUrl();

/** The API-facing catalogue entry: `editable` tells the admin which can be
 *  reworded; `category` groups them by SUBJECT. `category` is required on every
 *  entry, so no screen groups by `editable` under a subject heading. */
export type SystemEmailDef = {
  key: string;
  name: string;
  when: string;
  editable: boolean;
  /** The wording is fixed for everyone (`fixedWording` in the catalogue). */
  fixedWording: boolean;
  category: SystemEmailCategory;
  /** The subsection within `category` it is listed under, or null for none. */
  subgroup: SystemEmailSubgroup | null;
  /**
   * Sends regardless of the member's marketing preferences.
   *
   * Structural, not a per-entry opinion: the transactional path
   * (services/email.ts) has no preference check at all. The exceptions are the
   * event booking reminder (the "event-reminders" category,
   * services/event-reminders.ts), a template poured into a campaign
   * (`campaignCategory`) and one sent only with consent (`consentCategory`).
   *
   * A field, not a sentence repeated in each `when` string, so the fact cannot
   * go stale in some of them and not others.
   */
  alwaysSends: boolean;
};

/** The generated email a member can switch off. Catalogue entries say so with `campaignCategory` or `consentCategory`. */
const OPTS_OUT = new Set<string>(["event-reminder"]);
/** The internal registry entry (editable is derived, not stored per entry). */
type RegistryDef = { key: string; name: string; when: string; category: SystemEmailCategory; subgroup?: SystemEmailSubgroup };

/**
 * The emails that AREN'T in the catalogue, because their body is generated from a
 * real event rather than editable prose. These are the only two that need an entry
 * of their own; everything else is derived below.
 */
const CUSTOM: { def: RegistryDef; render: () => RenderedEmail }[] = [
  {
    def: { key: "event-reminder", name: "Event booking reminder", category: "events", when: "To the people chosen on an event, on the days its reminders are set for." },
    render: () =>
      renderEventReminder({
        id: "00000000-0000-0000-0000-000000000000",
        title: "Existential Perspectives on Anxiety — a one-day workshop",
        slug: "existential-perspectives-anxiety",
        startsAt: new Date("2027-05-15T10:00:00Z"),
        endsAt: new Date("2027-05-15T16:00:00Z"),
        format: "in_person",
        venue: "The Foundry, 17 Oval Way, London SE11 5RR",
        joinUrl: null,
        description: "A day exploring how existential thought reframes anxiety — not as a symptom to remove but as a call to examine how we live. For practitioners and trainees alike.",
        cpdHours: 5,
        memberPricePennies: 6000,
        publicPricePennies: 9000,
        published: true,
        capacity: null,
        cancelled: false,
      }),
  },
  {
    def: {
      key: "event-attend-reminder",
      name: "Event attend reminder",
      category: "events",
      when: "To everyone booked on an event, the day before it, with the venue or joining link.",
    },
    render: () =>
      renderAttendReminder({
        id: "00000000-0000-0000-0000-000000000000",
        title: "Existential Perspectives on Anxiety — a one-day workshop",
        slug: "existential-perspectives-anxiety",
        startsAt: new Date("2027-05-15T10:00:00Z"),
        endsAt: new Date("2027-05-15T16:00:00Z"),
        format: "online",
        venue: null,
        joinUrl: "https://example.zoom.us/j/000000000",
        description: null,
        cpdHours: 5,
        memberPricePennies: 6000,
        publicPricePennies: 9000,
        published: true,
        capacity: null,
        cancelled: false,
      }),
  },
];

/**
 * The registry, DERIVED from the catalogue: one source, so the `name` and
 * `when` staff read cannot drift from the catalogue's. Adding an email means
 * adding it to the catalogue, and it appears here.
 */
/** The UKCP group and the Journal group are their modules' (lib/modules.ts):
 *  with one off, staff neither list, preview, test nor reword its emails. */
const categoryOn = (category: SystemEmailCategory): boolean => (category !== "ukcp" || moduleOn("ukcp")) && (category !== "journal" || moduleOn("journal"));

/** An editable email staff reach here: its group's module on. */
const staffEmailDef = (key: string): EditableEmailDef | undefined => {
  const def = editableEmailDef(key);
  return def && categoryOn(def.category) ? def : undefined;
};

const REGISTRY: { def: RegistryDef; render: () => RenderedEmail }[] = [
  ...editableEmails().filter((d) => categoryOn(d.category)).map((d) => ({
    def: { key: d.key, name: d.name, when: d.when, category: d.category, subgroup: d.subgroup },
    render: () => renderEditableSample(d.key),
  })),
  ...CUSTOM,
];

/** The settings the send conditions read (lib/system-email-status.ts). */
export async function systemEmailFacts(): Promise<SystemEmailFacts> {
  const [offered] = await db.select({ id: membershipTiers.id }).from(membershipTiers).where(and(isNull(membershipTiers.archivedAt), isNotNull(membershipTiers.introductoryFreeMonths))).limit(1);
  const [running] = await db.select({ id: memberships.id }).from(memberships).where(and(isNotNull(memberships.introductoryUntil), gt(memberships.introductoryUntil, new Date()))).limit(1);
  const ukcp = await ukcpRenewalsSetting();
  return { freeYearOffered: !!offered, freeYearRunning: !!running, ukcpRenewals: ukcp.mode, ukcpTesters: ukcp.testers.length };
}

/** The facts about each listed email that live outside the code's catalogue:
 *  whether it can send now, who or what sends it, what lets a member stop it, and
 *  what the send log counts. Beside `listSystemEmails`, which stays pure over
 *  the code, because this one reads the settings and the log. */
export type SystemEmailFactsView = { status: SendStatus; sentBy: SentBy; preference: EmailPreference; usage: EmailUsage };

export async function systemEmailFactsByKey(actor: Actor): Promise<Record<string, SystemEmailFactsView>> {
  assertSystemEmailAccess(actor, "read");
  const facts = await systemEmailFacts();
  // The send log: counts over the last year only. The last send is one
  // max(sent_at) per catalogued key, each answered from the (key, sent_at)
  // index's end rather than by reading the key's rows.
  const rows = await db
    .select({
      key: systemEmailSends.key,
      month: sql<number>`count(*) filter (where ${systemEmailSends.sentAt} > now() - interval '30 days')::int`,
      year: sql<number>`count(*)::int`,
      held: sql<number>`count(*) filter (where ${systemEmailSends.held})::int`,
    })
    .from(systemEmailSends)
    .where(gt(systemEmailSends.sentAt, sql`now() - interval '1 year'`))
    .groupBy(systemEmailSends.key);
  const keys = sql.join(REGISTRY.map((r) => sql`${r.def.key}`), sql`, `);
  const lastRows = (await db.execute(
    sql`select k.key, (select max(s.sent_at) from system_email_sends s where s.key = k.key) as sent_at from unnest(array[${keys}]::text[]) as k(key)`,
  )) as unknown as { key: string; sent_at: Date | string | null }[];
  const lastOf = new Map(lastRows.filter((r) => r.sent_at != null).map((r) => [r.key, new Date(r.sent_at!).toISOString()]));
  const usage = new Map(rows.map((r) => [r.key, { month: r.month, year: r.year, held: r.held }]));
  return Object.fromEntries(
    REGISTRY.map((r) => {
      const def = editableEmailDef(r.def.key);
      const category = def?.campaignCategory ?? def?.consentCategory ?? (OPTS_OUT.has(r.def.key) ? "event-reminders" : null);
      const u = usage.get(r.def.key);
      const view: SystemEmailFactsView = {
        status: systemEmailSendStatus(r.def.key, facts),
        sentBy: systemEmailSentBy(r.def.key),
        preference: category ? { category, label: emailCategoryLabel(category) } : null,
        usage: { month: u?.month ?? 0, year: u?.year ?? 0, held: u?.held ?? 0, last: lastOf.get(r.def.key) ?? null },
      };
      return [r.def.key, view];
    }),
  );
}

export function listSystemEmails(actor: Actor): SystemEmailDef[] {
  assertSystemEmailAccess(actor, "read");
  return REGISTRY.map((r) => ({
    ...r.def,
    editable: editableEmailDef(r.def.key) != null && !editableEmailDef(r.def.key)?.fixedWording,
    fixedWording: editableEmailDef(r.def.key)?.fixedWording === true,
    category: r.def.category,
    subgroup: r.def.subgroup ?? null,
    // A template poured into a campaign honours its category's opt-out, so a
    // member CAN turn it off (`campaignCategory` in the catalogue); so does one
    // sent to one person only with their consent (`consentCategory`).
    alwaysSends: !OPTS_OUT.has(r.def.key) && !editableEmailDef(r.def.key)?.campaignCategory && !editableEmailDef(r.def.key)?.consentCategory,
  }));
}

/** Rendered preview HTML for one system email. For the two event templates a
 *  real event (eventId) is merged in, so the preview shows an actual event;
 *  without one it falls back to the sample. */
export async function getSystemEmailPreview(actor: Actor, key: string, opts: { eventId?: string } = {}): Promise<{ html: string } | null> {
  assertSuperadmin(actor);
  const entry = REGISTRY.find((r) => r.def.key === key);
  if (!entry) return null;
  if (opts.eventId && key === "event-reminder") {
    const r = await renderEventReminderForEvent(opts.eventId);
    return { html: (r ?? entry.render()).html };
  }
  if (opts.eventId && key === "event-attend-reminder") {
    const r = await renderAttendReminderForEvent(opts.eventId);
    return { html: (r ?? entry.render()).html };
  }
  return { html: entry.render().html };
}

/** Send a system email as a TEST to check its real look in an inbox. Superadmin.
 *  Recipients = the picked list, else the acting admin's own address — the same
 *  contract as sendTestCampaign, because the admin drives both through the one
 *  SendTestTo picker and that picker holds a LIST. The event-reminder template
 *  merges a chosen real event's details (eventId) when given, else the static
 *  sample. Dormant until SES is configured. Rate-limit at the route. */
export async function sendSystemEmailTest(actor: Actor, key: string, opts: { toEmails?: string[]; eventId?: string } = {}): Promise<{ ok: boolean; reason?: string; to?: string }> {
  assertSystemEmailAccess(actor, "edit");
  if (!actor?.id) return { ok: false, reason: "no_account" };
  // 🛑 A KEY'S TEST GOES TO ITS OWNER ALONE, whatever its caller passes.
  if (actor.viaKey && (opts.toEmails?.length ?? 0) > 0) throw new ServiceError("forbidden", "A test sent with an API key goes to the key owner's own address only.");
  const entry = REGISTRY.find((r) => r.def.key === key);
  if (!entry) return { ok: false, reason: "not_found" };

  const asked = opts.toEmails ?? [];
  let emails = normaliseTestRecipients(asked);
  // Asked for specific people and none of them survived validation: say so
  // rather than quietly posting the test to the admin's own inbox instead.
  if (asked.length > 0 && emails.length === 0) return { ok: false, reason: "bad_email" };
  if (emails.length === 0) {
    const [me] = await db.select({ email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
    if (!me?.email) return { ok: false, reason: "no_account" };
    emails = [me.email];
  }

  // The event-reminder / attend-reminder samples can be based on a real event
  // chosen in the UI (else the static sample).
  const rendered =
    opts.eventId && key === "event-reminder"
      ? await renderEventReminderForEvent(opts.eventId)
      : opts.eventId && key === "event-attend-reminder"
        ? await renderAttendReminderForEvent(opts.eventId)
        : entry.render();
  if (!rendered) return { ok: false, reason: "not_found" };

  let lastFail: string | undefined;
  for (const to of emails) {
    const res = await sendSes({ to, subject: `[Test] ${entry.def.name}`, html: rendered.html, text: rendered.text });
    // `withheld`: EMAIL_ONLY_TO does not let this address through, so
    // nothing left. A test that claimed "sent" would send someone looking.
    if (!res.ok) lastFail = res.reason;
    else if (res.withheld) lastFail = "withheld";
  }
  const to = emails.join(", ");
  return lastFail ? { ok: false, reason: lastFail, to } : { ok: true, to };
}

// ── Editable copy: the office reweords the fixed automated emails ─────────────
// Copy lives in lib/system-email-templates.ts (defaults) overlaid by the
// system_email_overrides table (a NULL field inherits the default). The CTA
// link is always code-supplied (opts.ctaUrl) — the office edits its label, not
// its destination. Placeholders like {first_name} are filled at send time.

export type EffectiveCopy = { subject: string; heading: string; body: string; ctaLabel: string | null; footerNote: string | null };

async function loadOverride(key: string) {
  // A fixed template reads no override, whatever a row says.
  if (editableEmailDef(key)?.fixedWording) return null;
  const [row] = await db.select().from(systemEmailOverrides).where(eq(systemEmailOverrides.key, key)).limit(1);
  return row ?? null;
}

function effectiveCopy(def: EditableEmailDef, override: Awaited<ReturnType<typeof loadOverride>>): EffectiveCopy {
  return {
    subject: override?.subject ?? def.defaults.subject,
    heading: override?.heading ?? def.defaults.heading,
    body: override?.body ?? def.defaults.body,
    ctaLabel: override?.ctaLabel ?? def.defaults.ctaLabel ?? null,
    // A template with no footer note ignores a saved one: the welcome's moved
    // into its call-out on 17 Nov, and an old override must not reappear
    // beside it, nor stay where the editor can no longer clear it.
    footerNote: def.defaults.footerNote == null ? null : (override?.footerNote ?? def.defaults.footerNote ?? null),
  };
}

type AnswerRow = { label: string; value: string };

function renderCopy(def: EditableEmailDef, copy: EffectiveCopy, vars: Record<string, string>, ctaUrl: string | null, answers?: AnswerRow[], footerLinks?: FooterLinks, needsTwoFactor = false): { subject: string; email: RenderedEmail } {
  const heading = fillTemplate(copy.heading, vars);
  const body = fillTemplate(copy.body, vars);
  const footerNote = copy.footerNote ? fillTemplate(copy.footerNote, vars) : undefined;
  // A label may carry a placeholder: api-key-alert's button is "Allow or
  // refuse" for a held request and "Open AI agent access" otherwise.
  const ctaLabel = copy.ctaLabel ? fillTemplate(copy.ctaLabel, vars) : undefined;
  let email: RenderedEmail;
  // A facts panel (tier / date / amount) under the heading, then the prose. A
  // row the sender filled with nothing is dropped, not rendered blank.
  const details = fillDetails(def.details, vars);
  // The gold row over an email with a deadline, in every shape below.
  const status = fillStatus(def.status, vars) ?? undefined;
  // The letter's close: the call-out and list under the button, then the
  // Society's sign-off (`unsigned` for a body that signs itself, or staff mail).
  // The call-out takes the same placeholders as the prose: the welcome's names
  // this site's own address.
  // The preview box only before launch: dropped once the live key is in.
  const beforeLaunch = isBeforeLaunch();
  const preview = def.previewNote && beforeLaunch ? fillTemplate(def.previewNote, vars) : undefined;
  const callout = beforeLaunch && def.calloutBeforeLaunch ? def.calloutBeforeLaunch : def.callout;
  const extras = { callout: callout ? fillTemplate(callout, vars) : undefined, preview, bodyNote: def.twoFactorNote && needsTwoFactor ? fillTemplate(def.twoFactorNote, vars) : undefined, highlights: def.highlights, signOff: def.unsigned ? undefined : SOCIETY_SIGN_OFF };
  if (details.length) {
    // `footerLinks` only here: the one template that carries them
    // (`consentCategory`) has a facts panel, and the marketing footer is what
    // makes it marketing in the email as well as in the send.
    // A template with a list reads as a letter: the sentence carrying the
    // date first, the facts after it (`highlights` in the catalogue).
    email = detailsEmail({ heading, message: body, details, detailsFirst: !def.highlights, answers, ctaLabel, ctaUrl: ctaLabel && ctaUrl ? ctaUrl : undefined, footerNote, footerLinks, status, ...extras });
  } else if (def.kind === "action" && ctaUrl) {
    email = actionEmail({ heading, message: body, ctaLabel: ctaLabel ?? "Open", ctaUrl, answers, footerNote, status, ...extras });
  } else {
    email = noticeEmail({ heading, message: body, answers, footerNote, status, ...extras });
  }
  return { subject: fillTemplate(copy.subject, vars), email };
}

/**
 * The effective copy for a key, with placeholders filled — the FIELDS, not a
 * rendered email.
 *
 * 🛑 THE CALLERS ARE services/journal-calls.ts AND services/conference-calls.ts,
 * AND NEITHER IS A SEND. The calls are catalogued copy (so the office rewords
 * them where it rewords everything else) that becomes a marketing CAMPAIGN,
 * because a call must carry an unsubscribe and honour the category a member
 * turned off. They need the subject, heading, body and button label as text to
 * pour into campaign blocks; `resolveSystemEmail` below hands back finished
 * transactional HTML, which is the wrong shape and the wrong chrome.
 *
 * No actor: same as `resolveSystemEmail`, this is the send path rather than the
 * admin screen. It renders no HTML and sends nothing, so it cannot be used to
 * bypass the chokepoint — only to read words a superadmin already typed.
 */
export async function systemEmailCopy(key: SystemEmailKey, vars: Record<string, string> = {}): Promise<EffectiveCopy> {
  const def = editableEmailDef(key)!; // total over SystemEmailKey
  const copy = effectiveCopy(def, await loadOverride(key));
  return {
    subject: fillTemplate(copy.subject, vars),
    heading: fillTemplate(copy.heading, vars),
    body: fillTemplate(copy.body, vars),
    ctaLabel: copy.ctaLabel,
    footerNote: copy.footerNote ? fillTemplate(copy.footerNote, vars) : null,
  };
}

/** Send-time resolver: effective copy (override or default) + filled placeholders
 *  → subject + rendered email. Callers pass the live CTA link, or `null` for a
 *  recipient the button would be no use to (a booking guest has no account to
 *  go to): no link, no button, whatever the label says. The key is a
 *  SystemEmailKey (the closed set), so it always resolves. */
export async function resolveSystemEmail(
  key: SystemEmailKey,
  opts: { vars?: Record<string, string>; ctaUrl?: string | null; answers?: AnswerRow[]; footerLinks?: FooterLinks; needsTwoFactor?: boolean } = {},
): Promise<{ subject: string; email: RenderedEmail }> {
  const def = editableEmailDef(key)!; // total over SystemEmailKey
  const copy = effectiveCopy(def, await loadOverride(key));
  return renderCopy(def, copy, opts.vars ?? {}, opts.ctaUrl === null ? null : (opts.ctaUrl ?? `${BASE}/account`), opts.answers, opts.footerLinks, opts.needsTwoFactor);
}

/** The single entry point for sending a catalogued system email. Resolve the
 *  (override-aware) copy for `key`, fill placeholders, deliver via the
 *  transactional sender — and return the delivery result together with the
 *  rendered subject/text/html so the caller can log exactly what was sent.
 *
 *  This is the ONLY chokepoint: every automated/transactional member email flows
 *  through here, so its copy is always the editable/previewable catalogue entry.
 *  Marketing campaigns are the one separate arbitrary-content path (campaigns.ts).
 *  Enforced by tests/unit/email-chokepoint.test.ts — a raw sendEmail()/sendSes()
 *  outside the allowlist fails CI. */
/** A send went nowhere real: EMAIL_ONLY_TO let none of its recipients through
 *  (`withheld`), or EMAIL_REDIRECT_TO sent it elsewhere. Not "written in
 *  EMAIL_ONLY_TO mode": mail to the listed addresses arrived. */
export const sendWasHeld = (withheld: boolean): boolean => withheld || redirectTargets().length > 0;

/** The log the System emails screen counts. 🛑 NEVER LET IT STOP AN EMAIL: a
 *  failed write is dropped, because the email has already gone. */
export async function recordSystemEmailSend(key: string, held: boolean): Promise<void> {
  // Only catalogued emails: the deliver path also carries staff's own notes.
  if (!REGISTRY.some((r) => r.def.key === key)) return;
  try {
    await db.insert(systemEmailSends).values({ key, held });
  } catch (e) {
    console.error(`[system-emails] could not record a ${key} send: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function sendSystemEmail(
  key: SystemEmailKey,
  to: string | string[],
  opts: {
    vars?: Record<string, string>;
    /** `null` sends the email without its button (see `resolveSystemEmail`). */
    ctaUrl?: string | null;
    replyTo?: string;
    answers?: AnswerRow[];
    /** The marketing footer, for a template with a `consentCategory` only: the
     *  caller has checked the consent and passes this recipient's own links. */
    footerLinks?: FooterLinks;
    /** The welcome will ask this recipient to set up two-factor (`mustSetUpTwoFactor`); a template's `twoFactorNote` shows only then. */
    needsTwoFactor?: boolean;
  } = {},
): Promise<{ result: SendResult; subject: string; text: string; html: string }> {
  const { subject, email } = await resolveSystemEmail(key, { vars: opts.vars, ctaUrl: opts.ctaUrl, answers: opts.answers, footerLinks: opts.footerLinks, needsTwoFactor: opts.needsTwoFactor });
  const result = await sendEmail({ to, subject, html: email.html, text: email.text, ...(opts.replyTo ? { replyTo: opts.replyTo } : {}), ...(email.unsubscribeUrl ? { listUnsubscribe: email.unsubscribeUrl } : {}) });
  if (result.ok) void recordSystemEmailSend(key, sendWasHeld(result.withheld === true));
  return { result, subject, text: email.text, html: email.html };
}

/**
 * Catalogued copy → the blocks of a campaign: a heading, one text block per
 * paragraph (a blank line is a paragraph break, as in every editable body),
 * and a button when the label is set. The button's destination is the
 * caller's, never the office's, like every system-email CTA.
 *
 * Shared by the two features that schedule a template as a campaign
 * (services/journal-calls.ts, services/conference-calls.ts) and by the preview
 * below, so what the office previews is what the campaign carries.
 */
export function copyBlocks(copy: { heading: string; body: string; ctaLabel: string | null }, ctaUrl: string): EmailBlock[] {
  const blocks: EmailBlock[] = [];
  if (copy.heading.trim()) blocks.push({ type: "heading", text: copy.heading.trim() });
  for (const para of copy.body.split(/\n{2,}/)) {
    const text = para.trim();
    if (text) blocks.push({ type: "text", text });
  }
  // No button when the office has cleared the label: an empty button is worse
  // than none.
  if (copy.ctaLabel?.trim()) blocks.push({ type: "button", label: copy.ctaLabel.trim(), url: ctaUrl });
  return blocks;
}

/**
 * The preview of a template, as the member will get it.
 *
 * 🛑 A CAMPAIGN TEMPLATE IS PREVIEWED AS A CAMPAIGN, not through the
 * transactional renderer, whose footer says "This is a service email, so it
 * has no unsubscribe link" of an email whose real send carries one. The links
 * here are stand-ins: the real ones are per recipient.
 */
function renderPreview(def: EditableEmailDef, copy: EffectiveCopy, ctaUrl: string): RenderedEmail {
  // One person's email that needs consent: the booking emails' look, with the
  // category's footer. Stand-in links, as below.
  if (def.consentCategory) {
    const footerLinks = { unsubscribe: { url: `${BASE}/email-preferences`, label: emailCategoryLabel(def.consentCategory) }, preferencesUrl: `${BASE}/email-preferences` };
    return renderCopy(def, copy, def.sample, ctaUrl, def.sampleAnswers, footerLinks).email;
  }
  if (!def.campaignCategory) return renderCopy(def, copy, def.sample, ctaUrl, def.sampleAnswers, undefined, true).email;
  const filled = { heading: fillTemplate(copy.heading, def.sample), body: fillTemplate(copy.body, def.sample), ctaLabel: copy.ctaLabel };
  return renderCampaign({
    subject: fillTemplate(copy.subject, def.sample),
    blocks: copyBlocks(filled, ctaUrl),
    footerLinks: {
      unsubscribe: { url: `${BASE}/email-preferences`, label: emailCategoryLabel(def.campaignCategory) },
      preferencesUrl: `${BASE}/email-preferences`,
    },
  });
}

/** The default rendered with sample vars — for the read-only preview registry
 *  (keeps the preview in step with what actually sends). */
function renderEditableSample(key: string): RenderedEmail {
  const def = editableEmailDef(key)!;
  return renderPreview(def, effectiveCopy(def, null), `${BASE}/account`);
}

/** The saved override as stored — every field nullable (NULL = inherit default). */
type RawOverride = { subject: string | null; heading: string | null; body: string | null; ctaLabel: string | null; footerNote: string | null };

export type EditableEmailView = {
  def: { key: string; name: string; when: string; kind: "action" | "notice"; placeholders: EditableEmailDef["placeholders"] };
  defaults: EditableEmailDef["defaults"];
  override: RawOverride | null;
  effective: EffectiveCopy;
  previewHtml: string;
};

/** One editable email — defaults, current override, effective copy, and a
 *  sample-filled preview of the effective copy. Emails read. */
export async function getEditableEmail(actor: Actor, key: string): Promise<EditableEmailView | null> {
  assertSystemEmailAccess(actor, "read", key);
  const def = staffEmailDef(key);
  if (!def || def.fixedWording) return null;
  const row = await loadOverride(key);
  const copy = effectiveCopy(def, row);
  const email = renderPreview(def, copy, `${BASE}/account`);
  return {
    def: { key: def.key, name: def.name, when: def.when, kind: def.kind, placeholders: def.placeholders },
    defaults: def.defaults,
    override: row ? { subject: row.subject, heading: row.heading, body: row.body, ctaLabel: row.ctaLabel, footerNote: row.footerNote } : null,
    effective: copy,
    previewHtml: email.html,
  };
}

/**
 * 🛑 THE EMAILS A KEY MAY NOT REWORD. A key rewords every other system email
 *, each change held for
 * its owner with no new link, phone number or mixed-alphabet word, and at most
 * 400 characters changed in one place (services/agent-changes.ts). These four
 * touch sign-in or govern agents (risk 4), and only staff signed in to
 * Harbour reword them.
 */
export const KEY_REFUSED_EMAILS: Partial<Record<SystemEmailKey, string>> = {
  "api-key-alert": "it tells a key’s owner what their key is doing",
  "staff-change-notice": "it is the superadmins' alarm for a change to staff access",
  "password-reset": "it carries a sign-in link",
  "set-password-link": "it carries a sign-in link",
  "email-change-confirm": "it carries the link that moves a sign-in to a new address",
  "email-changed": "it is the old address's only alarm that a sign-in moved",
  "address-confirm": "it carries a link that proves an address",
  "membership-verify-email": "it carries a link that proves an address and signs in",
};

export const keyMayEditEmail = (key: string): boolean => !Object.hasOwn(KEY_REFUSED_EMAILS, key);
export const SYSTEM_EMAIL_KEY_REFUSED = "That email is reworded in Harbour, signed in, on the Emails screen's System emails, not with an API key.";

/**
 * 🛑 A SYSTEM EMAIL'S WORDING IS A SUPERADMIN'S. Signed in, `assertSuperadmin`.
 * With an API key (the agent tools), only a superadmin's key, and
 * only with Emails at the level asked (`level`), the lower of the key and the
 * role as everywhere. A key reads every system email, and changes any but
 * those on `KEY_REFUSED_EMAILS`.
 * A key's change is held for its owner (lib/api-key-routes.ts).
 */
export function assertSystemEmailAccess(actor: Actor, level: "read" | "edit", key?: string): void {
  if (!actor?.viaKey) return assertSuperadmin(actor);
  if (!holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Only a superadmin's key can read or change a system email's wording.");
  assertCan(actor, "emails", level);
  if (level === "edit" && key && editableEmailDef(key) && !keyMayEditEmail(key)) throw new ServiceError("forbidden", SYSTEM_EMAIL_KEY_REFUSED);
}

export type SystemEmailFields = { subject?: string | null; heading?: string | null; body?: string | null; ctaLabel?: string | null; footerNote?: string | null };

/** Save an override. Each blank field reverts to the default; when every field
 *  is blank the row is deleted (fully back to default). Emails write. */
export async function setSystemEmailOverride(actor: Actor, key: string, fields: SystemEmailFields): Promise<{ ok: boolean }> {
  assertSystemEmailAccess(actor, "edit", key);
  const def = staffEmailDef(key);
  if (!def) throw new ServiceError("not_found", "Unknown system email");
  if (def.fixedWording) throw new ServiceError("forbidden", "That email’s wording is fixed.");
  const norm = (v?: string | null): string | null => {
    const t = typeof v === "string" ? v.trim() : "";
    return t.length ? t : null;
  };
  const subject = norm(fields.subject);
  const heading = norm(fields.heading);
  const body = norm(fields.body);
  // Only accept a ctaLabel/footerNote where the template actually has one.
  const ctaLabel = def.defaults.ctaLabel != null ? norm(fields.ctaLabel) : null;
  const footerNote = def.defaults.footerNote != null ? norm(fields.footerNote) : null;

  if (!subject && !heading && !body && !ctaLabel && !footerNote) {
    await db.delete(systemEmailOverrides).where(eq(systemEmailOverrides.key, key));
    return { ok: true };
  }
  const values = { key, subject, heading, body, ctaLabel, footerNote, updatedBy: actor?.id ?? null, updatedAt: new Date() };
  await db
    .insert(systemEmailOverrides)
    .values(values)
    .onConflictDoUpdate({ target: systemEmailOverrides.key, set: { subject, heading, body, ctaLabel, footerNote, updatedBy: values.updatedBy, updatedAt: values.updatedAt } });
  return { ok: true };
}

/** Revert a template to its built-in default. Emails write. */
export async function resetSystemEmailOverride(actor: Actor, key: string): Promise<{ ok: boolean }> {
  assertSuperadmin(actor);
  await db.delete(systemEmailOverrides).where(eq(systemEmailOverrides.key, key));
  return { ok: true };
}
