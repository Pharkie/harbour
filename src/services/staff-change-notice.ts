import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, memberRoles, members } from "../db/schema/index.js";
import type { AuditAction } from "../lib/audit-actions.js";
import { ROLE_LABELS, type StaffRole } from "../lib/capabilities.js";
import { baseUrl } from "../lib/env.js";
import { fullDateTime } from "../lib/format.js";
import { MONITOR_LOGIN_EMAIL } from "../lib/monitor-login.js";
import { nameOf } from "../lib/member-name.js";
import { resolveActor } from "./audit.js";
import { roleHolderRecipients } from "./staff-roles.js";

// Every superadmin is emailed when staff access changes or a full copy of the
// data is downloaded: the "did somebody just do that?" question answered
// without anyone asking (an intruder, or a rogue account, acting quietly).
//
// 🛑 HOOKED INTO THE AUDIT WRITE (services/audit.ts), not into each caller:
// `recordAudit` calls `noticeAuditEntry` once the row is written. A row written
// inside a caller's transaction (`recordAuditIn`) is announced by that caller
// AFTER the transaction resolves, with `announceAudit`; the watched verbs'
// call sites do (tests/unit/staff-change-notice-sites.test.ts holds them to
// it). A staff record erased or merged away has no audit verb of its own for
// its roles, so those callers use `noticeStaffRecordEnded`.
//
// 🛑 NEVER BLOCKS OR FAILS what it reports. It runs after the audit row is
// written, is never awaited by the action, and swallows its own errors.
//
// 🛑 NO SECRETS, NO EXPORTED DATA. The sentence names the actor, the action and
// the person it was done to, from the audit row's labels and role lists only.
// An export's notice carries a count at most, never anything from the export.
//
// The actor is emailed too, when they are a superadmin. A session somebody else
// is using looks like the actor, and with one superadmin the copy is the only
// alarm there is; the cost is one extra line in an inbox.
//
// The monitor account's password is news however it is set: nothing sets it
// routinely (services/monitor-login.ts, run by hand, awaits the notice itself).

/** The audit verbs that email the superadmins.
 *  Each is staff access changing or member data leaving: tests/unit/
 *  staff-change-notice-sites.test.ts holds every `export.*` and `api_key.*`
 *  verb to being listed here or named, with a reason, as left out. */
export const STAFF_CHANGE_ACTIONS: readonly AuditAction[] = [
  "member.role_changed",
  "member.2fa_reset",
  "member.password_reset_link",
  "member.email_changed",
  "auth.password_set",
  "export.database",
  "export.people",
  "export.postal_list",
  "export.report",
  "export.gift_aid_schedule",
  "export.campaign_recipients",
  "export.payments",
  "export.event_attendees",
  "export.event_catering",
  "export.event_feedback",
  "export.event_proposals",
  "api_key.created",
  "api_key.rolled",
  "api_key.permissions_changed",
  "api_key.resumed",
  "member.ai_access_changed",
];

/** What an export of member data is called in the notice. */
const EXPORT_THING: Record<string, string> = {
  "export.gift_aid_schedule": "the Gift Aid schedule",
  "export.campaign_recipients": "the recipients of a campaign",
  "export.payments": "payments",
  "export.event_attendees": "the attendee list of an event",
  "export.event_catering": "the catering list of an event",
  "export.event_feedback": "the feedback of an event",
  "export.event_proposals": "the proposals for an event",
};

const keyName = (detail: Record<string, unknown>): string => (typeof detail.key === "string" ? noticeText(detail.key) : "a key");

export const isStaffChangeAction = (action: string): boolean => (STAFF_CHANGE_ACTIONS as readonly string[]).includes(action);

type Row = Pick<typeof auditLog.$inferSelect, "action" | "actorLabel" | "subjectId" | "subjectLabel" | "detail">;

/** What the notice calls a person whose record has no name. The activity-log
 *  link identifies it; an address is never put in the notice. */
export const NO_NAME = "a record with no name";

/**
 * A member-supplied value, made safe to put in the notice: the body turns
 * `[text](url)` into a link, so brackets and every other markup character go,
 * an address becomes NO_NAME (never in the notice), and line breaks and runs of
 * space collapse. A name that is nothing but markup is NO_NAME too.
 */
