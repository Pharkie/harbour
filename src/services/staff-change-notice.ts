import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, memberRoles, members } from "../db/schema/index.js";
import type { AuditAction } from "../lib/audit-actions.js";
import { ROLE_LABELS, type StaffRole } from "../lib/capabilities.js";
import { baseUrl } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { roleHolderRecipients } from "./staff-roles.js";

// Every superadmin is emailed when staff access changes or a full copy of the
// data is downloaded: the "did somebody just do that?" question answered
// without anyone asking (an intruder, or a rogue account, acting quietly).
//
// 🛑 HOOKED INTO THE AUDIT WRITE (services/audit.ts), not into each caller, so
// no path skips it: `recordAudit` and `recordAuditIn` both call
// `noticeAuditEntry`. The audit row stays the source of truth; this reads it.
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
// Not covered: the monitor account's password, which a deploy script writes
// straight into the audit table (services/monitor-login.ts) and would email on
// every release.

/** The audit verbs that email the superadmins. */
export const STAFF_CHANGE_ACTIONS: readonly AuditAction[] = [
  "member.role_changed",
  "member.2fa_reset",
  "member.password_reset_link",
  "auth.password_set",
  "export.database",
  "export.people",
];

export const isStaffChangeAction = (action: string): boolean => (STAFF_CHANGE_ACTIONS as readonly string[]).includes(action);

type Row = Pick<typeof auditLog.$inferSelect, "action" | "actorLabel" | "subjectId" | "subjectLabel" | "detail">;

const rolesText = (v: unknown): string => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const names = list.map((r) => ROLE_LABELS[r as StaffRole | "member"] ?? String(r));
  return names.length ? names.join(", ") : ROLE_LABELS.member;
};

const whenText = (at: Date): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })
    .format(at)
    .replace(",", "");

/** Does the person the change was done to hold a staff role now? */
async function subjectIsStaff(subjectId: string | null): Promise<boolean> {
  if (!subjectId) return false;
  const [r] = await db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.memberId, subjectId)).limit(1);
  return Boolean(r);
}

async function subjectName(subjectId: string | null): Promise<string> {
  if (!subjectId) return "a person";
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, subjectId)).limit(1);
  return m ? nameOf(m) || m.email : "a person";
}

/** What the email says for one audit row, or null when it is not one to send. */
export async function staffChangeWording(row: Row): Promise<{ headline: string; what: string } | null> {
  const who = row.actorLabel;
  const detail = (row.detail ?? {}) as Record<string, unknown>;
  switch (row.action) {
    case "member.role_changed":
      return { headline: "Staff role changed", what: `${who} changed the roles of ${await subjectName(row.subjectId)}: from ${rolesText(detail.from)} to ${rolesText(detail.to)}.` };
    case "member.2fa_reset":
      // Two-factor is a staff control: a person with no staff role has none to reset.
      if (!(await subjectIsStaff(row.subjectId))) return null;
      return { headline: "Two-factor sign-in reset", what: `${who} reset two-factor sign-in for ${await subjectName(row.subjectId)}.` };
    case "member.password_reset_link": {
      if (!(await subjectIsStaff(row.subjectId))) return null;
      const verb = detail.emailed === true ? "emailed a password link to" : "made a password link for";
      return { headline: "Staff password link issued", what: `${who} ${verb} ${await subjectName(row.subjectId)}.` };
    }
    case "auth.password_set":
      // A person changing their own password from their account is not news.
      if (detail.via === "account" || detail.via === "monitor-login") return null;
      if (!(await subjectIsStaff(row.subjectId))) return null;
      return { headline: "Staff password set", what: `The password of ${await subjectName(row.subjectId)} was set${detail.via === "reset-link" ? " through a password link" : ` by ${who}`}.` };
    case "export.database":
      return { headline: "Full data export downloaded", what: `${who} downloaded the full export of people and records.` };
    case "export.people":
      return row.subjectId
        ? { headline: "A person’s record exported", what: `${who} exported the whole record of ${await subjectName(row.subjectId)}.` }
        : { headline: "People list exported", what: `${who} exported the people list${typeof detail.count === "number" ? ` (${detail.count} people)` : ""}.` };
    default:
      return null;
  }
}

/**
 * Email every superadmin about one audit row. A row that is not one to send, no
 * superadmin with an address, or any failure ends in a console line, never a
 * throw.
 */
export async function notifyStaffChange(auditId: string): Promise<void> {
  try {
    const [row] = await db.select().from(auditLog).where(eq(auditLog.id, auditId)).limit(1);
    if (!row || !isStaffChangeAction(row.action)) return;
    const wording = await staffChangeWording(row);
    if (!wording) return;
    const recipients = await roleHolderRecipients("superadmin");
    if (recipients.length === 0) return;
    const { sendSystemEmail } = await import("./system-emails.js");
    const { result } = await sendSystemEmail("staff-change-notice", recipients.map((r) => r.email), {
      vars: { headline: wording.headline, what: wording.what, when: whenText(row.createdAt) },
      ctaUrl: `${baseUrl()}/admin/reports/activity`,
    });
    if (!result.ok && result.reason !== "not_configured") console.error("[staff-change-notice] not sent", row.action, result.reason);
  } catch (e) {
    console.error("[staff-change-notice] failed", e);
  }
}

/**
 * Called by the audit write with the new row's id. `afterCommit` is for a row
 * written inside the caller's transaction (`recordAuditIn`): the row is read
 * back after a pause, so a change that rolled back is never announced.
 */
export function noticeAuditEntry(auditId: string | undefined, action: string, opts: { afterCommit?: boolean } = {}): void {
  if (!auditId || !isStaffChangeAction(action)) return;
  const run = () => void notifyStaffChange(auditId);
  if (opts.afterCommit) setTimeout(run, 3000).unref?.();
  else run();
}
