import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  auditLog,
  authCredentials,
  cpdCertificateNumbers,
  eventProposals,
  eventRecordings,
  events,
  eventTickets,
  members,
} from "../db/schema/index.js";
import { eventHasPassed, ticketAttended, zoomRecordDecides } from "../lib/event-attendance.js";
import { fullDate } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { RECORDING_ACTIONS, type RecordingAction } from "../lib/mcp-tools/events.js";
import { certificateName, hasDistinctLegalName, nameOf } from "../lib/member-name.js";
import { deleteBuyersLine, lockOutWarning } from "../lib/recording-sale.js";
import { isRecordingVisibility, recordingHost, type RecordingVisibility } from "../lib/recordings.js";
import { recordingBuyerCount } from "./event-recording-sales.js";
import { keyWords, lookalikesIn } from "./agent-changes.js";
import { assertPlain, eventInHarbour } from "./agent-events-changes.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";

// AN EVENT'S OWN RECORDS THROUGH A KEY (phase 3b): deleting a draft
// (`delete_event_draft`), issuing its CPD certificates
// (`issue_cpd_certificates`) and its recordings (`event_recordings`). Each
// through the service the event's page calls (`deleteEvent`,
// `sendCpdCertificates`, `addRecording`, `updateRecording`, `removeRecording`),
// whose gate is Events at Edit on this event, as the key's actor, filed "via
// key". Built as the 3a holds are (services/agent-events-changes.ts): an
// assert run before the hold and again when it runs, a subject bound to what
// the owner reads, and the act.
//
// 🛑 A KEY ISSUES CERTIFICATES AS THE EVENT RECORDS ITS CPD HOURS. The screen
// lets the hours be typed in the dialog, but the certificate itself prints the
// event's own hours (services/cpd-certificates.ts): a key's other figure would
// put one number in the email and another on the PDF. So a key issues at the
// event's hours, to everyone owed one, as the dialog's "Issue N" does.
//
// 🛑 A RECORDING'S LINK IS THE KEY'S CHOOSING, put in front of members (risk
// 1). Only https, never a host that mixes alphabets; the card names the host
// and the whole address; its title and access note are the key's words, with
// no link or phone number in them.

const NO_EVENT = "No such event.";

type EventRow = typeof events.$inferSelect;

async function eventRow(eventId: string): Promise<EventRow | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [row] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
  return row ?? null;
}

const countWhere = async (table: typeof eventTickets | typeof eventProposals, eventId: string): Promise<number> =>
  Number((await db.select({ n: count() }).from(table).where(eq(table.eventId, eventId)))[0]?.n ?? 0);

// ── Deleting a draft ─────────────────────────────────────────────────────────

/**
 * May `actor` delete this draft? The event page's Delete (`deleteEvent`): Events
 * at Edit on it, and an event off the site with no booking and no proposal,
 * the refusals that service makes, asked here so the owner is never asked
 * about a delete that would fail.
 */
export async function assertDraftDelete(actor: Actor, eventId: string): Promise<{ title: string }> {
  await assertEventAccess(actor, eventId, "write");
  const ev = await eventRow(eventId);
  if (!ev) throw new ServiceError("not_found", NO_EVENT);
  if (ev.published) throw new ServiceError("invalid", "This event is on the site: cancel it instead (cancel_event), so anyone who booked is told.");
  if ((await countWhere(eventTickets, eventId)) > 0) throw new ServiceError("invalid", "This draft has bookings against it: cancel it in Harbour instead.");
  const buyers = await recordingBuyerCount(eventId);
  if (buyers > 0) throw new ServiceError("invalid", deleteBuyersLine(buyers));
  if ((await countWhere(eventProposals, eventId)) > 0) throw new ServiceError("invalid", "People have proposed sessions for this event, so it can't be deleted.");
  return { title: ev.title };
}

/** Delete it, as the owner allowed: the page's own Delete (`deleteEvent`),
 *  filed "Deleted a draft event" via the key, with its title, the one trace. */
