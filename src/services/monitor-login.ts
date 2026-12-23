import { and, count, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, authCredentials, members, memberships, passwordResetTokens, sessions } from "../db/schema/index.js";
import { MONITOR_LOGIN_EMAIL, MONITOR_LOGIN_NAME } from "../lib/monitor-login.js";
import { passwordProblem } from "../lib/password-rules.js";
import { hashPassword, staffAccountFor } from "./auth.js";
import { archiveMemberSystem } from "./member-archive.js";
import { findOrCreateMemberByEmail } from "./members-create.js";
import { clearAccountLimits } from "./rate-limit.js";

// THE MONITOR'S OWN SIGN-IN (docs/monitoring.md, "The monitor's sign-in").
//
// While the site is Signed-in only (lib/site-offline.ts), every page a signed-
// out browser asks for is sent to /sign-in, so the daily browser checks and the
// release smoke (tests/monitor/live-readonly.spec.ts) sign in with this account.
//
// 🛑 A CONTACT WITH A PASSWORD AND NOTHING ELSE. Signed-in only lets ANY session
// through, a person with no membership and no role included, so the account
// needs no more. `findOrCreateMemberByEmail` makes exactly that: filed as a
// contact, marketing consent off, not listed in Find a Therapist. No
// membership, so no member count, report, fee or reminder sees it; no consent,
// so no campaign audience and no Mailchimp sync. Never a staff role: staff
// must use two-factor, which a scheduled job cannot.
//
// Run from the box by scripts/ops/monitor-login.ts.

export { MONITOR_LOGIN_EMAIL, MONITOR_LOGIN_NAME };

/** Who the audit trail says set the password: the box one-off, not the
 *  account itself and not a reset link. */
const MONITOR_LOGIN_ACTOR = "The monitor's one-off (scripts/ops/monitor-login.ts)";

export type MonitorLoginState =
  | { kind: "absent" }
  | { kind: "monitor"; memberId: string; archived: boolean }
  /** The address belongs to somebody real: never touched. */
  | { kind: "refused"; memberId: string; reason: string };

/** What is at this address now, and whether the one-off may write to it. */
export async function monitorLoginState(email: string): Promise<MonitorLoginState> {
  const address = email.trim().toLowerCase();
  const [m] = await db
    .select({ id: members.id, fullName: members.fullName, filingState: members.filingState, deletedAt: members.deletedAt })
    .from(members)
    .where(eq(members.email, address))
    .limit(1);
  if (!m) return { kind: "absent" };
  // A password set here signs in as whoever holds the address, so a record
  // that is anything but the monitor's own is refused, by what it holds.
  if (m.deletedAt) return { kind: "refused", memberId: m.id, reason: "the record at that address is deleted" };
  if (await staffAccountFor(address)) return { kind: "refused", memberId: m.id, reason: "the person at that address holds a staff role" };
  const [held] = await db.select({ n: count() }).from(memberships).where(eq(memberships.memberId, m.id));
  if ((held?.n ?? 0) > 0) return { kind: "refused", memberId: m.id, reason: "the person at that address has a membership" };
  if (m.fullName !== MONITOR_LOGIN_NAME) return { kind: "refused", memberId: m.id, reason: `the person at that address is not named "${MONITOR_LOGIN_NAME}"` };
  return { kind: "monitor", memberId: m.id, archived: m.filingState === "archived" };
}

export type MonitorLoginOutcome = { ok: true; memberId: string; created: boolean } | { ok: false; reason: string };

/**
 * Create the monitor's account, or give it a new password. Refuses an address
 * that belongs to anyone else, and a password the app would refuse a member.
 * Setting a password signs out every earlier session of the account.
 */
export async function setMonitorLogin(email: string, password: string): Promise<MonitorLoginOutcome> {
  const problem = passwordProblem(password);
  if (problem) return { ok: false, reason: `the password is refused (${problem})` };
  const state = await monitorLoginState(email);
  if (state.kind === "refused") return { ok: false, reason: state.reason };
  if (state.kind === "monitor" && state.archived) return { ok: false, reason: "the monitor's account is archived (removed at cut-over); reinstate it in People first" };
  const { id, created } = await findOrCreateMemberByEmail(email, MONITOR_LOGIN_NAME);
  // The credential written as the reset flow writes it (services/password-
  // reset.ts `resetPassword`), but recorded as what it is: the box one-off
  // setting the monitor's password, never "set by email link" by the account.
  let replaced = false;
  let auditId: string | undefined;
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: authCredentials.id })
      .from(authCredentials)
      .where(and(eq(authCredentials.memberId, id), eq(authCredentials.type, "password")))
      .limit(1);
    replaced = Boolean(existing);
    if (existing) await tx.update(authCredentials).set({ hashedPassword: hashPassword(password) }).where(eq(authCredentials.id, existing.id));
    else await tx.insert(authCredentials).values({ memberId: id, type: "password", hashedPassword: hashPassword(password) });
    // A new password ends every earlier session and any live link.
    await tx.delete(sessions).where(eq(sessions.memberId, id));
    await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.memberId, id));
    const [entry] = await tx.insert(auditLog).values({
      actorId: null,
      actorLabel: MONITOR_LOGIN_ACTOR,
      action: "auth.password_set",
      subjectId: id,
      subjectLabel: replaced ? "the monitor's password, replaced" : "the monitor's first password",
      detail: { via: "monitor-login", firstPassword: !replaced },
    }).returning({ id: auditLog.id });
    auditId = entry?.id;
  });
  // Every superadmin is told. Awaited: the script exits as soon as this returns.
  const { notifyStaffChange } = await import("./staff-change-notice.js");
  if (auditId) await notifyStaffChange(auditId);
  await clearAccountLimits(email);
  return { ok: true, memberId: id, created };
}

/** Cut-over: archive the account, which ends its sign-in and every session. */
export async function removeMonitorLogin(email: string): Promise<MonitorLoginOutcome> {
  const state = await monitorLoginState(email);
  if (state.kind === "absent") return { ok: false, reason: "there is no account at that address" };
  if (state.kind === "refused") return { ok: false, reason: state.reason };
  if (state.archived) return { ok: true, memberId: state.memberId, created: false };
  const r = await archiveMemberSystem(state.memberId, { reason: "The monitor's sign-in, removed at cut-over" });
  if (!r.ok) return { ok: false, reason: `not archived (${r.reason})` };
  return { ok: true, memberId: state.memberId, created: false };
}
