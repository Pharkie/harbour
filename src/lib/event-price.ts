import { londonDayKey, pounds } from "./format.js";
import { saleOver } from "./event-tiers.js";

// What an event costs THIS reader — one answer, for every surface that quotes one.
//
// 🛑 THE CARD AND THE BAR ASK THE SAME FUNCTION. The homepage card and the
// booking bar are one click apart and must quote the same price. The event's
// two stored headline columns cannot do it: `deriveFromTiers` keeps a
// concession OUT of the public headline deliberately, so a £45 student rate is
// never quoted as the £95 standard one (services/events.ts), and two numbers
// cannot say "£18, or £9 if you're a student". So the card gets the tiers as
// well, and both call this file: the card says "From £9" exactly when the bar
// does.
//
// 🛑 IT LIVES IN `lib/`, not in the events service, because EventBooking.tsx is
// a client island and must not import `src/services/**` — the standing rule
// written out over event-tiers.ts and event-money.ts.

/** The fields a rate needs in order to be quoted. `TicketTier` satisfies it.
 *  `concession` is optional: an absent flag means the same as `false`, an
 *  ordinary public rate. */
export type PricedTier = { pricePennies: number; audience: "public" | "members"; concession?: boolean; studentMembersOnly?: boolean; onSaleUntil?: string | null };

/** One rate as a reader sees it. A ticket priced at nothing is "Free", never
 *  "£0" — a bare zero beside real prices reads as a number somebody forgot. */
export const ticketPrice = (pennies: number): string => (pennies <= 0 ? "Free" : pounds(pennies));

/**
 * The tiers THIS reader can actually book.
 *
 * A members' tier needs a current membership, and a member with members' tiers
 * books those — the public rows still show, greyed, so the discount is visible
 * (and the reverse for a visitor). "Current member", not "has an account": a
 * former member quoted the members' rate is charged the public one at the door.
 *
 * 🛑 A CONCESSION IS ABOUT MEANS, NOT MEMBERSHIP, so a member may book one, as
 * `event-tiers.ts` says ("`concession` does not restrict who may book").
 * Striking it out for a member would show a student member the cheapest rate
 * they are entitled to, priced, and refuse it.
 *
 * 🛑 THE PLAIN PUBLIC RATE IS STILL NOT THEIRS. A member of an event with a
 * members' rate books that rather than the standard one, which is what stops
 * the discount being optional. Three cases: a members' tier needs a current
 * membership; a concession is open to anybody; an ordinary public tier is
 * closed to a member who has a rate of their own.
 *
 * 🛑 A STUDENT MEMBERS' RATE NEEDS BOTH: a current membership on a training
 * tier (`isStudentMember`, from `hasCurrentStudentMembership`). It is a
 * members' rate in every other way, so it is "a rate of their own" only to a
 * member who may book it: a member on any other tier, where the event's only
 * members' rate is the student one, books the public rate. And it is the
 * student member's ONLY members' rate where the event has one :
 * the first place is at the most specific rate they qualify for), so they are
 * not offered the general members' rate beside it. Once per event covers both:
 * `isMember` is false for a reader who already holds either.
 *
 * 🛑 A STUDENT RATE WITH NO PLACES LEFT (`noPlaces`) STOPS BEING THEIR RATE,
 * and the general members' rate stays shut to them: so they book the public
 * rate, as a member's second place does. Without this a full student rate
 * would leave a student member nothing at all. Asked of student rates only:
 * a member whose own rate is full waits for a place, as before.
 */
export function bookableBy<T extends PricedTier>(
  tiers: readonly T[],
  isMember: boolean,
  today: string = londonDayKey(new Date()),
  isStudentMember = false,
  noPlaces: (t: T) => boolean = () => false,
): (t: T) => boolean {
  // 🛑 A TYPE WHOSE SALE HAS ENDED IS NOBODY'S, and it is out of the question
  // below as well as the answer. "Member early bird" ending must not leave a
  // member facing a closed public rate with no members' rate of their own: once
  // it has gone, the event prices members as if it never had one, so the rate
  // that is left is theirs to book.
  const live = tiers.filter((t) => !saleOver(t, today));
  // The most specific members' rate a member qualifies for is theirs: a
  // student member books the student members' rate where the event has one
  // still on sale, and the general members' rate only where it has none.
  const studentRateLive = isStudentMember && live.some((t) => t.audience === "members" && t.studentMembersOnly);
  const membersRateFor = (t: PricedTier) => t.audience === "members" && isMember && (t.studentMembersOnly ? isStudentMember : !studentRateLive);
  const hasMemberTiers = live.some((t) => membersRateFor(t) && !(t.studentMembersOnly && noPlaces(t)));
  return (t) => {
    if (saleOver(t, today)) return false;
    if (t.audience === "members") return membersRateFor(t);
    if (t.concession) return true;
    return !(isMember && hasMemberTiers);
  };
}

/** The same question asked of a whole list. */
export function bookableTiers<T extends PricedTier>(tiers: readonly T[], isMember: boolean, today?: string, isStudentMember = false): T[] {
  return tiers.filter(bookableBy(tiers, isMember, today, isStudentMember));
}