export async function deleteDraftForKey(actor: Actor, eventId: string): Promise<{ event_id: string; title: string }> {
  const { title } = await assertDraftDelete(actor, eventId);
  const ev = await eventRow(eventId);
  const { deleteEvent } = await import("./events-cancel.js");
  const done = await deleteEvent(actor, eventId);
  if (!done.ok && done.reason === "has_buyers") throw new ServiceError("invalid", deleteBuyersLine(done.buyers));
  if (!done.ok) throw new ServiceError(done.reason === "not_found" ? "not_found" : "invalid", done.reason === "not_found" ? NO_EVENT : "This draft can no longer be deleted: it has been published, booked or proposed to since.");
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.draft_deleted", subjectLabel: title, detail: { eventId, startsAt: ev?.startsAt.toISOString() ?? null } });
  return { event_id: eventId, title };
}

// ── CPD certificates ─────────────────────────────────────────────────────────

type Owed = { memberId: string; name: string; certificateName: string; printsLegal: boolean; email: string | null; account: boolean; why: string };

/** A key's attendance mark files its places within this long of stamping them. */
const KEY_MARK_WINDOW_MS = 5 * 60_000;

/**
 * 🛑 WHY EACH PERSON COUNTS AS ATTENDED, so a key that ticked no-shows
 * attended (an ordinary write, under ten places) can't pass them off among
 * the default. A place never marked is attended by default once the event has
 * passed; one marked was marked with a key when a key's attendance mark for
 * this event filed it (its places named, or, on an older entry, at the moment
 * it was stamped), from Zoom when Zoom's report marked it, else by staff.
 */
async function attendedWhy(ev: Pick<EventRow, "id" | "startsAt" | "endsAt">, places: { id: string; attendedAt: Date | null; zoomMinutes: number | null }[]): Promise<Map<string, string>> {
  const marks = await db
    .select({ at: auditLog.createdAt, detail: auditLog.detail })
    .from(auditLog)
    .where(and(eq(auditLog.action, "event.attendance_marked"), sql`${auditLog.detail}->>'eventId' = ${ev.id}`, sql`${auditLog.detail}->>'viaKey' is not null`, sql`(${auditLog.detail}->>'attended')::boolean`));
  const out = new Map<string, string>();
  const { defaultAttendedAt } = await import("./cpd-certificates.js");
  const byDefault = defaultAttendedAt(ev).getTime();
  for (const p of places) {
    // Stamped by the default when the certificates dialog opened: still nobody's mark.
    if (!p.attendedAt || (p.attendedAt.getTime() === byDefault && p.zoomMinutes == null)) {
      out.set(p.id, "never marked: attended by default");
      continue;
    }
    const t = p.attendedAt.getTime();
    const byKey = marks
      .filter((m) => {
        const d = m.detail as { tickets?: unknown };
        const gap = m.at.getTime() - t;
        return gap >= -1000 && gap <= KEY_MARK_WINDOW_MS && (!Array.isArray(d.tickets) || d.tickets.includes(p.id));
      })
      .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
    const on = fullDate(p.attendedAt);
    out.set(p.id, byKey ? `marked attended with key “${keyWords(String((byKey.detail as { viaKey?: unknown }).viaKey ?? ""))}” on ${on}` : p.zoomMinutes != null ? `marked attended from Zoom's report on ${on}` : `marked attended by staff on ${on}`);
  }
  return out;
}

/**
 * Who is owed a certificate now, as the issuing dialog lists them
 * (`certificatePool`): each person's own place, attended (the default on a
 * past event's undecided place applied, as the register applies it), not
 * cancelled, with no certificate yet; one row a person.
 */