export function noticeText(raw: string): string {
  const t = raw
    .replace(/[^\s@]+@[^\s@]+/g, " ")
    .replace(/[[\]()<>*_`\\|~#]/g, "")
    // No address survives for a mail app to turn into a link: no scheme, no
    // "www.", and no dot between two word characters (so no domain either).
    .replace(/:\/\//g, " ")
    .replace(/\bwww\./gi, "")
    .replace(/([\p{L}\p{N}])[.\u3002\uFF0E\u2024\uFE52](?=[\p{L}\p{N}])/gu, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
  return t ? (t.length > MAX_NAME ? `${t.slice(0, MAX_NAME).trimEnd()}…` : t) : NO_NAME;
}

const MAX_NAME = 80;

const rolesText = (v: unknown): string => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const names = list.map((r) => ROLE_LABELS[r as StaffRole | "member"] ?? String(r));
  return names.length ? names.join(", ") : ROLE_LABELS.member;
};

const heldSuperadmin = (v: unknown): boolean => Array.isArray(v) && v.includes("superadmin");

const whenText = fullDateTime;

/** Does the person the change was done to hold a staff role now? */
async function subjectIsStaff(subjectId: string | null): Promise<boolean> {
  if (!subjectId) return false;
  const [r] = await db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.memberId, subjectId)).limit(1);
  return Boolean(r);
}

async function subjectOf(subjectId: string | null): Promise<{ name: string; email: string | null }> {
  if (!subjectId) return { name: "a person", email: null };
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, subjectId)).limit(1);
  return m ? { name: noticeText(nameOf(m)), email: m.email } : { name: NO_NAME, email: null };
}

export type Wording = { headline: string; what: string; /** Also told: a person who lost a superadmin role, whose address is not a superadmin's any more. */ alsoTo?: string[] };

/** What the email says for one audit row, or null when it is not one to send. */
export async function staffChangeWording(row: Row): Promise<Wording | null> {
  const who = noticeText(row.actorLabel);
  const detail = (row.detail ?? {}) as Record<string, unknown>;
  switch (row.action) {
    case "member.role_changed": {
      const s = await subjectOf(row.subjectId);
      // The person who loses superadmin is no longer among the superadmins the
      // notice reaches, so they are told as well.
      const lostSuperadmin = heldSuperadmin(detail.from) && !heldSuperadmin(detail.to);
      return {
        headline: "Staff role changed",
        what: `${who} changed the roles of ${s.name}: from ${rolesText(detail.from)} to ${rolesText(detail.to)}.`,
        ...(lostSuperadmin && s.email ? { alsoTo: [s.email] } : {}),
      };
    }
    case "member.2fa_reset":
      // Two-factor is a staff control: a person with no staff role has none to reset.
      if (!(await subjectIsStaff(row.subjectId))) return null;
      return { headline: "Two-factor sign-in reset", what: `${who} reset two-factor sign-in for ${(await subjectOf(row.subjectId)).name}.` };
    case "member.password_reset_link": {
      if (!(await subjectIsStaff(row.subjectId))) return null;
      const name = (await subjectOf(row.subjectId)).name;
      // A link that was never sent is not "a link issued": say what happened.
      if (detail.route === "send" && detail.emailed !== true) return { headline: "Staff password link not sent", what: `${who} tried to email a password link to ${name}, and it was not sent.` };
      return {
        headline: "Staff password link issued",
        what: detail.emailed === true ? `${who} emailed a password link to ${name}.` : `${who} made a password link for ${name}.`,
      };
    }
    case "auth.password_set": {
      const s = await subjectOf(row.subjectId);
      // The monitor's sign-in holds no staff role, and is told all the same.
      if (detail.via === "monitor-login" || s.email === MONITOR_LOGIN_EMAIL) {
        const how = detail.via === "monitor-login" ? "by the command-line script" : detail.via === "reset-link" ? "through a password link" : "from its own account";
        return { headline: "Monitor password set", what: `The password of the monitor’s sign-in was set ${how}.` };
      }
      // A person changing their own password from their account is not news.
      if (detail.via === "account") return null;
      if (!(await subjectIsStaff(row.subjectId))) return null;
      return { headline: "Staff password set", what: `The password of ${s.name} was set${detail.via === "reset-link" ? " through a password link" : ` by ${who}`}.` };
    }
    case "member.email_changed":
      // The old address is told too: the caller passes it as `alsoTo` (it is
      // never stored in the audit row).
      if (!(await subjectIsStaff(row.subjectId))) return null;
      return { headline: "Staff sign-in email changed", what: `${who} changed the sign-in email of ${(await subjectOf(row.subjectId)).name}.` };
    case "export.database":
      return { headline: "Full data export downloaded", what: `${who} downloaded the full export of people and records.` };
    case "export.people":
      return row.subjectId
        ? { headline: "A person’s record exported", what: `${who} exported the whole record of ${(await subjectOf(row.subjectId)).name}.` }
        : { headline: "People list exported", what: `${who} exported the people list${typeof detail.count === "number" ? ` (${detail.count} people)` : ""}.` };
    case "export.postal_list":
      return { headline: "Postal list exported", what: `${who} exported the postal list${typeof detail.rows === "number" ? ` (${detail.rows} people)` : ""}.` };
    case "export.gift_aid_schedule":
    case "export.campaign_recipients":
    case "export.payments":
    case "export.event_attendees":
    case "export.event_catering":
    case "export.event_feedback":
    case "export.event_proposals": {
      const of = row.subjectLabel ? ` (${noticeText(row.subjectLabel)})` : "";
      const count = typeof detail.rows === "number" ? `, ${detail.rows} rows` : "";
      return { headline: "Member data exported", what: `${who} exported ${EXPORT_THING[row.action]}${of}${count}.` };
    }
    case "api_key.created":
      return { headline: "API key created", what: `${who} created the API key ${keyName(detail)}.` };
    case "api_key.rolled":
      return { headline: "API key rolled", what: `${who} rolled the API key ${keyName(detail)}, which gives it a new secret.` };
    case "api_key.permissions_changed":
      return { headline: "API key permissions changed", what: `${who} changed what the API key ${keyName(detail)} may do.` };
    case "api_key.resumed":
      return { headline: "API key resumed", what: `${who} resumed the API key ${keyName(detail)}.` };
    case "member.ai_access_changed":
      return {
        headline: "AI agent access changed",
        what: `${who} turned AI agent access ${detail.on === true ? "on" : "off"} for ${(await subjectOf(row.subjectId)).name}.`,
      };
    case "export.report": {
      // Only a report whose rows name people: an aggregate report is no disclosure.
      const people = typeof detail.people === "number" ? detail.people : 0;
      if (people <= 0) return null;
      return { headline: "Report naming people run", what: `${who} ran the ${noticeText(String(detail.report ?? ""))} report, which names ${people} ${people === 1 ? "person" : "people"}.` };
    }
    default:
      return null;
  }
}

/**
 * Email each superadmin, and anyone in `alsoTo`, one message of their own. Never
 * throws; every miss, including an email setup that is off, is one line in the log.
 * True when at least one of them was sent it for certain: one SES did not
 * answer does not count, as a second copy does no harm.
 */
export async function sendStaffNotice(notice: { headline: string; what: string; at: Date; alsoTo?: string[] }): Promise<boolean> {
  try {
    const supers = (await roleHolderRecipients("superadmin")).map((r) => r.email);
    const seen = new Set<string>();
    const to = [...supers, ...(notice.alsoTo ?? [])].filter((e) => {
      const k = e.trim().toLowerCase();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (to.length === 0) {
      console.error(`[staff-change-notice] not sent: "${notice.headline}", nobody to send it to`);
      return false;
    }
    const { sendSystemEmail } = await import("./system-emails.js");
    const vars = { headline: notice.headline, what: notice.what, when: whenText(notice.at) };
    const ctaUrl = `${baseUrl()}/admin/reports/activity`;
    const went = await Promise.all(
      to.map(async (address) => {
        try {
          const { result } = await sendSystemEmail("staff-change-notice", address, { vars, ctaUrl });
          if (!result.ok) {
            console.error(`[staff-change-notice] not sent: "${notice.headline}" (${result.reason})`);
            return false;
          }
          if (result.withheld) console.error(`[staff-change-notice] held by EMAIL_ONLY_TO: "${notice.headline}" went to nobody`);
          return !result.withheld;
        } catch (e) {
          console.error(`[staff-change-notice] not sent: "${notice.headline}" (${e instanceof Error ? e.message : String(e)})`);
          return false;
        }
      }),
    );
    return went.some(Boolean);
  } catch (e) {
    console.error(`[staff-change-notice] not sent: "${notice.headline}" (${e instanceof Error ? e.message : String(e)})`);
    return false;
  }
}

/** Email about one audit row. Never throws. */
export async function notifyStaffChange(auditId: string, extra?: { alsoTo?: string[] }): Promise<void> {
  try {
    const [row] = await db.select().from(auditLog).where(eq(auditLog.id, auditId)).limit(1);
    if (!row || !isStaffChangeAction(row.action)) return;
    const wording = await staffChangeWording(row);
    if (!wording) return;
    await sendStaffNotice({ ...wording, alsoTo: [...(wording.alsoTo ?? []), ...(extra?.alsoTo ?? [])], at: row.createdAt });
  } catch (e) {
    console.error(`[staff-change-notice] not sent (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * Called by the audit write with the new row's id, once the row is committed.
 * Not awaited by the action it reports on.
 */
export function noticeAuditEntry(auditId: string | undefined, action: string, extra?: { alsoTo?: string[] }): void {
  if (!auditId || !isStaffChangeAction(action)) return;
  void notifyStaffChange(auditId, extra);
}

/**
 * A staff record erased or merged away drops its roles by cascade and writes no
 * role change, so the caller says so here, with what it read BEFORE the record
 * went. A superadmin who is removed is told as well, at the address the record
 * had.
 */
export async function noticeStaffRecordEnded(input: { actor: Parameters<typeof resolveActor>[0]; kind: "erased" | "merged"; name: string; roles: readonly string[]; email: string | null }): Promise<void> {
  try {
    if (input.roles.length === 0) return;
    const { actorLabel } = await resolveActor(input.actor);
    const name = noticeText(input.name);
    const held = rolesText(input.roles);
    const actorName = noticeText(actorLabel);
    const what = input.kind === "erased" ? `${actorName} erased the record of ${name}, who held the roles: ${held}.` : `${actorName} merged the record of ${name}, who held the roles: ${held}, into another record.`;
    await sendStaffNotice({
      headline: input.kind === "erased" ? "Staff record erased" : "Staff record merged away",
      what,
      at: new Date(),
      ...(input.roles.includes("superadmin") && input.email ? { alsoTo: [input.email] } : {}),
    });
  } catch (e) {
    console.error(`[staff-change-notice] not sent (${e instanceof Error ? e.message : String(e)})`);
  }
}
