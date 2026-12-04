import { and, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventReminders, events, savedViews } from "../db/schema/index.js";
import { REMINDER_ACTIONS } from "../lib/mcp-tools/events.js";
import { isReminderOffset, REMINDER_OFFSET_DAYS, reminderOffsetLabel, reminderSendAt } from "../lib/event-reminders.js";
import { UUID_RE } from "../lib/ids.js";
import { eventInHarbour } from "./agent-events-changes.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { assertNoSoonEmail } from "./agent-soon-email.js";

// AN EVENT'S REMINDERS THROUGH A KEY (phase 3a, `event_reminders`): adding or
// removing a reminder to book, and turning the reminder to those booked (the
// day before, with the joining details) on or off, each through the service
// the event's Reminders panel calls (services/event-reminders.ts).
//
// Each runs at once and is recorded for the key's owner: a reminder sends only
// while the event is on the site, at its time, so taking it off or removing
// the reminder in Harbour stops it.
//
// 🛑 ONE DUE WITHIN A DAY ON AN EVENT ON THE SITE IS HARBOUR'S ALONE
// (services/agent-soon-email.ts): there would be no time to read it first.
//
// 🛑 A REMINDER TO BOOK NEEDS THE EMAILS SECTION as on the screen
// (`addEventReminder`), and a key never sends one to a view that narrows
// nothing ("Everyone" by another name), as `assertCampaignSend` refuses.

/** Where in Harbour a reminder due within a day is set (services/agent-soon-email.ts). */
const REMINDERS_IN_HARBOUR = "Events, on the event, Reminders";

export type ReminderAction = (typeof REMINDER_ACTIONS)[number];
const isAction = (v: unknown): v is ReminderAction => typeof v === "string" && (REMINDER_ACTIONS as readonly string[]).includes(v);

type ReminderEvent = { id: string; title: string; startsAt: Date; published: boolean; cancelledAt: Date | null; capacity: number | null };
type ReminderRow = typeof eventReminders.$inferSelect;
export type ReminderPlan =
  | { action: "add"; event: ReminderEvent; view: { id: string; name: string; scope: string }; offsetDays: number; sendAt: Date }
  | { action: "remove"; event: ReminderEvent; reminder: ReminderRow }
  | { action: "attend_on" | "attend_off"; event: ReminderEvent; reminder: ReminderRow | null };

async function eventOf(eventId: string): Promise<ReminderEvent | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db
    .select({ id: events.id, title: events.title, startsAt: events.startsAt, published: events.published, cancelledAt: events.cancelledAt, capacity: events.capacity })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  return ev ?? null;
}

async function attendRow(eventId: string): Promise<ReminderRow | null> {
  const [row] = await db.select().from(eventReminders).where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "attend"))).limit(1);
  return row ?? null;
}

/** The saved view a reminder to book goes to, by its audience key ("view:<id>"). */
const audienceKey = (body: Record<string, unknown>): string => (typeof body.audience === "string" ? body.audience.trim() : "");

/**
 * May `actor` change this event's reminders, as asked? Events at Edit on it,
 * as its Reminders panel; for a reminder to book, the Emails section too.
 * Then an event not cancelled, and a change that is one: a reminder to book
 * at one of the offered times, to a saved view the panel offers this actor,
 * still ahead and not one the event has already; a reminder of this
 * event's not yet sent; the reminder to those booked switched to what it is
 * not. A key never sends to a view that narrows nothing.
 */