async function owed(ev: Pick<EventRow, "id" | "startsAt" | "endsAt" | "format" | "onlinePlatform" | "zoomMeetingId" | "zoomReportReadAt">, now: Date): Promise<{ owed: Owed[]; uncertifiable: number }> {
  const rows = await db
    .select({ id: eventTickets.id, zoomMinutes: eventTickets.zoomAttendedMinutes, memberId: eventTickets.memberId, attended: eventTickets.attended, attendedAt: eventTickets.attendedAt, cancelledAt: eventTickets.cancelledAt, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, legalName: members.legalName, email: members.email })
    .from(eventTickets)
    .leftJoin(members, eq(members.id, eventTickets.memberId))
    .where(and(eq(eventTickets.eventId, ev.id), isNull(eventTickets.cancelledAt)))
    .orderBy(asc(eventTickets.createdAt));
  const issued = new Set((await db.select({ memberId: cpdCertificateNumbers.memberId }).from(cpdCertificateNumbers).where(eq(cpdCertificateNumbers.eventId, ev.id))).map((r) => r.memberId));
  const byId = new Map<string, Owed>();
  let uncertifiable = 0;
  const attendedRows = rows.filter((r) => ticketAttended(r, { ...ev, zoomConnected: zoomRecordDecides(ev) }, now));
  const why = await attendedWhy(ev, attendedRows);
  for (const r of attendedRows) {
    if (!r.memberId) {
      uncertifiable += 1;
      continue;
    }
    if (issued.has(r.memberId) || byId.has(r.memberId)) continue;
    const parts = { fullName: r.fullName, firstName: r.firstName ?? "", lastName: r.lastName ?? "", legalName: r.legalName };
    byId.set(r.memberId, { memberId: r.memberId, name: nameOf(parts), certificateName: certificateName(parts), printsLegal: hasDistinctLegalName(parts), email: r.email, account: false, why: why.get(r.id)! });
  }
  // The event's hosts and speakers with a person record: no ticket, attended
  // by default (`programmePeople`, services/cpd-certificates.ts).
  const { programmePeople } = await import("./cpd-certificates.js");
  const programme = await programmePeople(ev.id, now);
  const ranIds = [...programme].filter(([id, p]) => p.attended && !issued.has(id) && !byId.has(id)).map(([id]) => id);
  if (ranIds.length > 0) {
    const people = await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, legalName: members.legalName, email: members.email }).from(members).where(inArray(members.id, ranIds));
    for (const p of people) {
      const parts = { fullName: p.fullName, firstName: p.firstName, lastName: p.lastName, legalName: p.legalName };
      byId.set(p.id, { memberId: p.id, name: nameOf(parts), certificateName: certificateName(parts), printsLegal: hasDistinctLegalName(parts), email: p.email, account: false, why: `on the programme (${programme.get(p.id)!.label.toLowerCase()}): ${programme.get(p.id)!.stored === true ? "marked attended" : "attended by default"}` });
    }
  }
  const ids = [...byId.keys()];
  if (ids.length > 0) {
    const signIn = new Set((await db.select({ memberId: authCredentials.memberId }).from(authCredentials).where(inArray(authCredentials.memberId, ids))).map((c) => c.memberId));
    for (const o of byId.values()) o.account = signIn.has(o.memberId);
  }
  return { owed: [...byId.values()], uncertifiable };
}

/**
 * May `actor` issue this event's certificates? Events at Edit on it (the
 * dialog's own gate), an event that has happened and not been cancelled,
 * with CPD hours recorded, and somebody owed one. Each of them counted as
 * read.
 */
export async function assertCertificates(actor: Actor, eventId: string, now: Date = new Date()): Promise<{ hours: number; memberIds: string[] }> {
  await assertEventAccess(actor, eventId, "write");
  const ev = await eventRow(eventId);
  if (!ev) throw new ServiceError("not_found", NO_EVENT);
  if (ev.cancelledAt) throw new ServiceError("invalid", "This event was cancelled.");
  if (!ev.published) throw new ServiceError("invalid", "This event was never published.");
  if (!eventHasPassed(ev, now)) throw new ServiceError("invalid", "Certificates are issued once the event has happened.");
  if (!(ev.cpdHours != null && ev.cpdHours > 0)) throw new ServiceError("invalid", `This event records no CPD hours: set them on the event's page in Harbour first: ${eventInHarbour(eventId)}`);
  const list = (await owed(ev, now)).owed;
  if (list.length === 0) throw new ServiceError("invalid", "Nobody is owed a certificate: everyone marked as attended has one already.");
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, list.map((o) => o.memberId));
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
  return { hours: ev.cpdHours, memberIds: list.map((o) => o.memberId) };
}

