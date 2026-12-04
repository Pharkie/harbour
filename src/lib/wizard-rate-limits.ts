/**
 * What one member may post at the wizard in an hour.
 *
 * Three of the wizard routes do real work per request:
 *
 * - **`listing-where`** re-geocodes every CHANGED address card, up to
 *   `MAX_WORK_LOCATIONS` of them, so one POST is up to ten lookups against the
 *   single box-wide Nominatim slot, the same slot the cut-over's placement
 *   backfill depends on.
 * - **`listing-about`** downscales an image of up to 5 MB per POST.
 * - **`card`** asks Stripe for a Checkout or Portal session per POST.
 *
 * 🛑 KEYED ON THE MEMBER, NOT THE ADDRESS. Every one of these routes is behind a
 * signed-in gate, so the member id is the honest subject: an IP key would let one
 * account rotate networks, and would throttle a whole practice sharing an office
 * connection during the cut-over week.
 *
 * 🛑 AND THE NUMBERS ARE DELIBERATELY LOOSE. A limit is a cap on runaway cost,
 * not a rationing of a form somebody is filling in. `rate_limits` is a DATABASE
 * table, so a counter survives every spec in an e2e run against the same seeded
 * member and reads back as a route failure. A hundred saves an hour is a number
 * no member and no suite reaches, and it still bounds the geocoder at ten times
 * that.
 */

/** The three form steps that save something expensive. */
export const WIZARD_SAVE_LIMIT = 100;

/** The payment step, which mints a Stripe session per press. */
export const WIZARD_CARD_LIMIT = 30;

export const WIZARD_RATE_WINDOW = 60 * 60;

/** One key shape, so two routes can never share a counter by accident. */
export const wizardRateKey = (step: string, memberId: string): string => `wizard-${step}:${memberId}`;