export async function assertReminderChange(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<ReminderPlan> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  const event = await eventOf(eventId);
  if (!event) throw new ServiceError("not_found", "No such event.");
  const action = body.action;
  if (!isAction(action)) throw new ServiceError("invalid", `Say what to do: ${REMINDER_ACTIONS.join(", ")}.`);
  if (event.cancelledAt) throw new ServiceError("invalid", "This event is cancelled, so it sends no reminders.");
  const started = event.startsAt.getTime() <= Date.now();
  const inHarbour = `change its reminders on the event's page in Harbour: ${eventInHarbour(eventId)}`;

  if (action === "add") {
    assertCan(actor, "emails", "edit");
    const offsetDays = typeof body.offset_days === "number" ? body.offset_days : NaN;
    if (!isReminderOffset(offsetDays)) throw new ServiceError("invalid", `Give offset_days, the days before the event it goes: one of ${REMINDER_OFFSET_DAYS.join(", ")}.`);
    if (started) throw new ServiceError("invalid", "This event has started, so a reminder to book it would never go.");
    const { listReminderAudiences, viewNarrowsNothing } = await import("./campaigns.js");
    const offered = (await listReminderAudiences(actor)).filter((a) => a.kind === "view");
    const key = audienceKey(body);
    if (!offered.some((a) => a.key === key)) throw new ServiceError("invalid", 'Give audience, the key of a saved view ("view:…") from email_audiences with category event-reminders. An event\'s bookers can\'t be one.');
    const viewId = key.slice("view:".length);
    const [view] = await db.select({ id: savedViews.id, name: savedViews.name, scope: savedViews.scope, filter: savedViews.filter }).from(savedViews).where(eq(savedViews.id, viewId)).limit(1);
    if (!view || viewNarrowsNothing(view.filter)) throw new ServiceError("invalid", `A key can't send a reminder to that view: it narrows nothing, so it is everyone. Choose another, or ${inHarbour}`);
    const sendAt = reminderSendAt(event.startsAt, offsetDays);
    if (sendAt.getTime() <= Date.now()) throw new ServiceError("invalid", `${reminderOffsetLabel(offsetDays).replace(/^./, (c) => c.toUpperCase())} the event has passed, so that reminder would never go.`);
    const [same] = await db
      .select({ id: eventReminders.id })
      .from(eventReminders)
      .where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "book"), eq(eventReminders.audienceViewId, viewId), eq(eventReminders.offsetDays, offsetDays)))
      .limit(1);
    if (same) throw new ServiceError("invalid", "This event has that reminder already.");
    if (event.published) assertNoSoonEmail([sendAt], REMINDERS_IN_HARBOUR);
    return { action, event, view: { id: view.id, name: view.name, scope: view.scope }, offsetDays, sendAt };
  }

  if (action === "remove") {
    const id = typeof body.reminder_id === "string" ? body.reminder_id : "";
    const [reminder] = UUID_RE.test(id) ? await db.select().from(eventReminders).where(and(eq(eventReminders.id, id), eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "book"))).limit(1) : [];
    if (!reminder) throw new ServiceError("not_found", "No such reminder to book on this event: read them with get_event's reminders section. The reminder to those booked is attend_off.");
    if (reminder.sentAt) throw new ServiceError("invalid", "This reminder has been sent, and stays as a record of it.");
    return { action, event, reminder };
  }

  const reminder = await attendRow(eventId);
  if (action === "attend_on") {
    if (reminder) throw new ServiceError("invalid", "The reminder to those booked is on already.");
    if (started) throw new ServiceError("invalid", "This event has started, so the reminder would never go.");
    const { ATTEND_OFFSET_DAYS } = await import("./event-reminders.js");
    const sendAt = reminderSendAt(event.startsAt, ATTEND_OFFSET_DAYS);
    if (event.published && sendAt.getTime() > Date.now()) assertNoSoonEmail([sendAt], REMINDERS_IN_HARBOUR);
  } else {
    if (!reminder) throw new ServiceError("invalid", "The reminder to those booked is off already.");
    if (reminder.sentAt) throw new ServiceError("invalid", "The reminder to those booked has been sent, and stays as a record of it.");
  }
  return { action, event, reminder };
}

/** Change them, as asked (and, on the site, as the owner allowed): the
 *  Reminders panel's own services, filed "Changed an event's reminders" via
 *  the key. Unheld only for an event off the site: one put on it since is the
 *  owner's to allow. */
export async function changeRemindersForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; action: ReminderAction; reminder_id: string | null }> {
  const plan = await assertReminderChange(actor, eventId, body);
  const reminders = await import("./event-reminders.js");
  let reminderId: string | null = null;
  if (plan.action === "add") reminderId = (await reminders.addEventReminder(actor, eventId, `view:${plan.view.id}`, plan.offsetDays)).id;
  else if (plan.action === "remove") {
    reminderId = plan.reminder.id;
    const done = await reminders.removeEventReminder(actor, plan.reminder.id);
    if (!done.ok) throw new ServiceError("not_found", "No such reminder.");
  } else {
    await reminders.setAttendReminder(actor, eventId, plan.action === "attend_on");
    reminderId = (await attendRow(eventId))?.id ?? plan.reminder?.id ?? null;
  }
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "event.reminders_changed",
    subjectLabel: plan.event.title,
    detail: { eventId, change: plan.action, reminderId, ...(plan.action === "add" ? { audience: plan.view.name, offsetDays: plan.offsetDays } : {}) },
  });
  return { event_id: eventId, action: plan.action, reminder_id: reminderId };
}
