// What staff see of ONE person's campaign email: whether it reached them, and
// never whether they followed a link in it.
//
// Decision 7 of docs/staff-permissions.md: link clicks are shown as counts
// only. Delivered, bounced and unsubscribed stay visible person by person,
// which is what "was she told?" needs; who clicked which link is not
// something any staff screen needs (#817).
//
// `email_recipients.status` is a lifecycle (services/email-events.ts): a
// delivered message whose link is followed becomes `clicked`. That still means
// it arrived, so a person's row says Delivered, as the campaign's own
// Delivered figure already counts it. The
// counts of clicks and bookings stay on the campaign, the Emails list and the
// Email campaigns report.
//
// Client-safe, so the campaign page and the services read one mapping.

/** A recipient's lifecycle status as staff see it, person by person. */
export function recipientOutcome(status: string): string {
  return status === "clicked" ? "delivered" : status;
}
