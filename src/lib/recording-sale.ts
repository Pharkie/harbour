// Selling an event's recording: the offer's shape, its default prices and the
// one rule for which price a buyer pays. Pure (no db/env imports) so the admin
// bundle, the public page and the service read the same rule.
//
// 🛑 A BOUGHT RECORDING IS NOT A PLACE. It opens the "People who booked"
// recordings (lib/recordings.ts) and nothing else: no joining link, no
// attendance, no CPD, no reminder, no capacity (services/event-recording-sales.ts).

/** What "Sell this recording" sets, in pennies. Staff change them afterwards. */
export const DEFAULT_RECORDING_PRICE_PENNIES = 1000;
export const DEFAULT_RECORDING_MEMBER_PRICE_PENNIES = 500;

/** The most a recording may be priced at: a typo guard, not a policy. */
export const MAX_RECORDING_PRICE_PENNIES = 50000;

/** Stripe's smallest charge: a price above £0 is at least this. */
export const MIN_RECORDING_CHARGE_PENNIES = 30;

export type RecordingOffer = { pricePennies: number; memberPricePennies: number };

/** What this buyer pays: the member price for a current member, else the
 *  standard one. A member price above the standard one is never charged. */
export const recordingPriceFor = (offer: RecordingOffer, isMember: boolean): number =>
  isMember ? Math.min(offer.memberPricePennies, offer.pricePennies) : offer.pricePennies;