/** Issue them, as the owner allowed: the dialog's own issue
 *  (`sendCpdCertificates`) to everyone owed one, at the event's hours, filed
 *  "Issued CPD certificates" via the key. */
export async function issueCertificatesForKey(actor: Actor, eventId: string): Promise<{ event_id: string; issued: number; hours: number }> {
  const plan = await assertCertificates(actor, eventId);
  const { sendCpdCertificates } = await import("./cpd-certificates.js");
  const done = await sendCpdCertificates(actor, eventId, plan.memberIds, plan.hours);
  if (!done.ok) throw new ServiceError("invalid", done.reason === "not_found" ? NO_EVENT : "Nobody is owed a certificate now.");
  const ev = await eventRow(eventId);
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.cpd_certificates_issued", subjectLabel: ev?.title ?? null, detail: { eventId, issued: done.sent, hours: plan.hours } });
  return { event_id: eventId, issued: done.sent, hours: plan.hours };
}

// ── Recordings ───────────────────────────────────────────────────────────────

type RecordingRow = typeof eventRecordings.$inferSelect;
export type RecordingPlan = {
  action: RecordingAction;
  eventId: string;
  recordingId: string | null;
  fields: { label?: string; url?: string; visibility?: RecordingVisibility; accessNote?: string };
};

const actionOf = (body: Record<string, unknown>): RecordingAction | null => ((RECORDING_ACTIONS as readonly unknown[]).includes(body.action) ? (body.action as RecordingAction) : null);

async function recordingOf(eventId: string, id: unknown): Promise<RecordingRow | null> {
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  const [r] = await db.select().from(eventRecordings).where(and(eq(eventRecordings.id, id), eq(eventRecordings.eventId, eventId))).limit(1);
  return r ?? null;
}

/** A stored access note, in plain text. */
async function noteOf(r: RecordingRow | null): Promise<string> {
  if (!r?.accessNote) return "";
  const { decryptExtensionSecret } = await import("./secret-box.js");
  return decryptExtensionSecret(r.accessNote) || "";
}

/** The fields a call gives (its `title` is the recording's label), trimmed
 *  as the service trims them. */
function fieldsOf(body: Record<string, unknown>): RecordingPlan["fields"] {
  const out: RecordingPlan["fields"] = {};
  if (typeof body.title === "string") out.label = body.title.trim();
  if (typeof body.url === "string") out.url = body.url.trim();
  if (typeof body.visibility === "string") out.visibility = body.visibility as RecordingVisibility;
  if (typeof body.access_note === "string") out.accessNote = body.access_note.trim();
  return out;
}

/**
 * May `actor` change this event's recordings, as asked? The Recordings panel's
 * gate (Events at Edit on this event), a recording of this event for a change
 * or a removal, then the key's own words: an https link to a host that mixes
 * no alphabets, and a title and access note with no hidden character, link or
 * phone number the recording did not have.
 */
