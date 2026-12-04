import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { events } from "../db/schema/index.js";

// Incoming Zoom webhooks → Harbour state (mirrors services/email-events.ts for SES).
// Two jobs:
//   1. keep a LIVE attendee count on the event, for the "happening now" surfaces;
//   2. on meeting.ended, tear that count down and reconcile real attendance from
//      the participant report (which is what drives CPD certificates).
//
// Webhook delivery is best-effort by nature, so nothing here is the sole source of
// truth: the count is advisory and self-heals (see zoomLiveUpdatedAt + the ended
// teardown), and attendance always has the polling reconciliation behind it.

export type ZoomWebhookEvent = { event?: string; payload?: { object?: { id?: string | number; uuid?: string } } };

/** The Zoom meeting id carried by an event payload, as a string. */
function meetingIdOf(e: ZoomWebhookEvent): string | null {
  const id = e.payload?.object?.id;
  return id == null ? null : String(id);
}

/**
 * Apply one verified webhook. Returns what it did, for the route's log line.
 *
 * Deliberately tolerant: an event for a meeting we don't recognise (someone's ad-hoc
 * Zoom call on the same account) is a no-op, not an error.
 */
export async function applyZoomEvent(e: ZoomWebhookEvent): Promise<{ applied: string }> {
  const type = e.event ?? "";
  const meetingId = meetingIdOf(e);
  if (!meetingId) return { applied: "ignored:no-meeting-id" };

  switch (type) {
    case "meeting.participant_joined":
      await bumpLive(meetingId, 1);
      return { applied: "participant_joined" };

    case "meeting.participant_left":
      await bumpLive(meetingId, -1);
      return { applied: "participant_left" };

    case "meeting.started":
      // Start from a clean zero: a stale count from a previous occurrence must not
      // bleed into this one.
      await db.update(events).set({ zoomLiveParticipants: 0, zoomLiveUpdatedAt: new Date() }).where(eq(events.zoomMeetingId, meetingId));
      return { applied: "meeting_started" };

    case "meeting.ended": {
      const uuid = e.payload?.object?.uuid;
      const [ev] = await db.select({ id: events.id, startsAt: events.startsAt }).from(events).where(eq(events.zoomMeetingId, meetingId)).limit(1);
      if (!ev) return { applied: "ignored:unknown-meeting" };
      // An occurrence that ended before the event started is someone trying
      // their link early, never the event: it clears the live count and is
      // otherwise forgotten, its UUID included.
      if (ev.startsAt.getTime() > Date.now()) {
        await db.update(events).set({ zoomLiveParticipants: null, zoomLiveUpdatedAt: new Date() }).where(eq(events.id, ev.id));
        return { applied: "ignored:before-start" };
      }
      await db
        .update(events)
        .set({
          zoomLiveParticipants: null,
          zoomLiveUpdatedAt: new Date(),
          // Keep the occurrence UUID for "Read Zoom's record again": the report
          // keys on it, and a numeric id only ever resolves to the most recent
          // occurrence. Once a report has been read, a later stray occurrence
          // (one click on a link after the event) must not replace it.
          ...(uuid ? { zoomMeetingUuid: sql`case when ${events.zoomReportReadAt} is null then ${uuid} else ${events.zoomMeetingUuid} end` } : {}),
        })
        .where(eq(events.id, ev.id));
      // Zoom's report lags a few minutes after the meeting ends, so don't read it
      // now — queue it, carrying THIS occurrence so a later one cannot change
      // which report the job reads.
      const { enqueueZoomAttendance } = await import("./jobs.js");
      await enqueueZoomAttendance(ev.id, uuid);
      return { applied: "meeting_ended" };
    }

    default:
      return { applied: `ignored:${type || "unknown"}` };
  }
}

/** Nudge the live count, never below zero. A missed `left` would otherwise leave a
 *  permanently inflated number on the public homepage; the floor plus the
 *  meeting.ended teardown keep it honest. */
async function bumpLive(meetingId: string, delta: number): Promise<void> {
  await db
    .update(events)
    .set({
      zoomLiveParticipants: sql`greatest(0, coalesce(${events.zoomLiveParticipants}, 0) + ${delta})`,
      zoomLiveUpdatedAt: new Date(),
    })
    .where(eq(events.zoomMeetingId, meetingId));
}
