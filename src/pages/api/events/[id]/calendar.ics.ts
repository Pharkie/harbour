import type { APIRoute } from "astro";

import { buildIcs } from "../../../../lib/ical.js";
import { getEventById } from "../../../../services/events.js";
import { eventUid, ICS_PROD_ID } from "../../../../services/events-read.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";
import { orgFileName } from "../../../../lib/org";

// Universal "add to calendar" (.ics) for one event — Apple Calendar, Outlook,
// and anything else RFC 5545. Public for published events.
//
// 🛑 THE DOCUMENT IS BUILT BY `lib/ical.ts`, THE SAME BUILDER AS THE FEED. Never
// hand-roll a VCALENDAR here: `buildIcs` gets right, and is unit-tested for
// (tests/unit/ical.test.ts), three things a calendar client is strict about:
//
//   - DTSTAMP is when the object was made (RFC 5545 §3.8.7.2), never the
//     event's start. Clients compare it to decide whether a re-fetched event
//     is newer than the one they hold, so a start-stamped event that MOVED
//     comes back OLDER than the copy in the calendar and the update can be
//     ignored as stale, a failure nobody reports.
//   - Lines fold at 75 octets (RFC 5545 §3.1); unfolded, a long title or a
//     long venue is a line strict parsers reject.
//   - CALSCALE, and a trailing CRLF.
export const prerender = false;

export const GET: APIRoute = async ({ params, url }) => {
  const event = await getEventById(params.id ?? "");
  if (!event) return new Response("Not found", { status: 404 });

  const pageUrl = `${url.origin}/events/${event.slug}`;
  const ics = buildIcs(
    [
      {
        // The same UID the feed uses for this event, so a member who has both
        // subscribed to the calendar and added this one event holds ONE entry
        // rather than a duplicate: clients dedupe on UID.
        uid: eventUid(event.id),
        start: event.startsAt,
        // Two hours, the default lib/event-live.ts assumes too, is better than no
        // DTEND: a VEVENT without one is treated as lasting the whole day by some
        // clients and as instantaneous by others.
        end: event.endsAt ?? new Date(event.startsAt.getTime() + 2 * 60 * 60 * 1000),
        title: event.title,
        location: event.location ?? "Online",
        url: pageUrl,
        description: `Details and booking: ${pageUrl}`,
      },
    ],
    { prodId: ICS_PROD_ID, calName: event.title, now: new Date() },
  );

  return new Response(ics, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": contentDisposition("attachment", orgFileName("event.ics")),
      "cache-control": "public, max-age=300",
    },
  });
};
