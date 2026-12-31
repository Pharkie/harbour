import { type ReactNode, useEffect, useRef, useState } from "react";

import { isFull, typeBooked, typePlacesLeft } from "../lib/event-capacity";
import { bookableBy, ticketPrice, viewerPrice } from "../lib/event-price";
import { saleOver } from "../lib/event-tiers";
import { placeFor } from "../lib/event-waiting-list";
import { londonDayKey } from "../lib/format";
import { giftAidDetailsMissing, type GiftAidAsk } from "../lib/gift-aid";
import { memberGateAction, memberGateHref } from "../lib/member-gate";
import { PAYMENT_COULD_NOT_START } from "../lib/payment-refusal";
import { DIETARY_MAX } from "../lib/dietary";
import { asksDeclaration } from "../lib/ticket-audience";
import { ORG_SHORT_NAME } from "../lib/org";
import { DonationChoice, type DonationChoiceValue } from "./DonationChoice";
import { WaitingListOffer } from "./WaitingListOffer";

// Event booking: ticket-tier selection and the Book action. Free tickets
// confirm immediately; paid tickets go to Stripe Checkout. Members book
// against their account; signed-out attendees give a name and email.

export type Tier = {
  /** The type's id, the key of `bookedByType`. The public page sends none. */
  id?: string;
  label: string;
  pricePennies: number;
  audience: "public" | "members";
  eligibility: string | null;
  concession?: boolean;
  /** For the Society's student members only (lib/ticket-audience.ts). */
  studentMembersOnly?: boolean;
  maxPlaces?: number | null;
  /** The type's last day on sale, resolved by the server; null = no end. */
  onSaleUntil?: string | null;
};

// The formatter lives in lib/event-price.ts beside the rule that decides WHICH
// pennies to show, so the two cannot drift apart.
const money = ticketPrice;

// Module scope, not inside the component: the no-JS path arrives with the reason
// in the query string and has to translate it while state is being initialised,
// which happens before anything declared in the body. Rendering the raw code —
// a panel reading "members_only" — is what this avoids.
const REASONS: Record<string, string> = {
  // 🛑 NOT "please sign in": this refusal reaches a signed-in former member as
  // often as a visitor. The panel below says which of the two applies; this
  // string is the no-JS path's, and has to be true for both.
  members_only: "This event is for members.",
  student_members_only: `This rate is for ${ORG_SHORT_NAME} student members.`,
  needs_declaration: "Please confirm you’re eligible for this rate.",
  need_contact: "Add your email so we can confirm your place.",
  bad_email: "Check your email address.",
  past: "Booking for this event has closed.",
  bad_ticket: "Choose a ticket type first.",
  already_booked: "You already have a place at this event.",
  not_found: "Sorry, this event is no longer available.",
  full: "Sorry, this event is fully booked.",
  type_full: "Sorry, that ticket type has no places left.",
  sale_ended: "Sorry, that ticket type is no longer available.",
  booking_closed: "Booking hasn’t opened yet for this event.",
  // 🛑 THE SAME SENTENCE AS /join, AND THE SAME FACT (src/lib/payment-refusal.ts):
  // a booking Stripe will not take is RELEASED rather than held, so nothing is
  // written, nothing taken, come back in a few minutes.
  payment_unavailable: PAYMENT_COULD_NOT_START,
  cancelled: "This event has been cancelled.",
  donations_off: "This event isn’t taking donations.",
  bad_donation: "Please check the donation amount.",
  // Signed-out only: the per-connection cap in api/events/[id]/book.ts skips a
  // signed-in booker, so signing in is a true way past it.
  rate_limited: "Sorry, we’ve had too many bookings from this connection in the last hour. Please try again later, or sign in to book.",
};
/** A reason code from the API or the ?book= flag → what a person reads. An
 *  unknown code must never render as itself. */
const reasonText = (code: string | null | undefined): string | null =>
  code ? (REASONS[code] ?? "We couldn’t complete the booking.") : null;

/** What Tab can land on inside the open sheet, in document order. A radio
 *  group is ONE stop (the checked radio), as the browser walks it, and a
 *  disabled control or a hidden input is none. */
const TAB_STOP = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
function tabStops(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(TAB_STOP)].filter((el) => !(el instanceof HTMLInputElement && el.type === "radio" && !el.checked) && !el.closest("[hidden], .hidden"));
}

/**
 * Access or communication needs (§85): ONE plain text box, always visible. No
 * tick first: that would make somebody declare a need before they could
 * describe it. Non-empty text is what counts, here and on the server
 * (api/events/[id]/book.ts).
 *
 * Module scope, not declared inside the panel: a component declared in that body
 * would be a new type every render, so React would remount it and take the text
 * somebody was in the middle of typing with it.
 */
function AccessField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="mt-2.5">
      <label htmlFor={id} className="field-label block">
        Access or communication needs
      </label>
      <textarea
        id={id}
        name="accessNeeds"
        form="event-booking"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        placeholder="e.g. Step-free access. Hearing loop. Large print handouts."
        className="field mt-1 w-full py-2 text-caption"
      />
    </div>
  );
}

/** Dietary notes, on a catered event that asks (lib/dietary.ts). The same
 *  shape as the access field: one optional box, no tick. */
function DietaryField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="mt-2.5">
      <label htmlFor={id} className="field-label block">
        Dietary notes
      </label>
      <textarea
        id={id}
        name="dietaryRequirements"
        form="event-booking"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        maxLength={DIETARY_MAX}
        placeholder="e.g. Vegetarian. No nuts."
        className="field mt-1 w-full py-2 text-caption"
      />
    </div>
  );
}

