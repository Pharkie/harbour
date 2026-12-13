import type { APIRoute } from "astro";

import { eventsIcsFeed } from "../services/events.js";
import { contentDisposition } from "../lib/content-disposition.js";
import { orgFileName } from "../lib/org";

// Public iCalendar feed of the Society's events — subscribe from Google/Apple/Outlook.
// Served fresh (prerender off); short cache so a new event shows within the hour.
export const prerender = false;

export const GET: APIRoute = async () => {
  const ics = await eventsIcsFeed();
  return new Response(ics, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": contentDisposition("inline", orgFileName("events.ics")),
      "Cache-Control": "public, max-age=3600",
    },
  });
};