export async function assertRecordingChange(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<RecordingPlan> {
  await assertEventAccess(actor, eventId, "write");
  const ev = await eventRow(eventId);
  if (!ev) throw new ServiceError("not_found", NO_EVENT);
  const action = actionOf(body);
  if (!action) throw new ServiceError("invalid", `Say the action: ${RECORDING_ACTIONS.join(", ")}.`);
  const existing = action === "add" ? null : await recordingOf(eventId, body.recording_id);
  if (action !== "add" && !existing) throw new ServiceError("not_found", "No such recording on this event: get_event's recordings section gives their ids.");
  if (action === "remove") return { action, eventId, recordingId: existing!.id, fields: {} };
  const fields = fieldsOf(body);
  const where = `change it on the event's page in Harbour: ${eventInHarbour(eventId)}`;
  if (action === "add" && !fields.url) throw new ServiceError("invalid", "Give the recording's url.");
  if (fields.url !== undefined) {
    const host = recordingHost(fields.url);
    if (!/^https:\/\//i.test(fields.url) || !host) throw new ServiceError("invalid", "Give the recording's link as an https:// address.");
    if (fields.url.length > 2000) throw new ServiceError("invalid", "Keep the link under 2,000 characters.");
    if (/[\s\p{Cf}]/u.test(fields.url) || lookalikesIn(host).size > 0 || /(^|\.)xn--/i.test(host)) throw new ServiceError("invalid", `A key can't link a recording to a host that mixes alphabets or is in punycode: ${where}.`);
  }
  if (fields.visibility !== undefined && !isRecordingVisibility(fields.visibility)) throw new ServiceError("invalid", 'Give visibility as "members", "booked" or "public".');
  // 🛑 A RECORDING ON THE PUBLIC PAGE IS HARBOUR'S ALONE to change, but for
  // taking it back to members (lib/mcp-tools/events.ts, the route's rule).
  if (existing?.visibility === "public" && fields.visibility !== "members") {
    const { HarboursAlone } = await import("./agent-soon-email.js");
    throw new HarboursAlone({ what: "remove a recording, or show one to the public", where: "Events, on the event, Recordings" });
  }
  // 🛑 The panel asks a person before this; a key can't answer, so it is theirs.
  if (existing?.visibility === "booked" && fields.visibility === "members") {
    const buyers = await recordingBuyerCount(eventId);
    if (buyers > 0) throw new ServiceError("invalid", `${lockOutWarning(buyers)} Change it on the event's page in Harbour: ${eventInHarbour(eventId)}`);
  }
  const note = existing ? await noteOf(existing) : "";
  if (fields.label !== undefined) {
    if (fields.label.length > 200) throw new ServiceError("invalid", "Keep the title under 200 characters.");
    assertPlain("recording's title", existing?.label ?? "", fields.label, where, { phones: true });
  }
  if (fields.accessNote !== undefined) {
    if (fields.accessNote.length > 500) throw new ServiceError("invalid", "Keep the access note under 500 characters.");
    assertPlain("access note", note, fields.accessNote, where, { phones: true });
  }
  if (existing) {
    const same =
      (fields.label === undefined || fields.label === existing.label) &&
      (fields.url === undefined || fields.url === existing.url) &&
      (fields.visibility === undefined || fields.visibility === existing.visibility) &&
      (fields.accessNote === undefined || fields.accessNote === note);
    if (same) throw new ServiceError("invalid", "That recording reads that way already.");
  }
  return { action, eventId, recordingId: existing?.id ?? null, fields };
}

/** Make the change, as the owner allowed: the Recordings panel's own add,
 *  edit or remove, filed "Changed an event's recordings" via the key. */
export async function changeRecordingForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; action: RecordingAction; recording_id: string }> {
  const plan = await assertRecordingChange(actor, eventId, body);
  const svc = await import("./event-recordings.js");
  let id: string;
  if (plan.action === "add") id = (await svc.addRecording(actor, eventId, plan.fields)).id;
  else if (plan.action === "change") id = (await svc.updateRecording(actor, plan.recordingId!, plan.fields)).id;
  else {
    const done = await svc.removeRecording(actor, plan.recordingId!);
    if (!done.ok) throw new ServiceError("not_found", "No such recording.");
    id = plan.recordingId!;
  }
  const ev = await eventRow(eventId);
  const { recordAudit } = await import("./audit.js");
  const url = plan.fields.url;
  await recordAudit({ actor, action: "event.recordings_changed", subjectLabel: ev?.title ?? null, detail: { eventId, change: plan.action, recordingId: id, ...(url ? { host: recordingHost(url) } : {}) } });
  return { event_id: eventId, action: plan.action, recording_id: id };
}

/** An event's recordings for get_event, as the Recordings panel lists them. */
export async function recordingsForKey(actor: Actor, eventId: string, withNotes = false): Promise<Record<string, unknown>[]> {
  const { listRecordingsForAdmin } = await import("./event-recordings.js");
  // An access note (a passcode, often) only when asked for.
  return (await listRecordingsForAdmin(actor, eventId)).map((r) => ({ id: r.id, title: r.label, url: r.url, host: recordingHost(r.url), visibility: r.visibility, ...(withNotes ? { access_note: r.accessNote || null } : {}) }));
}

