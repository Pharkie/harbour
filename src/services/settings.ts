import { eq } from "drizzle-orm";
import { OFFICE_EMAIL } from "../lib/contact-topics.js";
import { headerText, mailboxHeader } from "../lib/email-headers.js";

import { db } from "../db/client.js";
import { ORG_CHARITY_NUMBER, ORG_CONTACT_EMAIL, ORG_NAME, ORG_POSTAL_ADDRESS, mailbox } from "../lib/org.js";
import { appSettings } from "../db/schema/index.js";
import {
  COMMITTEE_TICKET_SCOPES,
  COMMITTEE_TICKET_SCOPE_LABEL,
  DEFAULT_COMMITTEE_TICKET_SCOPE,
  parseCommitteeTicketScope,
  type CommitteeTicketScope,
} from "../lib/event-comp.js";
import {
  callTemplateLabel,
  DEFAULT_JOURNAL_CALL_DEFAULTS_JSON,
  parseJournalCallDefaults,
  type JournalCallDefaults,
} from "../lib/journal-calls.js";
import { moduleOn } from "../lib/modules.js";
import { callOffsetLabel } from "../lib/scheduled-emails.js";
import { DEFAULT_SEND_COUNTDOWN_SECONDS, SEND_COUNTDOWN_LABEL, asSendCountdownSeconds, type SendCountdownSeconds } from "../lib/send-countdown.js";
import { parseOfflineSections, serialiseOfflineSections, type AppSectionKey } from "../lib/site-sections.js";
import { siteModeOf, type SiteMode } from "../lib/site-offline.js";
import {
  UKCP_RENEWALS_MODE_LABEL,
  cleanUkcpTesters,
  parseUkcpRenewalsMode,
  ukcpRenewalsVisible,
  type UkcpRenewalsMode,
  type UkcpRenewalsSetting,
} from "../lib/ukcp-renewals.js";
import { recordAudit } from "./audit.js";
import { assertSection, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { holdsRole } from "../lib/capabilities.js";

// Settings — org/app config, the single `app_settings` row. Read + write,
// superadmin.
//
// 🛑 Membership tiers are written only by services/membership-tiers.ts, never
// here. `useSettings` sends every slice it holds on every save, so a second
// writer here would put the price the Settings screen loaded back over one the
// tiers screen has just saved.

export type SettingsView = {
  society: { name: string; charityNo: string; address: string; email: string };
  giftAid: {
    /** The charity's HMRC Gift Aid reference. Null/empty = NOT CONFIGURED: with
     *  no reference, donation forms collect no declaration anywhere and Reports
     *  show nothing claimed. We don't gather tax declarations we have no means to
     *  file. */
    hmrcReference: string;
  };
  journal: {
    defaultAccess: string;
    /** Flat global single-article price (pence); null = not yet configured. */
    articlePricePennies: number | null;
    /** Flat global single-issue price (pence); null = not yet configured. */
    issuePricePennies: number | null;
    /** What a NEW issue's calls for contributions start as. The timeline itself
     *  belongs to each issue. Readable here, written only by
     *  `setJournalCallDefaults` — see the note on `SettingsUpdate`. */
    callDefaults: JournalCallDefaults;
  };
  /** `fromLocal` is the part BEFORE the @ — the domain is fixed (see
   *  `senderLocalPart`). `fromEmail` is the assembled address, for display. */
  email: {
    fromName: string;
    fromLocal: string;
    fromEmail: string;
    /** The undo window on a live bulk send, in seconds — one of 0, 10, 30, 60.
     *  **0 means no countdown at all**, and no way to stop the send. See
     *  `sendCountdownSeconds` below and src/lib/send-countdown.ts. */
    bulkSendCountdownSeconds: SendCountdownSeconds;
  };
  /** Records and retention (design Rev B §24, §31, §36). Nothing destructive
   *  lives in Settings. These two numbers are the Society's to assert, not a
   *  developer's to hardcode. */
  records: {
    /** How long a lapsed membership waits before the auto-archive job files it
     *  away. */
    autoArchiveAfterMonths: number;
    /** Years financial records are kept, interpolated into the erase dialog's
     *  copy. Six is HMRC's ask of a charity and a DEFAULT — not a fact verified
     *  for the Society, which is exactly why it is editable (§36). */
    retentionYears: number;
  };
  membership: {
    /** The annual UKCP registration fee (pence); null = not yet configured, which
     *  errors at point of sale rather than charging a stale hardcoded figure. */
    ukcpRegistrationFeePennies: number | null;
    /** The five-year re-accreditation's fee (pence), charged instead of the
     *  annual fee in a registrant's five-year year; null = not yet configured,
     *  which errors at point of sale as the annual fee does. */
    ukcpReaccreditationFeePennies: number | null;
    /** Whether the joining and renewal wizard asks the equality monitoring
     *  survey. See `equalitySurveyEnabled` below. */
    equalitySurveyEnabled: boolean;
  };
  events: {
    /** Which events the committee's free ticket applies to. Pending the
     *  committee's own answer — see lib/event-comp.ts. */
    committeeTicketScope: CommitteeTicketScope;
  };
  /** The UKCP renewals switch (lib/ukcp-renewals.ts). */
  ukcpRenewals: { mode: UkcpRenewalsMode; testers: string[] };
};

// Defaults used to seed the row (and as a fallback if it's somehow missing).
export const DEFAULT_SETTINGS = {
  societyName: ORG_NAME,
  charityNo: ORG_CHARITY_NUMBER ?? "",
  address: ORG_POSTAL_ADDRESS.join(", "),
  contactEmail: ORG_CONTACT_EMAIL,
  journalDefaultAccess: "paywall",
  // Not configured, deliberately: the Society has no HMRC reference on file, so
  // Gift Aid collects nothing until someone enters one.
  giftAidHmrcReference: null as string | null,
  journalArticlePricePennies: 300,
  journalIssuePricePennies: 2500,
  ukcpRegistrationFeePennies: 5500,
  // Mirrors migration 20261012T021036, which sets it on the existing row.
  ukcpReaccreditationFeePennies: 7000,
  // Mirrors the column defaults in migrations 0116/0117 — these must be here as
  // well as on the column, because this object is the fallback when the config
  // row is missing (and is what resetDb seeds in tests). Without them the two
  // fields read `undefined` rather than a number.
  retentionYears: 6,
  autoArchiveAfterMonths: 24,
  // Mirrors the column default in migration 20260915T122909, and is not a
  // literal: the number lives in lib/send-countdown.ts with the option list it
  // belongs to.
  bulkSendCountdownSeconds: DEFAULT_SEND_COUNTDOWN_SECONDS as number,
  // Mirrors the column default in migration 20260903T182125, and is the
  // fallback when there is no config row at all.
  committeeTicketScope: DEFAULT_COMMITTEE_TICKET_SCOPE as string,
  // Mirrors the column default in migration 20260929T145023: off until the
  // trustees settle the survey's lawful basis and retention.
  equalitySurveyEnabled: false,
  emailFromName: ORG_NAME,
  emailFromEmail: ORG_CONTACT_EMAIL,
  // Everything serving. Mirrors the column default, and is the fallback when
  // there is no config row at all — a missing row must not take the site down.
  sectionsOffline: "[]",
  // Mirrors the column default in migration 20260915T193946, and — like the cap
  // and the countdown above — is not a literal: the numbers live in
  // lib/journal-calls.ts. Here as well as on the column because this object is
  // the fallback when the config row is missing and is what resetDb seeds in
  // tests.
  journalCallDefaults: DEFAULT_JOURNAL_CALL_DEFAULTS_JSON,
  // Mirrors the column defaults in migration 20261110T234315: on, so a missing
  // row changes nothing.
  ukcpRenewals: "on",
  ukcpRenewalsTesters: "[]",
};

/**
 * One row, read on EVERY public request, so it is memoised for five seconds.
 * Every write below invalidates, so the admin never reads its own save stale;
 * the public pays at most one query per five seconds instead of one per
 * request.
 */
let configCache: { row: Awaited<ReturnType<typeof readConfigRow>>; at: number } | null = null;
const CONFIG_TTL_MS = 5_000;

async function readConfigRow() {
  const [row] = await db.select().from(appSettings).limit(1);
  return row;
}

async function configRow() {
  // No caching under vitest: integration tests truncate and reseed the table
  // DIRECTLY, which no service write invalidates — a 5s TTL there serves the
  // previous test's row and the failure blames whichever test runs second.
  if (process.env.VITEST) return readConfigRow();
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.row;
  const row = await readConfigRow();
  configCache = { row, at: Date.now() };
  return row;
}

function invalidateConfigCache(): void {
  configCache = null;
}

/**
 * 🛑 THE DOMAIN IS NOT THE OFFICE'S TO CHANGE, and that is a deliverability
 * constraint rather than a preference: SES will only send from a domain the
 * Society has verified, so an address on any other domain is mail that silently
 * fails to leave. The office chooses the MAILBOX — `noreply`, `info`,
 * `membership` — and Harbour appends the verified domain. The send path reads
 * the result (`configuredSenderHeader`), which is why the address half is
 * constrained.
 */
export function senderLocalPart(raw: string): string {
  // Accept a pasted full address by keeping only what precedes the first @.
  const local = String(raw ?? "").trim().toLowerCase().split("@")[0] ?? "";
  // RFC 5321 dot-atom, which is every mailbox the Society will ever want, minus
  // the quoted-string form nobody should be typing into an admin field.
  const cleaned = local.replace(/[^a-z0-9._+-]/g, "");
  return cleaned.replace(/^[.]+|[.]+$/g, "").slice(0, 64) || "noreply";
}

const localPartOf = (address: string): string => senderLocalPart(address);

/**
 * The From header every send uses unless the caller names its own.
 *
 * NO ACTOR: this is read on the send path, including by background jobs that
 * have no one to authorise. It exposes the Society's own sending identity, which
 * is on every email it has ever sent, so there is nothing here to guard.
 *
 * Precedence: an explicit per-message From (a campaign's chosen role mailbox)
 * beats this; this beats the EMAIL_FROM env fallback in ses.ts, because it is
 * the live admin-edited value and that is a bootstrap default. Null when the
 * settings row is missing, so ses.ts keeps its own fallback.
 */
export async function configuredSenderHeader(): Promise<string | null> {
  const cfg = await configRow();
  if (!cfg) return null;
  const name = headerText(cfg.emailFromName ?? "") || ORG_NAME;
  return mailboxHeader(name, mailbox(senderLocalPart(cfg.emailFromEmail)));
}

/**
 * Which sections are offline. PUBLIC — no actor — because the nav, the sitemap
 * and every section route ask it on an ordinary visitor's request.
 *
 * 🛑 Fails OPEN on any error: an unreachable or unreadable config row means the
 * site serves, never that it goes dark. A control that can take the public site
 * down by accident is worse than no control.
 */
export async function offlineSections(): Promise<AppSectionKey[]> {
  try {
    const row = await configRow();
    return parseOfflineSections(row?.sectionsOffline ?? DEFAULT_SETTINGS.sectionsOffline);
  } catch {
    return [];
  }
}

/**
 * The same list for a WRITER, which must not fail open: a change worked out
 * against an unreadable row would read every section as serving, and put back
 * nothing (`setSectionsOffline` in site-pages.ts).
 */
export async function storedOfflineSections(): Promise<AppSectionKey[]> {
  const row = await configRow();
  return parseOfflineSections(row?.sectionsOffline ?? DEFAULT_SETTINGS.sectionsOffline);
}

/**
 * 🛑 IS THE WHOLE PUBLIC SITE OFF? Public, uncached, and FAILS OPEN.
 *
 * Read on every public request, so it swallows its own errors and answers
 * "serving" — a database blip must not be able to take the site down, which is
 * the same rule `offlineSections` follows and for the same reason.
 */
export async function siteIsOffline(): Promise<boolean> {
  try {
    const row = await configRow();
    return row?.siteOffline ?? false;
  } catch {
    return false;
  }
}

/**
 * Who may throw the kill switch or put the site back: a superadmin signed in,
 * or a superadmin's key with Website at Edit (the `take_site_offline` agent
 * tool, held for its owner's yes). The screen's gate is superadmin, and the
 * role holds none narrower.
 */
export function assertSiteSwitch(actor: Actor): void {
  if (!actor?.viaKey) return assertSuperadmin(actor);
  if (!holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Only a superadmin's key can take the whole site offline or put it back.");
  assertSection(actor, "website", "write");
}

/**
 * Throw the kill switch, or put the site back.
 *
 * SUPERADMIN, not `website:write`. Every other control in the Website section
 * affects one page or one section; this one takes the Society's entire public
 * presence down, and the roles doc gives website_editor the job of editing
 * copy, not of deciding the site should stop existing for the afternoon.
 */
export async function setSiteOffline(actor: Actor, offline: boolean): Promise<boolean> {
  assertSiteSwitch(actor);
  const row = await configRow();
  if (row) await db.update(appSettings).set({ siteOffline: offline }).where(eq(appSettings.id, row.id));
  else await db.insert(appSettings).values({ ...DEFAULT_SETTINGS, siteOffline: offline });
  invalidateConfigCache();
  await recordAudit({
    actor,
    action: offline ? "website.site_taken_offline" : "website.site_put_back",
    subjectLabel: offline ? "the whole public site" : "the whole public site is back",
    detail: { offline },
  });
  return offline;
}

/** The last mode read, for `siteMode` to fall back on. */
let lastSiteMode: SiteMode | null = null;

/**
 * 🛑 WHO THE WHOLE SITE SERVES (lib/site-offline.ts `SiteMode`), read on every
 * request. It FAILS CLOSED, unlike `siteIsOffline`: Signed-in only is a
 * privacy gate, and a read that fails while the page's own queries succeed
 * must not hand a signed-out visitor a therapist's profile. On an error it
 * answers the last mode it read, and with none, Signed-in only.
 */
export async function siteMode(): Promise<SiteMode> {
  try {
    const row = await configRow();
    lastSiteMode = row ? siteModeOf(row) : "public";
    return lastSiteMode;
  } catch {
    return lastSiteMode ?? "signed_in_only";
  }
}

/**
 * 🛑 THE CURRENT LOGO, NOT THE NEW MARK, for a signed-out visitor while the
 * site is Signed-in only: the brand mark is held back until launch, and the
 * pages a signed-out visitor can reach are the only ones anybody without an
 * account sees. Signed in, and in Public or Unpublished, the brand as ever.
 * Read by OrgMark.astro (header and footer) and SiteLayout.astro (icons and
 * the share image).
 */
export async function showsCurrentLogo(signedIn: boolean): Promise<boolean> {
  return !signedIn && (await siteMode()) === "signed_in_only";
}

/**
 * Set the site to Public, Signed-in only or Offline: the Pages screen's one
 * control. Superadmin, as the kill switch is (`assertSiteSwitch`), and audited
 * as the event each state is.
 */
export async function setSiteMode(actor: Actor, mode: SiteMode): Promise<SiteMode> {
  assertSiteSwitch(actor);
  const values = { siteOffline: mode === "offline", siteSignedInOnly: mode === "signed_in_only" };
  const row = await configRow();
  if (row) await db.update(appSettings).set(values).where(eq(appSettings.id, row.id));
  else await db.insert(appSettings).values({ ...DEFAULT_SETTINGS, ...values });
  invalidateConfigCache();
  await recordAudit({
    actor,
    action: mode === "offline" ? "website.site_taken_offline" : mode === "signed_in_only" ? "website.site_signed_in_only" : "website.site_put_back",
    subjectLabel: mode === "offline" ? "the whole public site" : mode === "signed_in_only" ? "the whole site, for people signed in" : "the whole public site is back",
    detail: { mode },
  });
  return mode;
}

export async function getSettings(actor: Actor): Promise<SettingsView> {
  assertSuperadmin(actor);
  return readSettings();
}

/**
 * A section's settings panel, read with an agent's key (docs/agents-parity.md,
 * "Rulings of 3 Nov": settings are read-only to agents, not hidden). The
 * panel's screen loads Settings' own route, a superadmin's, so this is a
 * superadmin's key with that section at View. No key saves a panel:
 * `updateSettings` is signed in only.
 */
export async function readPanelForKey<P extends "events" | "email">(actor: Actor, panel: P): Promise<SettingsView[P]> {
  if (!holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Only a superadmin's key can read a section's settings.");
  assertSection(actor, panel === "email" ? "emails" : "events", "read");
  return (await readSettings())[panel];
}

async function readSettings(): Promise<SettingsView> {
  const cfg = (await configRow()) ?? DEFAULT_SETTINGS;
  return {
    society: { name: cfg.societyName, charityNo: cfg.charityNo, address: cfg.address, email: cfg.contactEmail },
    giftAid: { hmrcReference: cfg.giftAidHmrcReference ?? "" },
    journal: {
      defaultAccess: cfg.journalDefaultAccess,
      articlePricePennies: cfg.journalArticlePricePennies ?? null,
      issuePricePennies: cfg.journalIssuePricePennies ?? null,
      callDefaults: parseJournalCallDefaults(cfg.journalCallDefaults),
    },
    email: {
      fromName: cfg.emailFromName,
      fromLocal: localPartOf(cfg.emailFromEmail),
      fromEmail: cfg.emailFromEmail,
      bulkSendCountdownSeconds: asSendCountdownSeconds(cfg.bulkSendCountdownSeconds) ?? DEFAULT_SEND_COUNTDOWN_SECONDS,
    },
    records: { autoArchiveAfterMonths: cfg.autoArchiveAfterMonths, retentionYears: cfg.retentionYears },
    membership: {
      ukcpRegistrationFeePennies: cfg.ukcpRegistrationFeePennies ?? null,
      ukcpReaccreditationFeePennies: cfg.ukcpReaccreditationFeePennies ?? null,
      equalitySurveyEnabled: cfg.equalitySurveyEnabled ?? false,
    },
    events: {
      committeeTicketScope: parseCommitteeTicketScope(cfg.committeeTicketScope),
    },
    ukcpRenewals: { mode: parseUkcpRenewalsMode(cfg.ukcpRenewals), testers: cleanUkcpTesters(cfg.ukcpRenewalsTesters) },
  };
}

/** The UKCP renewals switch as stored. No permission assertion: every
 *  request that touches the feature asks it. A missing row answers on.
 *  Beneath the UKCP module (lib/modules.ts): with it off, the switch reads as
 *  Off whatever is stored. */
export async function ukcpRenewalsSetting(): Promise<UkcpRenewalsSetting> {
  if (!moduleOn("ukcp")) return { mode: "off", testers: [] };
  const cfg = await configRow();
  return { mode: parseUkcpRenewalsMode(cfg?.ukcpRenewals), testers: cleanUkcpTesters(cfg?.ukcpRenewalsTesters ?? "[]") };
}

/** CAN THIS PERSON SEE UKCP RENEWALS? The server's one answer, from
 *  `ukcpRenewalsVisible` (lib/ukcp-renewals.ts). Takes an actor or an id. */
export async function canSeeUkcpRenewals(who: { id?: string } | string | null | undefined): Promise<boolean> {
  const id = typeof who === "string" ? who : who?.id;
  return ukcpRenewalsVisible(await ukcpRenewalsSetting(), id);
}

/** `rows` less anyone who cannot see UKCP renewals: what a UKCP reminder job
 *  sends to. The same rows when the switch is on. */
export async function ukcpRenewalViewers<T extends { memberId: string }>(rows: T[]): Promise<T[]> {
  const setting = await ukcpRenewalsSetting();
  if (setting.mode === "on") return rows;
  return rows.filter((r) => ukcpRenewalsVisible(setting, r.memberId));
}

/**
 * The flat global journal prices (pence), read from the single config row.
 * Throws if either is unset — there is NO hardcoded fallback: prices are
 * configured in Journal → Journal settings and must be set before anything
 * can be sold. Public (no admin assertion) — used by the paywall display and
 * the purchase flow.
 */
export async function getJournalPrices(): Promise<{ articlePricePennies: number; issuePricePennies: number }> {
  const cfg = await configRow();
  const article = cfg?.journalArticlePricePennies ?? null;
  const issue = cfg?.journalIssuePricePennies ?? null;
  if (article == null || issue == null) {
    throw new ServiceError("invalid", "Journal prices are not configured — set the single-article and single-issue price in Settings → Journal.");
  }
  return { articlePricePennies: article, issuePricePennies: issue };
}

/**
 * The Society's general contact address — Settings → Society → Contact email.
 *
 * Public (no admin assertion): the Contact page and its relay both need it, and
 * neither has an actor. It falls back to the constant in lib/contact-topics.ts
 * rather than throwing, because an unset value here must not take down the
 * public Contact form — the worst case is that a message goes to that fallback
 * address.
 */
export async function getOfficeEmail(): Promise<string> {
  const cfg = await configRow();
  return cfg?.contactEmail?.trim() || OFFICE_EMAIL;
}

/**
 * The Society's postal details — Settings → Society → Registered address and
 * Registered charity no. Public like `getOfficeEmail`: the Contact page's "By
 * post" column reads them with no actor. The address is one line of text in
 * Settings, so each comma or line break starts a new line on the page. An unset
 * value falls back to the code constant rather than printing a blank column.
 */
export async function getPostalDetails(): Promise<{ addressLines: string[]; charityNo: string | null }> {
  const cfg = await configRow();
  const lines = (cfg?.address ?? "").split(/[,\n]/).map((l) => l.trim()).filter(Boolean);
  return {
    addressLines: lines.length ? lines : [...ORG_POSTAL_ADDRESS],
    charityNo: cfg?.charityNo?.trim() || ORG_CHARITY_NUMBER,
  };
}

/**
 * The undo window on a live bulk send, in seconds — what `sendCampaign` waits
 * before the first message leaves. One of 0, 10, 30, 60.
 *
 * 🛑 READ AT THE MOMENT OF THE SEND, never cached into a module constant. The
 * office changing this between two sends must change the second one, and the
 * value is one small read off a row that is already cached (`configRow`).
 *
 * 🛑 FAILS TO 30, NOT TO 0. Anything not on the list — a missing settings row,
 * a hand-edited column, a NaN — answers with the default rather than with the
 * value it found, and the default is the one with an undo: the SAFER answer.
 * A broken settings read must not be able to silently remove the one window in
 * which a wrong send can be stopped.
 */
export async function sendCountdownSeconds(): Promise<SendCountdownSeconds> {
  const cfg = await configRow();
  return asSendCountdownSeconds(cfg?.bulkSendCountdownSeconds) ?? DEFAULT_SEND_COUNTDOWN_SECONDS;
}

/**
 * Which events the ExCo ticket comp applies to.
 *
 * 🛑 NO PERMISSION ASSERTION: this is read by the PUBLIC event page, to decide what the booking
 * panel quotes a committee member. Gating it would 403 the one reader that
 * matters. Nothing here is confidential — it is a rule about prices the event
 * pages already show.
 *
 * Changing it is a different matter and goes through `updateSettings`
 * (superadmin), which audits it.
 */
export async function committeeTicketScope(): Promise<CommitteeTicketScope> {
  const cfg = await configRow();
  return parseCommitteeTicketScope(cfg?.committeeTicketScope);
}

/**
 * What a NEW issue's calls for contributions start as.
 *
 * No actor: the scheduler reads it while acting for an editor who is already
 * gated, and it is configuration rather than member data. A missing config row
 * yields the built-in defaults (12 weeks and 2 weeks) rather than nothing.
 */
export async function journalCallDefaults(): Promise<JournalCallDefaults> {
  const cfg = await configRow();
  return parseJournalCallDefaults(cfg?.journalCallDefaults);
}

/** The defaults as one readable clause for the audit trail — "on · Call for
 *  contributions 12 weeks before, Reminder 2 weeks before". The entry has to
 *  answer "changed from what, to what" without anybody opening the screen, by
 *  which time the old list is gone. "none" rather than "" because an empty list
 *  is a real instruction here (schedule nothing for a new issue) and
 *  `detailLine` in AuditTrail.tsx drops empty-string values. */
const callDefaultsLine = (d: JournalCallDefaults): string => {
  const rows = d.calls.map((c) => `${callTemplateLabel(c.template)} ${callOffsetLabel(c.offsetDays)}`).join(", ");
  return `${rows || "none"} at ${d.sendAtTime}`;
};

/**
 * Replace what a new issue's calls start as.
 *
 * 🛑 `journal:write`, NOT `settings:write`: the decision follows the
 * responsibility. What the journal asks contributors for,
 * and how far ahead, is the editor's judgement in exactly the way a workshop's
 * price is the events admin's; a `journal_admin` has no settings access at all,
 * so leaving this on `updateSettings` would put a superadmin in front of it.
 *
 * It does NOT widen the rest of Journal settings: the default access and the
 * two prices are still `settings:write`, and the screen draws each block
 * only for whoever may change it.
 *
 * 🛑 THESE ARE DEFAULTS FOR A NEW ISSUE AND NOTHING MORE. Changing them does not
 * touch an issue that already has calls — those live on the issue, and moving
 * somebody's scheduled send from a settings screen they were not looking at is
 * the kind of action-at-a-distance this shape exists to avoid.
 */
export async function setJournalCallDefaults(actor: Actor, input: unknown): Promise<JournalCallDefaults> {
  assertSection(actor, "journal", "write");
  const after = parseJournalCallDefaults(input);
  const [row] = await db.select({ id: appSettings.id, previous: appSettings.journalCallDefaults }).from(appSettings).limit(1);
  const value = JSON.stringify(after);
  if (row) await db.update(appSettings).set({ journalCallDefaults: value, updatedAt: new Date() }).where(eq(appSettings.id, row.id));
  else await db.insert(appSettings).values({ ...DEFAULT_SETTINGS, journalCallDefaults: value });
  invalidateConfigCache();
  // Filed under the `journal` kind, not with the Settings entries: the kind
  // follows who can do it, not which screen it lives on. No `subjectId` —
  // audit_log.subject_id is a foreign key to MEMBERS and a publication default
  // has no member subject.
  await recordAudit({
    actor,
    action: "journal.call_defaults_changed",
    detail: { from: callDefaultsLine(parseJournalCallDefaults(row?.previous)), to: callDefaultsLine(after) },
  });
  return after;
}

/** The fee, or null when the office hasn't set one — for surfaces that must
 *  RENDER rather than fail. `getUkcpRegistrationFeePennies` throws on purpose
 *  (a silent default is how a wrong price gets charged for months); a member's
 *  account page showing "Not set" is the honest version of the same fact. */
export async function ukcpRegistrationFeeOrNull(): Promise<number | null> {
  return (await configRow())?.ukcpRegistrationFeePennies ?? null;
}

/** The five-year re-accreditation's fee, or null when unset, for the same
 *  surfaces as `ukcpRegistrationFeeOrNull`. */
export async function ukcpReaccreditationFeeOrNull(): Promise<number | null> {
  return (await configRow())?.ukcpReaccreditationFeePennies ?? null;
}

/**
 * The annual UKCP registration fee, in pence.
 *
 * A setting rather than a hardcoded number: UKCP changing its fee should be an
 * admin edit, not a migration and a deploy. Throws rather than falling back to
 * a literal — a silent default is how a wrong price gets charged for months.
 */
export async function getUkcpRegistrationFeePennies(): Promise<number> {
  const cfg = await configRow();
  const fee = cfg?.ukcpRegistrationFeePennies ?? null;
  if (fee == null) {
    throw new ServiceError("invalid", "The UKCP registration fee isn't configured — set it in Settings.");
  }
  return fee;
}

/** The five-year re-accreditation's fee, in pence, charged instead of the
 *  annual fee in a registrant's five-year year. Throws when unset, as the
 *  annual fee does. */
export async function getUkcpReaccreditationFeePennies(): Promise<number> {
  const fee = (await configRow())?.ukcpReaccreditationFeePennies ?? null;
  if (fee == null) {
    throw new ServiceError("invalid", "The five-year re-accreditation fee isn't configured. Set it in Settings.");
  }
  return fee;
}

/**
 * Whether the joining and renewal wizard asks the equality monitoring survey.
 * Off until the trustees settle its lawful basis and retention, because the
 * answers are special-category data.
 *
 * No permission assertion: the wizard reads it for the member walking it.
 * Changing it goes through `updateSettings` (superadmin), which audits it.
 * A missing row answers off.
 */
export async function equalitySurveyEnabled(): Promise<boolean> {
  return (await configRow())?.equalitySurveyEnabled === true;
}

/** Article access values (mirrors journalArticles.access). */
export type ArticleAccess = "open" | "paywall";

/** The default access applied to a newly created article (Journal → Journal settings).
 *  Public; falls back to paywall for any legacy/free-text value. */
export async function getDefaultArticleAccess(): Promise<ArticleAccess> {
  const cfg = await configRow();
  return cfg?.journalDefaultAccess === "open" ? "open" : "paywall";
}

export type SettingsUpdate = {
  society?: Partial<{ name: string; charityNo: string; address: string; email: string }>;
  giftAid?: Partial<{ hmrcReference: string }>;
  // 🛑 `callDefaults` IS DELIBERATELY NOT HERE: it is readable in SettingsView
  // but written by `setJournalCallDefaults` alone, because what the journal asks for and when
  // is the EDITOR's to decide and `updateSettings` is superadmin.
  journal?: Partial<{ defaultAccess: string; articlePricePennies: number | null; issuePricePennies: number | null }>;
  email?: Partial<{ fromName: string; fromLocal: string; bulkSendCountdownSeconds: number }>;
  records?: Partial<{ autoArchiveAfterMonths: number; retentionYears: number }>;
  membership?: Partial<{ ukcpRegistrationFeePennies: number | null; ukcpReaccreditationFeePennies: number | null; equalitySurveyEnabled: boolean }>;
  events?: Partial<{ committeeTicketScope: string }>;
  ukcpRenewals?: Partial<{ mode: string; testers: string[] }>;
};

/**
 * Take sections offline, or put them back. Replaces the whole list, so the
 * screen sends what it wants to be true rather than a diff.
 *
 * `website:write`, not superadmin: the reason to take the directory down is
 * urgent, and the person who notices is the one editing the site. docs/roles.md
 * scopes `website_editor` narrowly — no member records at any level — and this
 * hands that role the directory those records feed. It is a decision, not an
 * oversight.
 *
 * Audited either way, because "who took the journal down and when" is the first
 * question anybody will ask.
 */
export async function setOfflineSections(actor: Actor, keys: AppSectionKey[]): Promise<AppSectionKey[]> {
  assertSection(actor, "website", "write");
  const value = serialiseOfflineSections(keys);
  const row = await configRow();
  if (row) await db.update(appSettings).set({ sectionsOffline: value }).where(eq(appSettings.id, row.id));
  else await db.insert(appSettings).values({ ...DEFAULT_SETTINGS, sectionsOffline: value });
  invalidateConfigCache();
  const now = parseOfflineSections(value);
  await recordAudit({
    actor,
    action: "website.sections_offline_changed",
    subjectLabel: now.length ? now.join(", ") : "all sections serving",
    detail: { offline: now },
  });
  return now;
}

/** Update the config row. Superadmin only. */
export async function updateSettings(actor: Actor, input: SettingsUpdate): Promise<SettingsView> {
  assertSuperadmin(actor);
  const existing = await configRow();
  const id = existing?.id;

  const patch: Record<string, string | number | boolean | null> = {};
  const s = input.society ?? {};
  if (s.name != null) patch.societyName = s.name.trim();
  if (s.charityNo != null) patch.charityNo = s.charityNo.trim();
  if (s.address != null) patch.address = s.address.trim();
  if (s.email != null) patch.contactEmail = s.email.trim();
  // Blank CLEARS it, back to not-configured, and that has to keep working: it is
  // how the Society turns Gift Aid collection off if it ever needs to.
  const ga = input.giftAid ?? {};
  if (ga.hmrcReference != null) patch.giftAidHmrcReference = ga.hmrcReference.trim() || null;
  const j = input.journal ?? {};
  if (j.defaultAccess != null) patch.journalDefaultAccess = j.defaultAccess === "open" ? "open" : "paywall";
  // Prices: a number sets it; explicit null clears it (→ "not configured", which errors at point of sale).
  if (j.articlePricePennies !== undefined) patch.journalArticlePricePennies = j.articlePricePennies != null && Number.isFinite(j.articlePricePennies) ? Math.max(0, Math.round(j.articlePricePennies)) : null;
  if (j.issuePricePennies !== undefined) patch.journalIssuePricePennies = j.issuePricePennies != null && Number.isFinite(j.issuePricePennies) ? Math.max(0, Math.round(j.issuePricePennies)) : null;
  // The UKCP fee. A setting rather than a hardcoded number, so a fee change is an
  // admin edit; clearing it errors at point of sale rather than falling back to a
  // stale literal.
  const mb = input.membership ?? {};
  if (mb.ukcpRegistrationFeePennies !== undefined)
    patch.ukcpRegistrationFeePennies =
      mb.ukcpRegistrationFeePennies != null && Number.isFinite(mb.ukcpRegistrationFeePennies) ? Math.max(0, Math.round(mb.ukcpRegistrationFeePennies)) : null;
  if (mb.ukcpReaccreditationFeePennies !== undefined)
    patch.ukcpReaccreditationFeePennies =
      mb.ukcpReaccreditationFeePennies != null && Number.isFinite(mb.ukcpReaccreditationFeePennies) ? Math.max(0, Math.round(mb.ukcpReaccreditationFeePennies)) : null;
  // The equality survey's switch. Only a real boolean moves it, and the change
  // is audited below: turning it on starts the collection of special-category
  // data, and when that began is a question the trustees will ask.
  let surveyChange: boolean | null = null;
  if (typeof mb.equalitySurveyEnabled === "boolean" && mb.equalitySurveyEnabled !== (existing?.equalitySurveyEnabled ?? false)) {
    patch.equalitySurveyEnabled = mb.equalitySurveyEnabled;
    surveyChange = mb.equalitySurveyEnabled;
  }

  // Records and retention. Both are NOT NULL with column defaults, so unlike the
  // nullable money fields there is no "clear it" case — a blank or nonsense
  // value keeps what is stored rather than writing null and breaking the erase
  // dialog's copy, which interpolates retentionYears as a statement of fact.
  const rec = input.records ?? {};
  if (rec.autoArchiveAfterMonths !== undefined && Number.isFinite(rec.autoArchiveAfterMonths)) {
    // A floor of 1 month. Zero would make every lapsed member instantly
    // eligible for the auto-archive job, which is the accident §34 spent a
    // whole notice avoiding.
    patch.autoArchiveAfterMonths = Math.max(1, Math.round(rec.autoArchiveAfterMonths));
  }
  if (rec.retentionYears !== undefined && Number.isFinite(rec.retentionYears)) {
    patch.retentionYears = Math.max(1, Math.round(rec.retentionYears));
  }

  const evs = input.events ?? {};
  // Which events the committee's free ticket applies to. An unrecognised value
  // is refused: turning a typo into the default would quietly re-enable the
  // comp, and as an audited change at that. (Reads stay permissive, see
  // `parseCommitteeTicketScope`.)
  //
  // 🛑 THE PREVIOUS VALUE IS CAPTURED HERE, BEFORE THE WRITE. "Changed from what,
  // to what" is the whole content of the audit entry below, and this is a rule
  // about money that the committee is still deciding — the trail is how anybody
  // works out which answer was in force when a booking was taken.
  let scopeChange: { from: CommitteeTicketScope; to: CommitteeTicketScope } | null = null;
  if (evs.committeeTicketScope !== undefined) {
    if (!(COMMITTEE_TICKET_SCOPES as readonly string[]).includes(evs.committeeTicketScope)) {
      throw new ServiceError("invalid", "That is not one of the choices for the committee's free ticket.");
    }
    const to = evs.committeeTicketScope as CommitteeTicketScope;
    const from = parseCommitteeTicketScope(existing?.committeeTicketScope);
    if (to !== from) {
      patch.committeeTicketScope = to;
      scopeChange = { from, to };
    }
  }

  // The UKCP renewals switch. Captured before the write, like the scope above:
  // whether a registrant could renew on a given day is the question its audit
  // entry answers.
  let ukcpChange: { from: UkcpRenewalsSetting; to: UkcpRenewalsSetting } | null = null;
  const ur = input.ukcpRenewals ?? {};
  if (ur.mode !== undefined || ur.testers !== undefined) {
    const from = { mode: parseUkcpRenewalsMode(existing?.ukcpRenewals), testers: cleanUkcpTesters(existing?.ukcpRenewalsTesters ?? "[]") };
    const to = { mode: ur.mode !== undefined ? parseUkcpRenewalsMode(ur.mode) : from.mode, testers: ur.testers !== undefined ? cleanUkcpTesters(ur.testers) : from.testers };
    if (to.mode !== from.mode || to.testers.join() !== from.testers.join()) {
      patch.ukcpRenewals = to.mode;
      patch.ukcpRenewalsTesters = JSON.stringify(to.testers);
      ukcpChange = { from, to };
    }
  }

  const e = input.email ?? {};
  if (e.fromName != null) patch.emailFromName = e.fromName.trim();
  // Only the LOCAL PART is the office's to set; the domain is fixed. Anything
  // pasted with an @ is trimmed back to its local part rather than rejected,
  // so pasting a whole address ("membership@" and the domain) does the obvious thing.
  if (e.fromLocal != null) patch.emailFromEmail = mailbox(senderLocalPart(e.fromLocal));
  // 🛑 THE UNDO WINDOW ON A LIVE SEND. One of the four in lib/send-countdown.ts
  // or nothing at all — anything else is DROPPED, leaving the stored value
  // alone: dropped rather than thrown because this screen has no per-field
  // error and a throw would lose the From name typed beside it, and refused
  // rather than rounded because 45 did not come from the radio group. The
  // response repaints the field with what is actually stored.
  //
  // 🛑 AND THE PREVIOUS VALUE IS CAPTURED BEFORE THE WRITE, because this one is
  // audited. Setting it to 0 removes the only window in which a wrong send can
  // be stopped — the single most consequential thing this screen can do — and
  // "who turned the undo off, and when" is the first question anybody will ask
  // about a send that went out with the wrong audience and could not be caught.
  let countdownChange: { from: SendCountdownSeconds; to: SendCountdownSeconds } | null = null;
  const wait = asSendCountdownSeconds(e.bulkSendCountdownSeconds);
  if (wait !== null) {
    const from = asSendCountdownSeconds(existing?.bulkSendCountdownSeconds) ?? DEFAULT_SEND_COUNTDOWN_SECONDS;
    if (wait !== from) {
      patch.bulkSendCountdownSeconds = wait;
      countdownChange = { from, to: wait };
    }
  }

  if (id && Object.keys(patch).length > 0) {
    await db.update(appSettings).set({ ...patch, updatedAt: new Date() }).where(eq(appSettings.id, id));
    invalidateConfigCache();
  }

  // 🛑 FOUR AUDITED FIELDS ON THIS SCREEN, AND ONLY FOUR — the asymmetry is
  // the point rather than an oversight. Nothing else `updateSettings` writes
  // changes what anybody is charged, what can be taken back, what personal
  // data is collected, or whether a registrant can renew (the UKCP renewals
  // switch, filed under `member_records`). The ticket scope decides whether committee members pay
  // for a conference ticket, on a question the committee has not
  // finished answering; the send countdown decides whether a wrong send can be
  // stopped at all; the survey switch starts or stops the collection of
  // special-category data. For each, "who changed it, when, and which way" is
  // the first question anybody will ask about something that happened either
  // side of the change. The scope is filed under the `events` kind; the
  // countdown under `emails`, with
  // the send controls it governs; the survey under `member_records`.
  //
  // No `subjectId` on any: `audit_log.subject_id` is a foreign key to
  // MEMBERS and a site-wide rule has no member subject.
  if (scopeChange) {
    await recordAudit({
      actor,
      action: "event.committee_ticket_scope_changed",
      subjectLabel: COMMITTEE_TICKET_SCOPE_LABEL[scopeChange.to],
      detail: { from: COMMITTEE_TICKET_SCOPE_LABEL[scopeChange.from], to: COMMITTEE_TICKET_SCOPE_LABEL[scopeChange.to] },
    });
  }

  if (ukcpChange) {
    await recordAudit({
      actor,
      action: "accreditation.renewals_switch_changed",
      subjectLabel: UKCP_RENEWALS_MODE_LABEL[ukcpChange.to.mode],
      detail: {
        from: UKCP_RENEWALS_MODE_LABEL[ukcpChange.from.mode],
        to: UKCP_RENEWALS_MODE_LABEL[ukcpChange.to.mode],
        testers: ukcpChange.to.testers.length,
      },
    });
  }

  if (surveyChange !== null) {
    await recordAudit({ actor, action: surveyChange ? "equality.survey_turned_on" : "equality.survey_turned_off" });
  }

  if (countdownChange) {
    await recordAudit({
      actor,
      action: "email.send_countdown_changed",
      // The LABEL, not the number: "Off" is the entry that matters and "0" is
      // the one reading of it that could be mistaken for an empty field.
      subjectLabel: SEND_COUNTDOWN_LABEL[countdownChange.to],
      detail: {
        from: SEND_COUNTDOWN_LABEL[countdownChange.from],
        to: SEND_COUNTDOWN_LABEL[countdownChange.to],
        seconds: countdownChange.to,
      },
    });
  }

  return readSettings();
}
