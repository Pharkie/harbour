import type { APIRoute } from "astro";

import { releaseAbandonedCheckout } from "../../../../services/event-seat-hold.js";
import { publishedEventSlug } from "../../../../services/events.js";

// Where Stripe's Checkout sends an event booker back, paid or not: the
// `success_url` (`?paid=1`) and the `cancel_url` (`?cancelled=<ticket money
// id>`) that /api/events/[id]/book opens the Session with. Both land on the
// event's own booking panel.
//
//  - Paid: the panel's "Booked" confirmation, as the free and no-JS bookings
//    land on it.
//  - Came back unpaid: the held places are released first
//    (`releaseAbandonedCheckout`), so the panel offers the booking again, the
//    member rate included, rather than reading the hold as a ticket bought.
//
// A route rather than the event page's own address because the booking route
// knows the event only by id, and the anchor that scrolls to the panel is
// added here, by our own redirect, rather than handed to Stripe in a URL.
export const prerender = false;

export const GET: APIRoute = async ({ params, url, redirect }) => {
  const eventId = params.id ?? "";
  const cancelled = url.searchParams.get("cancelled");
  if (cancelled) await releaseAbandonedCheckout(eventId, cancelled);
  const slug = await publishedEventSlug(eventId);
  if (!slug) return redirect("/events", 303);
  const paid = !cancelled && url.searchParams.get("paid") === "1";
  // A recording bought comes back to its own notice (services/event-recording-sales.ts).
  const flag = paid ? (url.searchParams.get("recording") === "1" ? "?recording=bought" : "?booked=1") : "";
  return redirect(`/events/${encodeURIComponent(slug)}${flag}#event-booking-panel`, 303);
};
