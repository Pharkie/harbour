// What the event record's "On sale" rows say: can a place be bought now?
// Client-safe, so the admin island reads the rule rather than restating it.
// Two rows read it, At a glance and the Ticket types tab, so they cannot
// disagree.
//
// 🛑 A PAST EVENT IS NOT ON SALE, whatever the booking switch says: read
// alone, the switch puts "On sale" beside a "Past" chip. Booking closes when
// the event ENDS (services/events-booking.ts bookEvent refuses an ended event
// as "past"; an event with no end time stays on sale two hours after it
// starts), and `status` is "Past" from the same moment (getEventForAdmin,
// lib/event-attendance.ts `eventSaleOver`), so the two say the same thing.
//
// Why it is not on sale is another row's to say: the "Past" chip, or "Public
// page: Draft" (§51).
export function onSaleLabel(e: { cancelled: boolean; status: "Upcoming" | "Past"; published: boolean; bookingOpen: boolean; tierCount: number }): string {
  if (e.cancelled) return "Cancelled";
  if (e.status === "Past" || !e.published || !e.bookingOpen) return "Not on sale";
  return e.tierCount > 0 ? "On sale" : "No ticket types";
}
