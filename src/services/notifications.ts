import { asc, eq, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog, members, staffNotifications } from "../db/schema/index.js";
import { can, holdsRole } from "../lib/capabilities.js";
import { env } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import type { NotificationItem, NotificationRole, NotificationsResponse, NotificationState, NotificationUpdate } from "../lib/notifications.js";
import { classifyKeyMode } from "../lib/stripe-keys.js";
import { ServiceError, type Actor } from "./authz.js";
import { countDuplicateGroups } from "./member-merge.js";
import { notificationAccess } from "./notification-roles.js";
import { recordAuditIn } from "./audit.js";
import { notificationRefund, type NotificationRefundOutcome } from "./notification-refunds.js";
import { sendMandateRoleAlert, sendRoleAlert } from "./stripe-held-payment-notice.js";

type Access = Awaited<ReturnType<typeof notificationAccess>>;
type Workflow = typeof staffNotifications.$inferSelect;
type Notice = Pick<typeof auditLog.$inferSelect, "id" | "action" | "detail" | "createdAt">;

const DUPLICATES = "duplicates";
const paymentId = (notice: Notice) => `payment:${notice.id}`;

async function heldNotices(tx: DbOrTx, id?: string): Promise<Notice[]> {
  const key = sql<string>`${auditLog.detail}->>'heldPaymentNoticeKey'`;
  // Restrict a write to its payment, retaining the same canonical winner
  // even if the audit trail contains historical duplicate deliveries.
  const payment = id ? sql`AND ${key} = (SELECT detail->>'heldPaymentNoticeKey' FROM audit_log WHERE id = ${id})` : sql``;
  // The committed notice claim, not email delivery, is the source of truth.
  return tx.selectDistinctOn([key], {
    id: auditLog.id, action: auditLog.action, detail: auditLog.detail, createdAt: auditLog.createdAt,
  }).from(auditLog)
    .where(sql`jsonb_typeof(${auditLog.detail}->'heldPaymentNoticeKey') = 'string' AND ${key} IS NOT NULL AND ${key} <> '' ${payment}`)
    .orderBy(key, asc(auditLog.createdAt), asc(auditLog.id));
}