export default function EventBooking({
  eventId,
  tiers,
  isPast,
  cancelled = false,
  memberOnly,
  signedIn,
  isMember,
  isStudentMember = false,
  inPerson = true,
  memberRateUsed = false,
  freePlace,
  memberName,
  memberEmail,
  bookingOpen = true,
  signInNext = "/events",
  donationsEnabled = false,
  refund = { line: "Bookings are non-refundable.", askToCancel: false },
  refundContactHref = "/contact",
  giftAidAvailable = false,
  giftAidAsk = "name-and-address",
  capacity = null,
  booked = 0,
  bookedByType = {},
  nudges = [],
  slug,
  initialBooked = false,
  initialError = null,
  alreadyBooked = 0,
  alreadyBookedOn = null,
  remindsAttendees = false,
  memberAccessNeeds = null,
  asksDietary = false,
  contactHref = "/contact",
  memberDietary = null,
  onWaitingList = false,
  waitlistOutcome = null,
}: {
  eventId: string;
  tiers: Tier[];
  /** The event's refund policy in a sentence (lib/event-refund.ts
   *  `refundPanel`), worked out on the server so the date and "now" agree.
   *  `askToCancel`: a reader who could not cancel from an account (signed
   *  out) is also given the way to ask. */
  refund?: { line: string; askToCancel: boolean };
  /** The contact page, events topic chosen (lib/event-refund.ts). */
  refundContactHref?: string;
  isPast: boolean;
  /** The event was called off — booking is closed, but say WHY rather than
   *  mislabelling it as passed. */
  cancelled?: boolean;
  memberOnly: boolean;
  /** Has an ACCOUNT. Decides whether we ask for a name and email, and nothing
   *  about entitlement — see `isMember`. */
  signedIn: boolean;
  /** Holds a paid-up membership TODAY (`isCurrentMember`, resolved server-side).
   *  🛑 Not the same as `signedIn`: a former member has a login and is offered
   *  the public rate, not the member one. Price follows membership, not a
   *  session and not a staff role. */
  isMember: boolean;
  /** A current member on a training tier (`isCurrentStudentMember`), who may
   *  book a student members' rate. Resolved server-side, as `isMember` is. */
  isStudentMember?: boolean;
  /** Not an online event, so there is a door to ask for proof at. */
  inPerson?: boolean;
  /** A member who already holds a place at a members' rate on this event. The
   *  member rate is theirs once per event, so it is not offered again: they
   *  book as anybody else would (services/events.ts `holdsMemberRate`). */
  memberRateUsed?: boolean;
  /** One place here costs nothing: the reader is on the Executive Committee and
   *  holds no place at this event yet. Resolved on the server, because whether
   *  the comp is still going spare depends on what they already booked and on
   *  the event's CATEGORY: the committee-ticket setting (`lib/event-comp.ts`)
   *  can leave conferences out, and does by default. False there, so the ladder
   *  shows the price and says nothing else. */
  freePlace: boolean;
  memberName?: string;
  memberEmail?: string;
  bookingOpen?: boolean;
  signInNext?: string;
  /** This event invites an optional donation (events.donations_enabled). */
  donationsEnabled?: boolean;
  /** The charity has an HMRC reference on file, so Gift Aid can be offered. With
   *  none set, no declaration is collected anywhere — see services/gift-aid.ts. */
  giftAidAvailable?: boolean;
  /** What ticking Gift Aid asks for (services/gift-aid.ts `giftAidAskFor`). A
   *  guest's name is the booking's own name field, made required by the tick;
   *  the address is asked beside the tick. */
  giftAidAsk?: GiftAidAsk;
  /** Places on the event, and how many are taken: enough to show "No places
   *  available." before someone fills the form in. The page hands over
   *  `placesForPublicPanel`, not the real pair, because these are printed into
   *  the page source. */
  capacity?: number | null;
  booked?: number;
  /** Places taken per ticket type, by the type's id, for a type's own "At most N
   *  places". The public page sends none: it hands over each type's `maxPlaces`
   *  as `typeLimitForPublicPanel` already worked out, so the real counts stay
   *  off the page. */
  bookedByType?: Record<string, number>;
  /** The lines that encourage a booking, most compelling first, at most
   *  `MOST_NUDGES` (lib/event-nudges.ts). Decided on the server, so the count
   *  behind a line that is not shown never reaches the page. */
  nudges?: string[];
  /** The event's slug, posted as a hidden field so the no-JS redirect can land
   *  back on this page — the endpoint is keyed by id and doesn't know it. */
  slug: string;
  /** Read off ?booked=1 / ?book=<reason> by the page, so a browser with
   *  JavaScript off sees the same confirmation and the same errors the island
   *  shows. One rendering, two ways in. */
  initialBooked?: boolean;
  initialError?: string | null;
  /** Places this viewer already holds, and when they first booked. The panel
   *  LEADS with this rather than warning at the point of pressing: a person who
   *  is told before they act cannot book by accident, and a second booking is
   *  legitimate — they may be bringing someone. */
  alreadyBooked?: number;
  alreadyBookedOn?: string | null;
  /** Does this event have an attend reminder scheduled? The joining details go
   *  out in that reminder, the day before, so the panel may only promise them
   *  when the event has one. */
  remindsAttendees?: boolean;
  /** This member's access and communication needs, from their own record, so
   *  the box starts filled in: they have already told us (§85). Their record is
   *  the one source: the attendee list reads it and never edits it (§84). The
   *  page reads it with `getOwnAccessNeeds`; null means the member has told us
   *  nothing, and the box starts empty. */
  memberAccessNeeds?: string | null;
  /** The event is catered and asks each place for dietary notes. */
  asksDietary?: boolean;
  /** Where "contact us" goes from the catering lines: the event's own
   *  enquiry form when it has one, else the contact page's events topic. */
  contactHref?: string;
  /** What this member said at their latest earlier booking, to start the box. */
  memberDietary?: string | null;
  /** A full event's waiting list (WaitingListOffer.tsx): whether this
   *  signed-in reader is on it, and the no-JS answer off `?notify=`. */
  onWaitingList?: boolean;
  waitlistOutcome?: string | null;
}) {
  // London's day, once per render: whether an early rate has ended is a
  // question about calendar days (lib/event-tiers.ts `saleOver`).
  const today = londonDayKey(new Date());
  // What they may book at: a member's own rates, unless they have had the
  // member rate at this event already. Being a member still opens a members'
  // event (`lockedOut` below).
  //
  // Which tiers that makes bookable is `bookableBy` (lib/event-price.ts), in
  // lib/ because the homepage card has to reach the same verdict about the same
  // event. 🛑 The panel keeps no copy of the rule: ask `eligible`.
  const memberRate = isMember && !memberRateUsed;
  // A type at its own "At most N places" is shown and cannot be chosen, the way
  // a rate the reader is not entitled to is. Only a type WITH a limit is ever
  // "full" here: a type without one runs out when the event does, and that is
  // the whole-panel "No places available." below, not a greyed row.
  const typeLeft = (t: { label: string; id?: string; maxPlaces?: number | null }) => typePlacesLeft(t, typeBooked(bookedByType, t), { capacity, booked });
  const typeFull = (t: Tier) => t.maxPlaces != null && typeLeft(t) === 0;
  // A student rate with no places left opens the public rate to a student
  // member (`bookableBy`), as the server decides too.
  const eligible = bookableBy(tiers, memberRate, today, isStudentMember, typeFull);
  const bookable = (t: Tier) => eligible(t) && !typeFull(t);
  // 🛑 A MEMBER LANDS ON THEIR OWN RATE, NOT MERELY ON THE FIRST ROW THEY MAY
  // BOOK. Concessions are bookable by members, so the first eligible row is
  // whatever the ORGANISER put at the top: "Student / unwaged" above "Member"
  // would preselect the concession and quietly put a member on a ticket meant
  // for hardship. The member's own rate is the default; the concession is there
  // to be CHOSEN.
  const ownRate = tiers.findIndex((t) => t.audience === "members" && bookable(t));
  const firstEligible = Math.max(0, ownRate >= 0 ? ownRate : tiers.findIndex(bookable));
  const [sel, setSel] = useState(firstEligible);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(reasonText(initialError));
  const [done, setDone] = useState<null | { free: boolean }>(initialBooked ? { free: true } : null);
  // An optional gift added to the booking. Free text in pounds, because a preset
  // grid next to a ticket price reads as a second thing to buy; blank is the
  // default and costs nothing to leave alone.
  const [gift, setGift] = useState<DonationChoiceValue>({ pennies: 0, giftAid: false, declarant: { name: "", address: "", postcode: "" }, invalid: false });
  // A guest declaring Gift Aid declares under the name they book in, so the tick
  // makes that field required.
  const giftAidNeedsName = !signedIn && giftAidAsk === "name-and-address" && gift.giftAid;
  // The booker's own access needs. Starts filled in for a member who has told
  // us already: they should not have to type it again for every event.
  const [needs, setNeeds] = useState(memberAccessNeeds ?? "");
  const [dietary, setDietary] = useState(memberDietary ?? "");
  // The declared rate's tick. Asked only of a declared rate, and cleared when
  // the reader moves to another: a tick is about the rate it was given for.
  const [declared, setDeclared] = useState(false);

  const tier: Tier = tiers[sel] ?? { label: "Standard", pricePennies: 0, eligibility: null, audience: "public" };
  const lockedOut = memberOnly && !isMember;
  const shut = isPast || cancelled; // no more bookings, either way
  const closed = (!bookingOpen || tiers.length === 0) && !shut;
  // Places left, and whether there are any, come from lib/event-capacity.ts,
  // which the homepage card and the /events row ask too.
  //
  // The two guards stay here, because they are not about the room: an event in
  // the past or with no tiers on sale is not "sold out", it is over or not open.
  // Every type at its own limit is the room full too, whatever the total says.
  const soldOut = (isFull({ capacity, booked }) || (tiers.length > 0 && tiers.every(typeFull))) && !shut && !closed;
  // Nothing THIS reader may choose, though the event is on sale: their rates
  // are at their limits while another's still has room, or the only rates open
  // to them were early rates, now ended. The list stays, so they can see which,
  // and the form goes, as it does for a full event.
  const nothingToBook = !soldOut && !lockedOut && tiers.length > 0 && !tiers.some(bookable);
  // "Email me if a place comes up", where no type THIS reader may book has a place: the room
  // full, or only their own rates at their limits (lib/event-waiting-list.ts,
  // the rule the join and the "a place is available" email ask too).
  const waitingListOffered = !lockedOut && !shut && !closed && placeFor(tiers, memberRate, (t) => typeBooked(bookedByType, t), { capacity, booked }, today) === "full";
  // The lines encouraging a booking, only while THIS reader can book: the
  // panel's line and the phone bar's first one ask the same question.
  const showNudges = nudges.length > 0 && !closed && !shut && !lockedOut && !soldOut && !nothingToBook;
  // What the note under the Book button may honestly say. Empty means it doesn't
  // render: a past event has nothing to add, and an empty reassurance is worse
  // than none.
  const noteUnderButton = cancelled
    ? "This event will no longer take place. Anyone who booked has been emailed."
    : isPast
      // A past event's recordings are listed on the page (events/[slug].astro),
      // filtered server-side to what this reader may watch, so the panel says
      // nothing about them.
      ? ""
      : tier.pricePennies === 0
        // A confirmation email goes out on every booking (services/payment-emails.ts).
        // This line is about the day-before mail, the attend reminder an organiser
        // can switch off, so it is said only where the event has one.
        ? remindsAttendees
          ? "Free to attend. The joining details are emailed the day before."
          : "Free to attend."
        // A free ticket has nothing to refund. No "secure card payment" line:
        // docs/copy-style.md bans reassurance under a button, while the refund
        // policy is a caveat on the act and changes what the reader does next.
        : refund.line;
  // A committee member's place is free, once per event (services/events.ts
  // bookEvent), so a second booking is paid for. `freePlace` is the server's
  // answer to the same question `bookEvent` asks, from the same rule.
  const ticketsPennies = freePlace ? 0 : tier.pricePennies;
  // Pennies from what they typed; NaN and negatives collapse to nothing.
  const donationPennies = gift.pennies;
  const donationBad = gift.invalid;
  // The event has to ask, and there has to be a booking to attach the gift to.
  const canDonate = !!donationsEnabled && !shut && !closed && !lockedOut;
  const totalPennies = ticketsPennies + donationPennies;

  // ── The phone bottom sheet ────────────────────────────────────────────────
  // On a phone the panel sits below the whole description and is too tall to fit
  // on one screen with the title and date, so the CTA leaves the flow. This is
  // the FilterSheet pattern (`components/site/FilterSheet.astro`): the primary
  // belongs "under the thumb rather than at the end of a scroll".
  //
  // Progressive enhancement, and the direction matters. The server renders the
  // in-flow form, and JS *opts in* to sheet mode after hydration, so with
  // JavaScript off the island never mounts, `mounted` stays false, and the panel
  // is the in-flow form the no-JS spec asserts against. 🛑 Not a
  // `<noscript><style>`: the production CSP drops it (see the note in
  // `tests/e2e/event-booking-no-js.spec.ts`).
  //
  // There is ONE form. The sheet MOVES the panel rather than rendering a second
  // copy: the tier radios live outside the <form> and reach it by `form=`
  // attribute, so a duplicate would put two `name="ticketLabel"` sets in the
  // document and break both the no-JS post and its spec.
  const [mounted, setMounted] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const barRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => setMounted(true), []);

  // A free booking replaces the form, and the button that had the focus goes
  // with it, so focus would fall to the top of the page with nothing said. It
  // moves to the confirmation instead, which a screen reader then reads. Only
  // after a press here: the no-JS arrival (?booked=1) is a fresh page.
  const doneRef = useRef<HTMLDivElement>(null);
  const focusDone = useRef(false);
  useEffect(() => {
    if (!done || !focusDone.current) return;
    focusDone.current = false;
    doneRef.current?.focus();
  }, [done]);

  // Only where there is something to press. Sold out, not yet open, members-only
  // and past events all render their own explanation and no booking form, and a
  // bar over a page that cannot be booked is a false promise. `initialBooked` is
  // the arrival from the no-JS redirect (?booked=1) — that confirmation has to
  // be IN the page, not behind a closed sheet nobody knows to open.
  const bookableSurface = !closed && !lockedOut && !soldOut && !nothingToBook && !shut;
  // `!done || sheetOpen` keeps the sheet up to show "Booked" to someone who
  // booked inside it; closing it drops the panel back into the flow with the
  // same confirmation, so the message is never lost either way.
  const sheetMode = mounted && bookableSurface && !initialBooked && (!done || sheetOpen);

  // Focusing the bar here would silently do nothing: the bar is unmounted while
  // the sheet is open, so `barRef.current` is null at the moment of closing and
  // focus would be left on <body> — someone closing the sheet with Escape would
  // land back at the top of the document. Flag it, and focus once React has put
  // the bar back. Once they have booked there is no bar to go back to: the
  // confirmation drops into the page, and focus goes with it.
  const returnFocusToBar = useRef(false);
  const closeSheet = () => {
    returnFocusToBar.current = true;
    setSheetOpen(false);
  };
  // "contact us" under the catering boxes, when it points at the event's own
  // enquiry form on this page: close the phone's sheet first (the form sits
  // behind it), then open the form and bring it into view, focus on it.
  const goToContact = (e: { preventDefault: () => void }) => {
    if (!contactHref.startsWith("#")) return;
    e.preventDefault();
    setSheetOpen(false);
    setTimeout(() => {
      const target = document.getElementById(contactHref.slice(1));
      if (!target) return;
      target.querySelector("details")?.setAttribute("open", "");
      target.scrollIntoView({ block: "start" });
      target.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      history.replaceState(null, "", contactHref);
    }, 60);
  };
  useEffect(() => {
    if (sheetOpen || !returnFocusToBar.current) return;
    returnFocusToBar.current = false;
    (barRef.current ?? doneRef.current)?.focus();
  }, [sheetOpen]);

  // Esc closes the drawer — the global rule in docs/keyboard.md. Bound only
  // while open so it can't swallow Escape from the search boxes elsewhere.
  //
  // 🛑 AND TAB STAYS IN IT. The open sheet is `aria-modal`, which promises a
  // screen reader the page behind is out of reach; without this a keyboard or
  // switch user tabs off the end of the sheet into links hidden under the
  // backdrop. Tab with nothing after it in the sheet wraps to ✕, Shift+Tab
  // with nothing before it wraps to the last control, and focus found outside
  // the sheet is brought back to ✕. "Nothing after it", not "on the last
  // control": the "Booked" confirmation holds the focus without being a stop.
  useEffect(() => {
    if (!sheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSheet();
      if (e.key !== "Tab") return;
      const stops = tabStops(panelRef.current);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      const at = document.activeElement as HTMLElement | null;
      const i = at ? stops.indexOf(at) : -1;
      // Is there a stop on the side Tab is heading? Asked by position in the
      // list for a stop, and of the document only for focus that is not one.
      const ahead = (): boolean =>
        i >= 0
          ? e.shiftKey ? i > 0 : i < stops.length - 1
          : stops.some((s) => at!.compareDocumentPosition(s) & (e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING));
      const target = !at || !panelRef.current?.contains(at) ? first : ahead() ? null : e.shiftKey ? last : first;
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheetOpen]);

  // Focus lands in the sheet when it opens, and the page underneath stops
  // scrolling — without the lock, a flick on the backdrop scrolls the article
  // behind the sheet, which reads as the sheet having come unstuck.
  useEffect(() => {
    if (!sheetOpen) return;
    closeRef.current?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [sheetOpen]);

  // What the bar says. The cheapest rate this viewer can actually book, so a
  // signed-out visitor is never quoted the members' price. "From" only where the
  // rates differ — a single-rate event just states it. Computed in
  // lib/event-price.ts, because the homepage card quotes the same event. A
  // committee member's free place is free whichever rate it is booked at, so the
  // bar says so.
  const viewer = viewerPrice(tiers, memberRate, today, isStudentMember);
  const cheapest = freePlace ? 0 : (viewer.cheapestPennies ?? 0);
  const barPrice = freePlace ? money(0) : viewer.line || money(0);
  const barLabel = cheapest === 0 ? "Register" : "Book";

  const book = async () => {
    setError(null);
    if (!signedIn && !email.trim()) {
      setError(REASONS.need_contact!);
      return;
    }
    if (asksDeclaration(tier) && !declared) {
      setError(REASONS.needs_declaration!);
      return;
    }
    setBusy(true);
    try {
      // Campaign attribution: if we arrived from a tracked email link (?cref=),
      // pass it so the booking is credited to that campaign.
      const cref = new URLSearchParams(window.location.search).get("cref") ?? undefined;
      const r = await fetch(`/api/events/${eventId}/book`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticketLabel: tier.label,
          attendeeName: signedIn ? memberName : name,
          attendeeEmail: signedIn ? memberEmail : email,
          cref,
          // Non-empty text IS the disclosure; there is no tick.
          ...(needs.trim() ? { accessNeeds: needs.trim() } : {}),
          ...(asksDeclaration(tier) ? { eligibilityDeclared: declared } : {}),
          ...(asksDietary && dietary.trim() ? { dietaryRequirements: dietary.trim() } : {}),
          ...(canDonate && donationPennies > 0
            ? {
                donationPennies,
                giftAid: gift.giftAid,
                ...(gift.giftAid && giftAidAsk !== "nothing" ? { giftAidAddress: gift.declarant.address, giftAidPostcode: gift.declarant.postcode } : {}),
              }
            : {}),
        }),
      });
      const d = (await r.json()) as { ok: boolean; free?: boolean; reason?: string; checkoutUrl?: string };
      // A Gift Aid refusal names only what this booker was asked for.
      if (!d.ok) setError(d.reason === "gift_aid_incomplete" ? giftAidDetailsMissing(giftAidAsk) : reasonText(d.reason));
      // A paid ticket goes straight to Stripe Checkout.
      else if (d.checkoutUrl) window.location.href = d.checkoutUrl;
      else {
        focusDone.current = true;
        setDone({ free: !!d.free });
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  // A plain function, NOT a component: a component declared in this body would
  // be a new type on every render, so React would unmount and remount the whole
  // panel and the tier you had chosen (and the focus you were in) would go with
  // it. Called inline, this is just JSX.
  const shell = (children: ReactNode) => (
    <>
      {/* The backdrop. Below the panel, above everything else. z-[1100] on the
          panel matches FilterSheet, which needs it because Leaflet's panes run
          to 1000 — no map on this page, but two sheets at two depths is how a
          pattern quietly becomes two patterns. */}
      {sheetMode && sheetOpen && (
        <div
          className="fixed inset-0 z-[1095] bg-foreground/40 lg:hidden"
          onClick={closeSheet}
          aria-hidden="true"
        />
      )}
      <div
        id="event-booking-panel"
        ref={panelRef}
        data-event-id={eventId}
        role={sheetMode && sheetOpen ? "dialog" : undefined}
        aria-modal={sheetMode && sheetOpen ? true : undefined}
        aria-label={sheetMode && sheetOpen ? "Booking" : undefined}
        className={[
          // No box: the page's column draws the rule beside it from `lg` up
          // (ds/patterns.html, "The pages she did not draw"), and on a phone
          // the panel follows the page under the same rule, unless it is the
          // sheet, which has its own edge. The sheet is modal, over a scrim,
          // so it takes a modal's elevation, e3 (ds/space.html, Elevation).
          "bg-background lg:sticky lg:top-14",
          !sheetMode && "max-lg:border-t max-lg:border-section",
          // Every one of these is a `max-lg:` variant, so from `lg` up the
          // element is byte-for-byte the plain sticky sidebar.
          // No transition, deliberately, and FilterSheet has none either. A
          // `transition-transform` here is worse than not animating: the closed
          // sheet is `invisible`, Chrome never ticks a transition on a
          // visibility:hidden element, so the translate transition is created,
          // reports playState "running" with currentTime frozen at 0, and never
          // reaches 100% — leaving the panel sitting physically over the page
          // (invisible, but occupying it) instead of parked off-screen.
          sheetMode &&
            "max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:z-[1100] max-lg:max-h-[85dvh] max-lg:overflow-y-auto max-lg:border-t-2 max-lg:border-t-foreground max-lg:pb-[env(safe-area-inset-bottom)] max-lg:shadow-(--shadow-e3)",
          // `invisible` as well as translated: visibility:hidden takes it out of
          // the tab order and the accessibility tree, so a closed sheet can't be
          // tabbed into from the page behind it.
          sheetMode && !sheetOpen && "max-lg:invisible max-lg:translate-y-full",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {/* Sheet header — phone only, and only when it IS a sheet. A drawer you
            can only leave with Escape is a trap for anyone using a touchscreen.
            h-11/w-11 is the 44px tap target FilterSheet uses. */}
        {sheetMode && (
          <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-border bg-background px-[22px] py-3 lg:hidden">
            <span className="min-w-0 wrap-anywhere font-serif text-subhead font-semibold">Booking</span>
            <button
              type="button"
              ref={closeRef}
              onClick={closeSheet}
              className="-mr-[12px] flex h-[44px] w-[44px] shrink-0 items-center justify-center text-heading leading-none text-foreground-muted"
              aria-label="Close booking"
            >
              ✕
            </button>
          </div>
        )}
        {children}
      </div>

      {/* The pinned bar. This is the whole point: the primary is on screen from
          the moment the page loads, wherever the reader has scrolled to. */}
      {sheetMode && !sheetOpen && !done && (
        <div className="fixed inset-x-0 bottom-0 z-[1090] border-t border-foreground bg-background px-5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] lg:hidden">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-body font-semibold leading-tight">{barPrice}</div>
              {showNudges && <div className="kicker">{nudges[0]}</div>}
            </div>
            <button
              type="button"
              ref={barRef}
              onClick={() => setSheetOpen(true)}
              aria-expanded={sheetOpen}
              aria-controls="event-booking-panel"
              className="btn btn-primary shrink-0"
            >
              {barLabel}
            </button>
          </div>
        </div>
      )}

      {/* Reserves the height the fixed bar covers, so the last thing in the page
          — the footer, or "Contact the organiser" — can still be reached. Held
          while the sheet is open too, or opening it would shift the page. */}
      {sheetMode && !done && <div aria-hidden="true" className="h-24 lg:hidden" />}
    </>
  );

  if (done) {
    return shell(
      <div ref={doneRef} tabIndex={-1} role="status" className="px-[22px] py-6 outline-none">
        <div className="kicker text-good">Booked</div>
        <p className="mt-2 text-small leading-relaxed text-foreground">
          You’re booked onto this event
          {tier.pricePennies > 0 ? "" : ". See you there"}.
        </p>
        {/* Where the booking can be found, which is not the same place for
            everybody. A member can open their account this second. A guest
            who booked with a name and an address has no login, so pointing
            them at an account sends them to a sign-in they cannot use: what
            they hold is the confirmation, which goes to every booker
            (services/payment-emails.ts). The day-before line is the attend
            reminder, which an organiser can switch off, so it is said only
            where the event actually has one. */}
        <p className="mt-2 text-caption leading-relaxed text-foreground-muted">
          {signedIn ? (
            <>
              It’s in <a href="/account" className="text-primary">your account</a>.
            </>
          ) : (
            "We’ll email you a confirmation."
          )}
          {remindsAttendees && " The joining details are emailed the day before."}
        </p>
      </div>
    );
  }

  return shell(
    <>
      {/* LEADS with the existing booking rather than confirming at the point of
          pressing. A person told before they act cannot book by accident, and a
          second booking is legitimate (they may be bringing someone), so this
          is a statement and a relabelled button, not a refusal and not a dialog
          to dismiss. */}
      {alreadyBooked > 0 && !shut && !done && (
        <div className="border-b border-border bg-surface px-[22px] py-3.5">
          <div className="kicker text-good">Already booked</div>
          <p className="mt-1.5 text-caption leading-relaxed text-foreground">
            You bought {alreadyBooked === 1 ? "a ticket" : `${alreadyBooked} tickets`}
            {alreadyBookedOn ? ` on ${alreadyBookedOn}` : ""}.{bookableSurface && " Booking again adds another ticket."}
          </p>
        </div>
      )}
      <div className="px-[22px] pt-5">
        <div className="flex items-baseline justify-between gap-3">
          {/* Hidden in the sheet, where the sheet's own header already says
              "Booking" an inch above it. Only in sheet mode, and sheet mode only
              exists on a bookable event, so this is always exactly that
              duplicate — never one of the other states below. */}
          <div className={`kicker${sheetMode ? " max-lg:hidden" : ""}`}>{cancelled ? "This event is cancelled" : isPast ? "This event has passed" : closed ? "Booking not yet open" : soldOut ? "Booking" : lockedOut ? "Members’ event" : "Booking"}</div>
        </div>
        {/* 🛑 NO COUNT UNTIL PLACES ARE SHORT: a standing "34 of 150 left" tells
            the public how an event is selling. Only what is true and worth knowing
            shows (lib/event-nudges.ts), the early rate's closing day first, and
            only while this reader can book. */}
        {showNudges && (
          <p className="mt-2 text-caption text-foreground">{nudges.join(" · ")}</p>
        )}
        {soldOut ? (
          /* 🛑 "No places available", not "Sold out": the same three words as
             the homepage card, the /events row and the account card. "Sold out"
             prices a room, and half of what the Society runs is free. No count
             under it either: the number decides nothing for a reader who
             cannot book either way. */
          <div className="pb-6">
            <p className="mt-3 text-small leading-relaxed text-foreground">No places available.</p>
            {/* "Email me if a place comes up", for anybody who could book if a place came
                back: not on a members' event to a reader who is not a member. */}
            {waitingListOffered && <WaitingListOffer eventId={eventId} slug={slug} signedIn={signedIn} onList={onWaitingList} outcome={waitlistOutcome} />}
          </div>
        ) : closed ? (
          <div className="pb-6">
            <p className="mt-3 text-small leading-relaxed text-foreground">
              Tickets aren’t on sale yet.
            </p>
            <p className="mt-2 text-caption leading-relaxed text-foreground-muted">
              The programme and pricing (public and member rates) will be announced here.
            </p>
          </div>
        ) : shut ? (
          // 🛑 A PAST OR CANCELLED EVENT LISTS NO RATES. A rate is a row to
          // choose, drawn with a radio, a hover and a "sign in or join" link,
          // and a disabled fieldset turns off none of the look and none of the
          // links. The kicker and the closed button below say all there is.
          null
        ) : lockedOut ? (
          <div className="pb-6">
            <p className="mt-3 text-small leading-relaxed text-foreground">
              {`This event is open to ${ORG_SHORT_NAME} members.`}
            </p>
            <p className="mt-2 text-caption leading-relaxed text-foreground-muted">
              {signedIn
                ? "Your membership has ended. Renew it to book your place."
                : "Sign in to book your place, or join the Society and take part in everything we run."}
            </p>
            {/* 🛑 THE DESTINATION AND THE LABEL BOTH COME FROM `member-gate`, so
                a refused reader lands with the `reason` that says why. Never
                hand-build these links. */}
            <div className="mt-4 flex flex-wrap gap-2.5">
              {signedIn ? (
                <a href={memberGateHref(true, signInNext)} className="btn btn-primary no-underline">
                  {memberGateAction(true)}
                </a>
              ) : (
                <>
                  <a href={memberGateHref(false, signInNext)} className="btn btn-primary no-underline">
                    {memberGateAction(false)}
                  </a>
                  <a href="/membership" className="btn btn-secondary no-underline">
                    {`Join the ${ORG_SHORT_NAME}`}
                  </a>
                </>
              )}
            </div>
          </div>
        ) : (
          <fieldset className="@container mt-3.5 flex min-w-0 flex-col gap-2.5 border-0 p-0 wrap-anywhere">
            <legend className="sr-only">Ticket type</legend>
            {tiers.map((t, i) => {
              // The member rate, had once at this event, is not offered again.
              if (memberRateUsed && t.audience === "members") return null;
              const ok = bookable(t);
              // Drawn as chosen only when it CAN be: with none of the reader's
              // rates open, `sel` falls to the first row, and a filled radio on
              // a rate with no places read as picked.
              const chosen = ok && i === sel;
              const ended = saleOver(t, today);
              return (
                <label
                  key={t.label}
                  // 🛑 A RATE THAT CANNOT BE TAKEN IS MUTED BY ITS COLOUR, NEVER
                  // BY OPACITY (ds/components.html, Selection controls).
                  // Opacity fades the whole row, and the member rate carries
                  // its own way in: at 55% its "sign in" and "join" links fell
                  // to 2.3:1. The label and price step down to the subtle tier
                  // (5.06:1); the links keep their teal (5.38:1).
                  className={`grid grid-cols-[auto_1fr_auto] items-center gap-3 rounded border p-3.5 @max-[15em]:grid-cols-[auto_1fr] focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary ${
                    !ok
                      ? "cursor-not-allowed border-border text-foreground-subtle"
                      : i === sel
                        ? "cursor-pointer border-primary bg-accent"
                        : "cursor-pointer border-border hover:border-foreground-subtle"
                  }`}
                >
                  {/* `form` + `name` + `value`: these radios sit OUTSIDE the form
                      element (the design puts the tier list above the bordered
                      block), so without the form attribute a no-JS submit would
                      carry no tier at all. */}
                  <input
                    type="radio"
                    form="event-booking"
                    name="ticketLabel"
                    value={t.label}
                    className="sr-only"
                    disabled={!ok}
                    checked={chosen}
                    onChange={() => {
                      if (!ok) return;
                      setSel(i);
                      setDeclared(false);
                    }}
                  />
                  <span className={`h-3.5 w-3.5 rounded-full ${chosen ? "border-4 border-primary bg-background" : "border-[1.5px] border-foreground-subtle"}`} />
                  <span>
                    {/* 🛑 IN THE LABEL, NOT UNDER IT. The way in (sign in or join,
                        renew) sits on the label line, the exception copy-style.md
                        names, not in a caption under the ticket name. 🛑 It
                        carries no prices: a saving quoted in prose can contradict
                        the rates on the rows, and a member rate is not always
                        cheaper. The rows say what everything costs. */}
                    {/* 🛑 THE TICKET'S NAME IS ITS OWN ELEMENT, and the way in
                        sits BESIDE it rather than inside it. The name is what
                        the booking API matches `ticketLabel` on, and anything
                        that asks the DOM for it (a screen reader announcing the
                        radio, events.spec.ts posting the name it reads off the
                        page) must get the name alone. */}
                    <span className="block text-small">
                      <span className="font-medium">{t.label}</span>
                      {/* Shown and not choosable, the way a rate the reader is
                          not entitled to is: an early rate that has ended is
                          still the reason the next row costs more. */}
                      {ended && <span className="text-foreground-subtle"> · no longer available</span>}
                      {!ended && eligible(t) && typeFull(t) && <span className="text-foreground-subtle"> · no places available</span>}
                      {/* The way in, for a reader who could take it by signing
                          in, joining or renewing. A current member who may not
                          book a members' row (the student rate, or the general
                          rate beside a student one) gets no note: the row is
                          simply not theirs. */}
                      {!eligible(t) && !ended && t.audience === "members" && !(signedIn && isMember) && (
                        <span className="text-foreground-subtle">
                          {" · "}
                          {signedIn ? (
                            <a href="/membership" className="text-primary no-underline hover:underline">renew to book</a>
                          ) : (
                            <>
                              <a href={memberGateHref(false, signInNext)} className="text-primary no-underline hover:underline">sign in</a> or{" "}
                              <a href="/membership" className="text-primary no-underline hover:underline">join</a>
                            </>
                          )}
                        </span>
                      )}
                    </span>
                    {ok && t.eligibility && <span className="block text-caption text-foreground-subtle">{t.eligibility}</span>}
                  </span>
                  <span className="text-body font-semibold tabular-nums @max-[15em]:col-start-2">{money(t.pricePennies)}</span>
                </label>
              );
            })}
          </fieldset>
        )}
        {/* Their own rates at their limits while the room has space: the list
            above says which, and "email me if a place comes up" is under it. */}
        {nothingToBook && waitingListOffered && (
          <div className="pb-6">
            <WaitingListOffer eventId={eventId} slug={slug} signedIn={signedIn} onList={onWaitingList} outcome={waitlistOutcome} />
          </div>
        )}
      </div>

      {(shut || (!closed && !lockedOut && !soldOut && !nothingToBook)) && (
        // 🛑 `!soldOut` IS A CONDITION HERE. On a full event the panel says "No
        // places available.", and a form under it (fields, a price, a button)
        // offers a place that does not exist. `disabled` does not include
        // `soldOut`, so the refusal comes BEFORE the form rather than from the
        // server after the press: the rule `bookableSurface` states one screen
        // up, applied to the surface it names.
        //
        // A member who already holds a place keeps their view: the "Already
        // booked" block is above this gate, not inside it, and being full says
        // nothing about a booking somebody already has.
        //
        // 🛑 ALWAYS ON A PAST OR CANCELLED EVENT, whoever is reading: the form
        // with nothing in it but the button, disabled and reading "Booking
        // closed" / "Event cancelled", deliberately. No rate, no price line.
        //
        // A real form, not a div with a button in it. With JavaScript the
        // onSubmit intercepts and fetches; without it, this posts for real to the
        // same endpoint, which answers a form POST with a 303 back here. That is
        // why every field below carries a `name` and the tier radios carry a
        // `value`.
        <>
        {/* Sign out and come back here. Declared alongside the booking form
            rather than inside it, because forms cannot nest; the button reaches
            it by `form="not-you"`. Only rendered where the panel actually shows
            a "Not you?" to press. */}
        {signedIn && !shut && (
          <form id="not-you" method="POST" action="/api/auth/logout" className="hidden">
            <input type="hidden" name="next" value={signInNext} />
          </form>
        )}
        <form
          id="event-booking"
          action={`/api/events/${eventId}/book`}
          method="POST"
          // The panel's one divider, solid and inset to its text
          // (ds/patterns.html, "One rule").
          className="mx-[22px] mt-4 border-t border-border py-[22px]"
          onSubmit={(e) => {
            e.preventDefault();
            if (!shut && !busy) book();
          }}
        >
          <input type="hidden" name="slug" value={slug} />
          {/* WHO IS BOOKING. One block, two states — a statement for a member,
              two fields for anybody else — which is what makes this one form
              rather than a booking form and a guest form (§85). */}
          {!shut && (
            <div className="mb-3 border-b border-border pb-3">
              <span className="kicker">Who is booking</span>
              {signedIn ? (
                <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-3">
                  <span className="min-w-0 wrap-anywhere text-caption leading-[1.45]">
                    {memberName}
                    {memberEmail && <span className="block text-foreground-subtle">{memberEmail}</span>}
                  </span>
                  {/* Signs out and comes back here, so booking for somebody else
                      does not mean finding the event again. It posts to its own
                      form (declared outside this one — forms cannot nest), the
                      same `form=` attribute trick the tier radios use. */}
                  <button type="submit" form="not-you" className="inline-flex min-h-11 shrink-0 items-center text-caption text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">
                    Not you?
                  </button>
                </div>
              ) : (
                <div className="mt-1.5 flex flex-col gap-2">
                  <label className="flex flex-col gap-1.5">
                    <span className="field-label">Name</span>
                    <input name="attendeeName" autoComplete="name" maxLength={200} required={giftAidNeedsName} value={name} onChange={(e) => setName(e.target.value)} className="field w-full py-2 text-caption" />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="field-label">Email</span>
                    <input name="attendeeEmail" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} type="email" className="field w-full py-2 text-caption" />
                  </label>
                  {/* 🛑 NOTHING UNDER THE EMAIL FIELD: no "Sign in if you're
                      a member." hint under a control. The member ticket row
                      above already carries that offer, with the same link. */}
                </div>
              )}
              {/* A catered event asks both, under one heading. The contact line sits after the pair, never
                  under one box: a need that decides whether somebody can come
                  is theirs to raise before booking. Other events keep the
                  access box alone, with no venue to speak of. */}
              {asksDietary && <p className="mt-3 text-caption font-semibold">Anything we should pass on to the venue?</p>}
              <AccessField id="booking-access" value={needs} onChange={setNeeds} />
              {asksDietary && <DietaryField id="booking-dietary" value={dietary} onChange={setDietary} />}
              {asksDietary && (
                <p className="mt-2 text-caption leading-relaxed text-foreground-muted">
                  If you can only attend if one of these is met, please{" "}
                  <a href={contactHref} onClick={goToContact} className="text-primary underline underline-offset-2">contact us</a> before you book.
                </p>
              )}
            </div>
          )}

          {!shut && (
            <div className="flex items-baseline justify-between text-small">
              <span className="text-foreground-muted">{tier.label}</span>
              <span className="text-body font-semibold tabular-nums">{money(ticketsPennies)}</span>
            </div>
          )}
          {/* Says WHY the figure above dropped. A £0 where a member rate was a
              moment ago reads as a fault, and this is the one thing the reader
              could not have worked out. One line, attached to the number it
              qualifies — not a note about how the committee works. */}
          {freePlace && !shut && <div className="text-caption text-foreground-subtle">Committee: your place is free</div>}
          {/* A declared rate: the booker says they are eligible, and the place
              stores when (lib/ticket-audience.ts). Required, here and on the
              server; `required` carries it without JavaScript. */}
          {!shut && asksDeclaration(tier) && (
            <label className="mt-3 flex items-start gap-2.5 text-caption leading-[1.45]">
              <input
                type="checkbox"
                name="eligibilityDeclared"
                required
                checked={declared}
                onChange={(e) => setDeclared(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
              />
              <span>{inPerson ? "I confirm I’m eligible for this rate, and understand I may be asked for proof on the door." : "I confirm I’m eligible for this rate."}</span>
            </label>
          )}

          {canDonate && (
            <div className="mt-3 border-t border-border pt-3">
              <DonationChoice giftAidAvailable={giftAidAvailable} giftAidAsk={giftAidAsk === "name-and-address" ? "address" : giftAidAsk} onChange={setGift} />
              {/* THE TOTAL ITEMISES, and the ticket line is the one ABOVE this
                  block rather than a second copy of it. A single total would hide
                  which part is the ticket and which the gift, and the two are not
                  the same kind of thing: one buys a place, the other is a donation
                  Gift Aid can be claimed on. They are stored as separate lines for
                  that reason too.

                  🛑 GIFT AID IS COMPUTED OFF THE DONATION ALONE (§85, §2). It
                  cannot be claimed on a place at an event, so the ticket must
                  never move that figure: `gift.pennies` is what DonationChoice
                  was handed and nothing here adds to it. */}
              {gift.pennies > 0 && (
                <div className="mt-3 border-t border-border pt-2.5 text-small">
                  <div className="flex items-baseline justify-between">
                    <span className="text-foreground-muted">Donation</span>
                    <span className="mono tabular-nums">{money(gift.pennies)}</span>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* ── What you pay, and the button ────────────────────────────────
              STICKY TO THE BOTTOM OF THE SHEET on a phone. The bottom sheet is
              `max-h-[85dvh]` and scrolls, and the "who is booking" block, the
              needs box and the total above this button push it below the fold
              the sheet exists to escape. Pinned instead, which is the pattern's
              own rule (FilterSheet): the primary belongs under the thumb rather
              than at the end of a scroll. `max-lg:` only — from `lg` up the
              panel is a sticky sidebar that does not scroll, and sticky-bottom
              there would be measured against the page. Not on a past or
              cancelled event: no sheet, nothing above the button to pin it
              under, and its rule would sit alone under the form's own. */}
          <div className={shut ? undefined : "max-lg:sticky max-lg:bottom-0 max-lg:-mx-[22px] max-lg:-mb-[22px] max-lg:border-t max-lg:border-border max-lg:bg-surface max-lg:px-[22px] max-lg:pb-[22px] max-lg:pt-3"}>
          {/* One total, once, under everything that adds to it. Only where there
              is something to total — "Total £0.00" over a Register button that
              already says "free" is a figure nobody needed. */}
          {totalPennies > 0 && !shut && (
            <div className="mt-3 flex items-baseline justify-between border-t border-border pt-2.5 text-small max-lg:mt-0 max-lg:border-t-0 max-lg:pt-0">
              <span className="font-semibold">Total</span>
              <span className="text-body font-semibold tabular-nums">{money(totalPennies)}</span>
            </div>
          )}
          <button type="submit" className="btn btn-primary mt-4 w-full" disabled={shut || busy || donationBad}>
            {cancelled
              ? "Event cancelled"
              : isPast
                ? "Booking closed"
                : busy
                  ? "Booking…"
                  : totalPennies === 0
                    ? alreadyBooked > 0
                      ? "Book another ticket · free"
                      : "Register · free"
                    : `Book${alreadyBooked > 0 ? " another ticket" : ""} · ${money(totalPennies)}`}
          </button>
          {/* An alert, so a refusal is heard as well as seen: the button keeps
              the focus, ready to press again. */}
          {error && <p role="alert" className="mt-2 text-caption text-danger">{error}</p>}
          {/* The note under the button says only what is TRUE of this event, and
              renders at all only when there is something to say. The event's
              refund policy is the one caveat that qualifies the act. The page
              lists the recordings this reader may watch, so the note says
              nothing about them. */}
          {/* Hidden inside the sheet: the pinned block has to stay short enough
              to leave the form visible above it, and this is the one thing in
              it that qualifies its own paragraph rather than the button. It is
              still there on desktop and still there on a phone once the panel
              is back in the flow. */}
          {noteUnderButton && (
            <p className="mt-2.5 text-caption leading-[1.5] text-foreground-subtle max-lg:hidden">
              {noteUnderButton}
              {noteUnderButton === refund.line && refund.askToCancel && (
                <> To cancel, <a href={refundContactHref} className="text-primary underline underline-offset-2">contact us</a>.</>
              )}
            </p>
          )}
          </div>
        </form>
        </>
      )}
    </>
  );
}
