import { eq } from "drizzle-orm";

import { UUID_RE as UUID } from "../lib/ids.js";
import type { HoldEntry } from "./agent-holds.js";

// Events' held tools (lib/mcp-tools/events.ts): the check made before every call
// and its dry run (services/agent-holds.ts).

export const EVENTS_HOLDS: Record<string, HoldEntry> = {
  // Publishing: a draft the key may change (services/agent-drafts.ts).
  "/api/mcp/tools/publish_event/[id]": {
    check: async (actor, id) => {
      await (await import("./agent-drafts.js")).assertDraftEvent(actor, id);
      await assertPublishSendsNothingSoon(id);
    },
  },
  // The catering download is Events at Edit on that event, as signed in.
  // An id that names no event is refused, never held.
  "/api/mcp/tools/export_event_catering": {
    check: async (actor, _id, body) => {
      const eventId = String(body.event_id ?? "");
      await (await import("./event-access.js")).assertEventAccess(actor, eventId, "write");
      const [{ db }, { events }, { ServiceError }] = await Promise.all([import("../db/client.js"), import("../db/schema/index.js"), import("./authz.js")]);
      const [found] = UUID.test(eventId) ? await db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).limit(1) : [];
      if (!found) throw new ServiceError("not_found", "No such event.");
    },
  },
  // Phase C (services/agent-wide-changes.ts).
  "/api/mcp/tools/cancel_event/[id]": {
    check: async (actor, id, body) => (await import("./agent-wide-changes.js")).assertEventCancel(actor, id, body),
  },
  // Phase 3a (services/agent-events-changes.ts).
  "/api/mcp/tools/change_live_event/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-changes.js")).assertLiveEventChange(actor, id, body),
  },
  "/api/mcp/tools/cancel_booking/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-changes.js")).assertBookingCancel(actor, id, body),
  },
  "/api/mcp/tools/message_attendees/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-changes.js")).assertAttendeeMessage(actor, id, body),
  },
  // Phase 3a, part 2 (services/agent-events-reminders.ts, agent-events-proposals.ts).
  "/api/mcp/tools/event_reminders/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-reminders.js")).assertReminderChange(actor, id, body),
  },
  "/api/mcp/tools/decide_proposals/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-proposals.js")).assertProposalDecision(actor, id, body),
  },
  // Held for add_to_speakers, and for delete and mark_spam (phase 3b), which
  // can't be undone (lib/mcp-tools/events.ts).
  "/api/mcp/tools/triage_proposal/[id]": {
    check: async (actor, id, body) => {
      const m = await import("./agent-events-proposals.js");
      if (removes(body)) return m.assertProposalRemoval(actor, id, body);
      if (body.action === "add_to_speakers") return m.assertProposalSpeaker(actor, id, body);
    },
  },
  // Phase 3b (services/agent-events-records.ts, agent-events-calls.ts).
  "/api/mcp/tools/delete_event_draft/[id]": {
    check: async (actor, id) => (await import("./agent-events-records.js")).assertDraftDelete(actor, id),
  },
  "/api/mcp/tools/issue_cpd_certificates/[id]": {
    check: async (actor, id) => (await import("./agent-events-records.js")).assertCertificates(actor, id),
  },
  "/api/mcp/tools/event_recordings/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-records.js")).assertRecordingChange(actor, id, body),
  },
  "/api/mcp/tools/conference_calls/[id]": {
    check: async (actor, id, body) => (await import("./agent-events-calls.js")).assertCallChange(actor, id, body),
  },
};

/** A `triage_proposal` call that deletes the proposal. */
const removes = (body: Record<string, unknown>): boolean => body.action === "delete" || body.action === "mark_spam";

/** 🛑 PUBLISHING SCHEDULES THE EVENT'S EMAILS: its reminders, any call for
 *  proposals held while it was off the site, and sends the speakers' and hosts'
 *  briefing at once. One due within a day is Harbour's
 *  alone (services/agent-soon-email.ts); otherwise publishing runs, and taking
 *  it off again before a reminder's time stops it. */
async function assertPublishSendsNothingSoon(id: string): Promise<void> {
  const [{ db }, { events }, soon] = await Promise.all([import("../db/client.js"), import("../db/schema/index.js"), import("./agent-soon-email.js")]);
  const [ev] = await db.select({ startsAt: events.startsAt }).from(events).where(eq(events.id, id)).limit(1);
  if (!ev) return;
  soon.assertNoSoonEmail([...(await soon.reminderTimes(id, ev.startsAt)), ...(await soon.callTimes(id)), ...(await soon.briefingTimes(id, { publishing: true }))], "Events, on the event");
}