/**
 * The rates a reader's HEADLINE is quoted from — which is not the same set as
 * the rates they may book.
 *
 * 🛑 A CONCESSION IS BOOKABLE BY A MEMBER AND IS NOT THEIR PRICE. `bookableBy`
 * opens the student and unwaged rows to everybody, and the booking form offers
 * them; the quoted price stays the member's own. Quoting the concession would
 * put "From £9" on the homepage card where "£12 member rate" belongs, which
 * reads as the MEMBER price having dropped, and advertises a hardship rate at
 * that. A reduced rate is there to be chosen by whoever needs it, never sold
 * to everyone as the going price.
 *
 * A visitor's headline still includes concessions: there is no members' price
 * of theirs to be confused with, and "From £9" is the honest cheapest way in.
 *
 * 🛑 THE FALLBACK IS NOT DECORATION. An event whose only public rate IS a
 * concession would otherwise leave a member with nothing quotable, and
 * `viewerPriceLine` renders an empty set as "Members only" — which would be a
 * flat lie about an event open to all. Where the filter empties the set, the
 * bookable set is the answer.
 */
function quotedTiers<T extends PricedTier>(tiers: readonly T[], isMember: boolean, today?: string, isStudentMember = false): T[] {
  const bookable = bookableTiers(tiers, isMember, today, isStudentMember);
  if (!isMember) return bookable;
  const withoutConcessions = bookable.filter((t) => !t.concession);
  return withoutConcessions.length > 0 ? withoutConcessions : bookable;
}

export type ViewerPrice = {
  /** The rates this reader's price is QUOTED from, ascending. Empty = nothing
   *  is. 🛑 Not everything they may book: a member may book a concession and is
   *  not quoted one — see `quotedTiers`. Ask `bookableTiers` for the form. */
  pricesPennies: number[];
  /** The cheapest and dearest of them; null when there are none. */
  cheapestPennies: number | null;
  dearestPennies: number | null;
  /** One rate, so it can be stated rather than hedged. False for a spread. */
  oneRate: boolean;
  /** These are the members' own rates — true only when the reader is a member
   *  AND the event prices members separately. A member booking an event with no
   *  members' tier pays the public rate, and calling that "the member rate"
   *  would be a discount nobody is getting.
   *
   *  🛑 IT STAYS TRUE THOUGH A MEMBER MAY BOOK A CONCESSION, because
   *  `quotedTiers` has already taken the concession OUT of what is quoted. The
   *  line beside this flag is the member's own rate, so the label is honest.
   *  "Every bookable rate is a members' rate" instead would withdraw the
   *  account chip on every event with a student ticket. */
  memberRate: boolean;
  /** "Free" · "£18" · "From £9" · "From free". Empty when nothing is bookable:
   *  each caller has its own word for that and there is no honest shared one. */
  line: string;
};

/**
 * The cheapest rate a reader is QUOTED, and the line that states it.
 *
 * 🛑 "QUOTED", NOT "BOOKABLE": a member may book a concession and is not
 * quoted one. `quotedTiers` is where that difference lives; this function is
 * the arithmetic over whatever it returns. The booking form asks `bookableBy`
 * and offers more rows than this quotes, which is the point: the concession is
 * a choice, not the advertised price.
 *
 * "From" only where the rates actually differ — a single-rate event says its
 * price. "From free" rather than "From Free" for a free tier sitting under paid
 * ones: sentence case, because it is the tail of a phrase and not a price.
 */
export function viewerPrice(tiers: readonly PricedTier[], isMember: boolean, today: string = londonDayKey(new Date()), isStudentMember = false): ViewerPrice {
  const prices = quotedTiers(tiers, isMember, today, isStudentMember)
    .map((t) => t.pricePennies)
    .sort((a, b) => a - b);
  const cheapest = prices[0] ?? null;
  const dearest = prices.length > 0 ? prices[prices.length - 1]! : null;
  const oneRate = cheapest != null && cheapest === dearest;
  return {
    pricesPennies: prices,
    cheapestPennies: cheapest,
    dearestPennies: dearest,
    oneRate,
    memberRate: isMember && prices.length > 0 && tiers.some((t) => t.audience === "members" && !saleOver(t, today) && (!t.studentMembersOnly || isStudentMember)),
    line: cheapest == null ? "" : oneRate ? ticketPrice(cheapest) : `From ${cheapest === 0 ? "free" : pounds(cheapest)}`,
  };
}

/**
 * The price on a listing's own button, for THIS reader — the homepage card and
 * anything else quoting an event it is not the page for.
 *
 * Says more than the bar does because it stands alone: the bar sits above a
 * list of tier rows that name each audience, while a card has one line to say
 * both what it costs and whose price that is.
 */
export function viewerPriceLine(e: { tiers: readonly PricedTier[]; bookingOpen: boolean }, isMember: boolean): string {
  // NO price set at all is not a price of zero: an event not yet priced reads
  // "Pricing TBA", never "Free".
  if (!e.bookingOpen) return "Pricing TBA";
  const p = viewerPrice(e.tiers, isMember);
  // Tiers exist, none of them this reader's: a members-only event seen by a
  // visitor. Never "Free" to somebody who cannot book at all.
  if (p.cheapestPennies == null) return e.tiers.length > 0 ? "Members only" : "Pricing TBA";
  if (!p.memberRate) return p.line;
  if (!p.oneRate) return `${p.line} for members`;
  return p.cheapestPennies === 0 ? "Free for members" : `${p.line} member rate`;
}

/**
 * A members' event, as a reader who is not a member meets it on a listing:
 * every rate it sells is a members' rate. The test `deriveFromTiers` stores as
 * `member_only` (services/events.ts), asked of the tiers the listing already
 * carries. A member is not told: the event is theirs to book.
 */
export function membersOnlyTo(tiers: readonly PricedTier[], isMember: boolean): boolean {
  return !isMember && tiers.length > 0 && tiers.every((t) => t.audience === "members");
}
