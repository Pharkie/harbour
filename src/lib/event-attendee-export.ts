/**
 * The attendee CSV's name, in one place.
 *
 * The route stamps it into `content-disposition` (which is what the browser
 * saves it as) and the dialog offering it NAMES THE SAME FILE — §125 makes an
 * export a dialog listing its files, and a dialog that named a different file
 * from the one that lands in Downloads would be worse than naming none.
 *
 * 🛑 NAMED FOR THE EVENT, NOT THE DAY IT WAS TAKEN, unlike the People export.
 * That one is "the people I ticked today" and has no other name; this is one
 * event's list, and the event is the discriminator. A date would also have to
 * be computed twice — the dialog reads the browser's clock and the route the
 * server's — so at 23:58 the dialog would name a file the download did not.
 *
 * Client-safe (`src/admin/**` cannot import `src/services/**`), which is why it
 * is here rather than beside the service that writes the bytes.
 */
export const attendeeExportFilename = (slug: string): string => `harbour-attendees-${slug || "event"}.csv`;

/** The attendee CSV's columns, in the file's order. An export may ask for some
 *  of them by these names (`exportEventAttendees`'s `columns`). Dietary notes
 *  is in the file only for a catered event. */
export const ATTENDEE_EXPORT_COLUMNS = ["Name", "Email", "Ticket", "Rate for", "Price", "Booked", "Member", "Concession", "Declared eligible", "Access needs", "Dietary notes", "Attended", "Cancelled", "Cancellation reason"] as const;

/** The catering list's CSV name: attendees and speakers, names and dietary
 *  requirements only (services/event-attendees.ts `exportCateringList`). */
export const cateringExportFilename = (slug: string): string => `harbour-catering-${slug || "event"}.csv`;