async function locked(tx: DbOrTx, id: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`staff-notification:${id}`}))`);
}

async function workflow(tx: DbOrTx, id: string): Promise<Workflow | undefined> {
  const [row] = await tx.select().from(staffNotifications).where(eq(staffNotifications.id, id));
  return row;
}

function historyOf(row: Workflow): NotificationItem["history"] {
  return row.history.map(({ at, note, role, actorName }) => ({ at, note, role, actorName }));
}

async function syncDuplicates(tx: DbOrTx, actor: Actor): Promise<Workflow | undefined> {
  const old = await workflow(tx, DUPLICATES);
  const count = await countDuplicateGroups(actor, tx);
  if (!old && !count) return undefined;
  if (old?.count === count) return old;

  const updatedAt = new Date();
  const state: NotificationState = !count ? "resolved" : (old?.count ?? 0) > count ? "underway" : "attention";
  const note = !count ? "All possible duplicate groups cleared." : `${count} possible duplicate group${count === 1 ? "" : "s"} remaining.`;
  const history: Workflow["history"] = [...(old?.history ?? []), { at: updatedAt.toISOString(), note, role: "membership" }];
  const row: Workflow = { id: DUPLICATES, role: "membership", state, count, version: (old?.version ?? -1) + 1, refundState: null, history, updatedAt };
  await tx.insert(staffNotifications).values(row).onConflictDoUpdate({ target: staffNotifications.id, set: row });
  return row;
}

function duplicateItem(row: Workflow, actor: Actor): NotificationItem {
  return {
    id: row.id, kind: "duplicates", role: row.role, title: "Possible duplicates",
    description: row.count ? "Review the duplicate groups in People." : "All possible duplicate groups cleared.",
    state: row.state, count: row.count ?? 0, version: row.version, updatedAt: row.updatedAt.toISOString(),
    history: historyOf(row), canUpdate: row.state !== "resolved" && can(actor, "person.records", "edit"),
  };
}

function isMandateNotice(notice: Notice): boolean {
  return notice.action === "membership.old_mandate_not_cancelled" && notice.detail?.context === "merge";
}

function isMembershipNotice(notice: Notice): boolean {
  return notice.action.startsWith("membership.")
    || ["activate_membership", "renew_membership"].includes(String(notice.detail?.effect));
}

// The workflow role records a referral, never an exclusive right to act.
// Refund checks must use the role actually held by the person acting.
function actingRole(access: Access): NotificationRole {
  return access.roles.includes("membership") ? "membership" : "treasurer";
}

function paymentItem(notice: Notice, row: Workflow | undefined, actor: Actor, access: Access): NotificationItem | undefined {
  const role = row?.role ?? "membership";
  if (!access.roles.length) return undefined;
  const referredTo = role === "treasurer" || row?.history.some((entry) => entry.referredTo) ? role : undefined;
  const membership = isMembershipNotice(notice);
  const referTo = access.roles.includes("membership") && referredTo !== "treasurer" ? "treasurer"
    : membership && access.roles.includes("treasurer") && referredTo !== "membership" ? "membership" : undefined;
  const canReview = access.money || (membership && can(actor, "person.payments", "read"));
  const state = row?.state ?? "attention";
  const detail = notice.detail ?? {};
  // Recovery only permits reporting what happened. A durable claim always
  // disables the refund button, even after an interrupted request.
  const executing = row?.refundState === "executing";
  const interrupted = executing && Date.now() - row.updatedAt.getTime() >= 15 * 60_000;
  const recovery = interrupted && holdsRole(actor, "superadmin");
  const reason = interrupted ? "Refund confirmation was interrupted. Ask a superadmin to check Stripe and report the outcome."
    : isMandateNotice(notice) ? "An old subscription could not be cancelled automatically after a merge. Check the subscription in Stripe and cancel it if it is still live and no longer belongs to a current membership. Report the outcome here."
    : notice.action === "payment.amount_mismatch" ? "The payment amount or currency did not match what was owed."
    : notice.action === "membership.superseded_mandate_payment" ? "A payment was received on a superseded membership mandate."
    : notice.action === "membership.archived_payment" ? "A payment was received for an archived or merged member record."
    : notice.action === "membership.missing_member_payment" ? "A membership payment could not be matched to a member record."
    : "A payment needs review before settlement.";
  const ref = [detail.stripePaymentRef, detail.paymentIntentId, detail.invoiceId, detail.subscriptionId].find(
    (value): value is string => typeof value === "string" && /^(pi|in|sub)_[A-Za-z0-9_]+$/.test(value),
  );
  const mode = classifyKeyMode(env("STRIPE_SECRET_KEY"));
  const area = ref?.startsWith("pi_") ? "payments" : ref?.startsWith("in_") ? "invoices" : "subscriptions";
  const amount = typeof detail.paidPennies === "number" && Number.isSafeInteger(detail.paidPennies)
    && typeof detail.paidCurrency === "string" && /^[a-z]{3}$/i.test(detail.paidCurrency)
    ? `${(detail.paidPennies / 100).toFixed(2)} ${detail.paidCurrency.toUpperCase()}` : undefined;
  return {
    id: paymentId(notice), kind: "payment", role, title: isMandateNotice(notice) ? "Old subscription needs review" : membership ? "Membership payment held" : "Payment held",
    description: canReview ? reason : "A payment needs review by the Treasurer.",
    state, updatedAt: (row?.updatedAt ?? notice.createdAt).toISOString(), version: row?.version ?? 0,
    history: row && canReview ? historyOf(row) : [],
    ...(canReview && amount ? { amount } : {}),
    ...(access.money && ref ? { stripeRef: ref, ...(mode !== "unknown" ? { stripeUrl: `https://dashboard.stripe.com${mode === "test" ? "/test" : ""}/${area}/${encodeURIComponent(ref)}` } : {}) } : {}),
    canUpdate: canReview && state !== "resolved" && (!row?.refundState || access.money) && (!executing || recovery),
    referredTo, referTo,
    canRefer: !!referTo && state !== "resolved" && !executing,
  };
}

