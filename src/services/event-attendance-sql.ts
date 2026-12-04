import { sql } from "drizzle-orm";

import { events } from "../db/schema/index.js";
import { NO_END_LIVE_MS } from "../lib/event-attendance.js";

/**
 * Does ZOOM'S RECORD decide who attended this event? SQL form of
 * lib/event-attendance.ts `zoomRecordDecides`, for every select that feeds
 * `ticketAttended`: an online event, still on Zoom, whose Zoom meeting Harbour
 * created and whose report Harbour has read. A fresh expression each call, so a
 * union can alias it.
 */
export const zoomConnectedCol = () =>
  sql<boolean>`(${events.format} = 'online' and ${events.onlinePlatform} = 'zoom' and ${events.zoomMeetingId} is not null and ${events.zoomReportReadAt} is not null)`;

/** SQL form of lib/event-attendance.ts `eventLiveUntil` compared with `now`:
 *  when tickets stop selling is the event's end, or two hours after a start with
 *  no end. `op` is the comparison of that moment against `now`. */
export const liveUntil = (op: ">" | ">=" | "<=", now: Date) =>
  sql`coalesce(${events.endsAt}, ${events.startsAt} + make_interval(secs => ${NO_END_LIVE_MS / 1000})) ${sql.raw(op)} ${now.toISOString()}::timestamptz`;
