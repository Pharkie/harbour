/**
 * The banner /contact shows after a submit, built from the `status` the relay
 * redirects back with.
 *
 * Pure and separate from the page so both branches of the confirmation can be
 * tested — the whole defect was that the page could only say one thing.
 */
export type ContactBanner = { ok: boolean; text: string };

export function contactStatusMessage(
  status: string | null,
  opts: { officeEmail: string },
): ContactBanner | null {
  switch (status) {
    case "sent":
      // A send that fails outright comes back as "error" below.
      return { ok: true, text: "Thanks, your message is on its way to the Society. We aim to reply within five working days." };
    case "invalid":
      return { ok: false, text: "Please add your name, a valid email, and a short message, then try again." };
    case "error":
      // The address is the setting, not a literal — this line is the one place a
      // visitor is told to write to us directly, so it is the last place that
      // should still be naming an address the office may have changed.
      return { ok: false, text: `Sorry, something went wrong sending your message. Please try again, or email ${opts.officeEmail} directly.` };
    default:
      return null;
  }
}