export async function listNotifications(actor: Actor): Promise<NotificationsResponse> {
  const access = await notificationAccess(actor);
  if (!access.roles.length) return { enabled: false, items: [] };
  const items: NotificationItem[] = [];
  if (access.duplicates) {
    const row = await db.transaction(async (tx) => {
      await locked(tx, DUPLICATES);
      return syncDuplicates(tx, actor);
    });
    if (row) items.push(duplicateItem(row, actor));
  }
  const [notices, rows] = await Promise.all([heldNotices(db), db.select().from(staffNotifications)]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const notice of notices) {
    const item = paymentItem(notice, byId.get(paymentId(notice)), actor, access);
    if (!item) continue;
    const row = byId.get(item.id);
    if (item.canUpdate && !row?.refundState && isMembershipNotice(notice) && !isMandateNotice(notice)) {
      const refund = await notificationRefund(actor, notice.detail, actingRole(access));
      if (refund) {
        item.canRefund = true;
        item.amount = refund.amount;
        // Identify the exact invoice at confirmation without granting dashboard access.
        if (typeof notice.detail?.stripePaymentRef === "string") item.stripeRef = notice.detail.stripePaymentRef;
      }
    }
    items.push(item);
  }
  return { enabled: true, items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
}

function parseNotificationUpdate(value: unknown): NotificationUpdate {
  if (!value || typeof value !== "object") throw new ServiceError("invalid", "Invalid notification update.");
  const { id, version, action, note } = value as Partial<NotificationUpdate>;
  if (typeof id !== "string" || (id !== DUPLICATES && !/^payment:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0
    || (action !== "progress" && action !== "resolve" && action !== "refer" && action !== "refund")
    || (note !== undefined && (typeof note !== "string" || note.length > 500))) {
    throw new ServiceError("invalid", "Invalid notification update.");
  }
  return { id, version, action, note: note?.trim() };
}

export async function updateNotification(actor: Actor, input: unknown): Promise<NotificationsResponse> {
  const initialAccess = await notificationAccess(actor);
  if (!initialAccess.roles.length) throw new ServiceError("forbidden", "You don't have access to notifications.");
  const update = parseNotificationUpdate(input);
  if ((update.action === "progress" || update.action === "resolve") && !update.note) {
    throw new ServiceError("invalid", "Enter a note about the work or outcome.");
  }
  const { refundJob, referral, mandateNotice } = await db.transaction(async (tx) => {
    await locked(tx, update.id);
    const access = await notificationAccess(actor, tx);
    if (!access.roles.length) throw new ServiceError("forbidden", "You don't have access to notifications.");
    let notice: Notice | undefined;
    let old: Workflow | undefined;
    let item: NotificationItem | undefined;
    if (update.id === DUPLICATES) {
      if (!access.duplicates) throw new ServiceError("forbidden", "You don't have access to duplicate groups.");
      old = await syncDuplicates(tx, actor);
      if (old) item = duplicateItem(old, actor);
      if (update.action !== "progress") throw new ServiceError("invalid", "Resolve the remaining duplicate groups in People.");
    } else {
      notice = (await heldNotices(tx, update.id.slice("payment:".length))).find((row) => paymentId(row) === update.id);
      old = await workflow(tx, update.id);
      if (notice) item = paymentItem(notice, old, actor, access);
    }
    if (!item) throw new ServiceError("not_found", "Notification not found.");
    if (item.version !== update.version) throw new ServiceError("invalid", "This notification has changed. Refresh and try again.");
    if (update.action === "refer" ? !item.canRefer : !item.canUpdate) {
      throw new ServiceError("forbidden", "You can't make this change.");
    }
    let refund: Awaited<ReturnType<typeof notificationRefund>> = null;
    if (update.action === "refund") {
      if (!notice || !isMembershipNotice(notice) || isMandateNotice(notice) || old?.refundState) {
        throw new ServiceError("forbidden", "This payment cannot be refunded here.");
      }
      refund = await notificationRefund(actor, notice.detail, actingRole(access), tx);
      if (!refund) throw new ServiceError("forbidden", "This payment cannot be refunded here.");
      await recordAuditIn(tx, { actor, action: "payment.held_refund_requested",
        detail: { noticeId: notice.id, invoice: notice.detail?.stripePaymentRef, amount: refund.amount } });
    }
    const referral = update.action === "refer" ? item.referTo : undefined;
    const role = referral ?? item.role;
    const state = update.action === "resolve" ? "resolved" : referral ? item.state : "underway";
    const updatedAt = new Date();
    const [person] = await tx.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(members).where(eq(members.id, actor!.id!));
    const actorName = (person && nameOf(person)) || (holdsRole(actor, "superadmin") ? "Superadmin" : undefined);
    const note = refund ? "Refund requested." : referral === "treasurer" ? "Referred to the Treasurer."
      : referral === "membership" ? "Referred to the Membership Secretary." : update.note!;
    const history: Workflow["history"] = [...(old?.history ?? []), {
      at: updatedAt.toISOString(), note, role: actingRole(access), actorName, referredTo: referral,
    }];
    const row: Workflow = { id: item.id, role, state, count: old?.count ?? null, version: item.version + 1, refundState: refund ? "executing" : old?.refundState === "executing" ? "pending" : old?.refundState ?? null, history, updatedAt };
    await tx.insert(staffNotifications).values(row).onConflictDoUpdate({ target: staffNotifications.id, set: row });
    return { refundJob: refund, referral, mandateNotice: notice ? isMandateNotice(notice) : false };
  });
  if (refundJob) {
    // The claim is durable before contacting Stripe. A missing or ambiguous
    // reply leaves this notification awaiting investigation, without retries.
    let result: NotificationRefundOutcome;
    try {
      result = await refundJob.execute();
    } catch {
      result = "pending";
    }
    await db.transaction(async (tx) => {
      await locked(tx, update.id);
      const old = await workflow(tx, update.id);
      if (!old || old.refundState !== "executing") return; // A manual reconciliation wins over a late reply.
      const updatedAt = new Date();
      const note = result === "confirmed" ? "Refund confirmed."
        : result === "not_attempted" ? "The payment changed. No refund request was sent."
        : result === "failed" ? "Refund was not completed. Check Stripe before taking further action."
        : "Refund outcome requires a manual check in Stripe.";
      const state = result === "confirmed" ? "resolved" : result === "pending" ? "underway" : "attention";
      await tx.update(staffNotifications).set({
        refundState: result === "not_attempted" ? "failed" : result, state, updatedAt, version: old.version + 1,
        history: [...old.history, { at: updatedAt.toISOString(), note, role: old.history.at(-1)?.role ?? old.role, actorName: old.history.at(-1)?.actorName }],
      }).where(eq(staffNotifications.id, update.id));
    });
  }
  if (referral) await (mandateNotice ? sendMandateRoleAlert(referral) : sendRoleAlert(referral));
  return listNotifications(actor);
}
