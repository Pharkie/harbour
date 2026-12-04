/**
 * What a person is told when Stripe was asked to start a payment and would not.
 *
 * 🛑 ONE SENTENCE, EVERY PAYMENT SCREEN. A join is pressed from `/join`, a
 * renewal from the account card and from welcome step 2b, an event place from
 * the booking panel, a gift from the donate form, the UKCP fee from
 * `/account/accreditation`, and all end in the same refusal from the same call
 * (`services/stripe.ts`, `openCheckoutSession`). Two wordings for one fact is the
 * defect `src/pages/account.astro` already carries a comment about, so the words
 * live here and the screens import them — the shared-vocabulary rule in
 * docs/conventions.md.
 *
 * 🛑 THE EVENT BOOKING SHARES THE WORDS BECAUSE IT SHARES THE OUTCOME: a refused
 * booking is RELEASED, so "nothing has been taken" is as true beside it as
 * beside a join. A refusal that kept the seat would need its own sentence.
 *
 * Client-safe and dependency-free: `src/lib/` so an island can read it —
 * `src/components/EventBooking.tsx` does, the other three being
 * server-rendered Astro.
 *
 * It is also what a press reads while Stripe has no keys: no screen explains a
 * dormant service (docs/conventions.md, "Don't engineer around the beta").
 *
 * The two clauses each earn their place (docs/copy-style.md): the reader would
 * otherwise go and check their bank, and trying again really does work — the
 * join writes nothing on a refusal, so the email is still free, and a booking
 * releases what it wrote, so the seat is still there.
 */
export const PAYMENT_COULD_NOT_START = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

/**
 * The same minute of Stripe, under the button that takes no money.
 *
 * 🛑 ITS OWN SENTENCE, BECAUSE THE MONEY CLAUSE WOULD BE NOISE. "Add a payment
 * card" charges nothing, so "nothing has been taken" answers a question nobody
 * asked and plants the idea that it might have been. What the member needs is
 * which thing failed and that trying again works.
 *
 * 🛑 IT NAMES THE THING THAT FAILED. "That couldn't be started" is a pronoun
 * for a Stripe page the member has never seen, and the office's address after
 * it points at people who can do nothing about an outage that clears itself in
 * a minute.
 *
 * Two screens, one string, for `PAYMENT_COULD_NOT_START`'s reason.
 */
export const CARD_PAGE_COULD_NOT_OPEN = "The card page could not be opened. Please try again in a few minutes.";

/**
 * The card button pressed past its cap (`WIZARD_CARD_LIMIT` in
 * lib/wizard-rate-limits.ts). The window is a fixed hour from the first press
 * in it, so "in an hour" is always enough and "a few minutes" may not be. The
 * number is not quoted: it is a cap on a runaway client, not a fix.
 */
export const CARD_PAGE_LIMITED = "The card page can’t be opened again yet. Please try again in an hour.";

/**
 * Where a card would be asked for before launch: the committee beta runs a test
 * key, and a card added there could never be charged (`cardsOpenAtLaunch`,
 * services/stripe-client.ts). Said in place of the card button on every screen
 * that has one, and the routes behind them refuse the same.
 */
export const CARDS_OPEN_AT_LAUNCH = "Preview: once the new site launches, we’ll ask you to add a payment card here.";
