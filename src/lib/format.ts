// Pure display formatters shared across pages. All dates render in UK time
// (Europe/London) so BST/GMT shows correctly regardless of server locale.

const LONDON = "Europe/London";

/**
 * THE WORDS IN A DATE ARE WRITTEN HERE, NOT ASKED OF `Intl`.
 *
 * 🛑 ICU VERSIONS SPELL THEM DIFFERENTLY. en-GB abbreviates September "Sept"
 * in ICU 77 and "Sep" in ICU 78 (CLDR 48), and joins a date to a time with
 * ", " in one and " at " in the other. Bun ships 78; Node and the browsers
 * ship 77. The server runs on Bun, so a `month: "short"` there printed
 * "30 Sep 2026" in a report, an email or a PDF while an island printed
 * "30 Sept 2026" on the next screen. `Intl` here only finds WHICH London day
 * an instant falls on, as numbers; the names come from these lists, so every
 * runtime prints the same string. tests/unit/format-dates.test.ts runs the
 * formatters under Bun beside Node, and fails a short month written anywhere
 * else in src/.
 */
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"] as const;
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

type DayWords = { dow: string; weekday: string; day: string; mon: string; month: string; year: string };

/** The words of a day held as a Date at UTC midnight. */
function wordsOf(d: Date): DayWords {
  const m = d.getUTCMonth();
  return {
    dow: WEEKDAYS_SHORT[d.getUTCDay()] ?? "",
    weekday: WEEKDAYS_LONG[d.getUTCDay()] ?? "",
    day: String(d.getUTCDate()),
    mon: MONTHS_SHORT[m] ?? "",
    month: MONTHS_LONG[m] ?? "",
    year: String(d.getUTCFullYear()),
  };
}

/** A stored CALENDAR DAY ("2026-09-30") as a Date at UTC midnight, or null
 *  when the key is not a day. */
function keyDay(key: string): Date | null {
  const d = new Date(`${key}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The words of the London day an instant falls on. */
function londonWords(d: Date): DayWords {
  const [y, m, day] = londonDayKey(d).split("-").map(Number);
  return wordsOf(new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, day ?? 1)));
}

const shortWords = (w: DayWords): string => `${w.day} ${w.mon} ${w.year}`;
const fullWords = (w: DayWords): string => `${w.dow} ${w.day} ${w.mon} ${w.year}`;
const longWords = (w: DayWords): string => `${w.day} ${w.month} ${w.year}`;

/** "a", "a and b", "a, b and c" — an English list, no Oxford comma. */
export const joinAnd = (xs: string[]): string =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** "1 payment", "2 payments", "1,204 payments": a count and its noun. */
export const countOf = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** Calendar-block parts for an event date: { dow:"Tue", day:"14", mon:"Jul", year:"2026" }. */
export function eventDateParts(d: Date): { dow: string; day: string; mon: string; year: string } {
  const { dow, day, mon, year } = londonWords(d);
  return { dow, day, mon, year };
}

/** "Tue 14 Jul 2026": no comma after the weekday. */
export function fullDate(d: Date): string {
  return fullWords(londonWords(d));
}

/**
 * "14 July 2026" — the month spelled out, for prose a member reads: an email
 * body, a receipt, a certificate. `fullDate` is the interface's format and
 * carries a weekday, which is noise in a sentence.
 *
 * 🛑 THE ONE COPY: "the date on a receipt" and "the date in a renewal
 * reminder" are one decision. Import it; do not write the `Intl` options out
 * again.
 *
 * 🛑 AND IT IS FOR AN INSTANT, NOT A DAY KEY. It resolves the Date in London,
 * which is right for an instant such as a payment or a period end. A stored
 * calendar day ("2027-03-01") takes `longDayKey`, which prints the day that
 * was stored.
 */
export function longDate(d: Date): string {
  return longWords(londonWords(d));
}

/** "1 December" from an instant, read in London, with no year: for a date
 *  inside the coming weeks, such as a renewal date on a notice. */
export function dayMonth(d: Date): string {
  const w = londonWords(d);
  return `${w.day} ${w.month}`;
}

/**
 * "27 March 2026" from a stored CALENDAR DAY, "2026-03-27" — `longDate`'s
 * words for the case its comment warns about. Read and written in UTC, so the
 * day that was typed is the day that is printed whatever the clocks are doing.
 * A key that is not a day comes back as it went in rather than as
 * "Invalid Date".
 */
export function longDayKey(key: string): string {
  const d = keyDay(key);
  return d ? longWords(wordsOf(d)) : key;
}

/** "1 October" (or "1 Oct" with `short`) from a stored CALENDAR DAY, with no
 *  year: for a date that is always within the coming months, such as the last
 *  day a ticket type is on sale. Read in UTC for the reason `longDayKey` is. */
export function dayMonthKey(key: string, month: "long" | "short" = "long"): string {
  const d = keyDay(key);
  if (!d) return key;
  const w = wordsOf(d);
  return `${w.day} ${month === "long" ? w.month : w.mon}`;
}

/** "Monday 17 November" from a stored CALENDAR DAY: a day within the coming
 *  weeks named as a person says it, such as the day feedback closes. Read in
 *  UTC like `longDayKey`. A key that is not a day comes back as it went in. */
export function weekdayDayMonthKey(key: string): string {
  const d = keyDay(key);
  return d ? `${WEEKDAYS_LONG[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS_LONG[d.getUTCMonth()]}` : key;
}

/** "Sept 2026" (or "September 2026" with `long`) from a stored CALENDAR DAY:
 *  the month a journal issue came out, or the month a record began. Read in
 *  UTC like `longDayKey`. A key that is not a day comes back as it went in. */
export function monthYearKey(key: string, month: "long" | "short" = "short"): string {
  const d = keyDay(key);
  if (!d) return key;
  const w = wordsOf(d);
  return `${month === "long" ? w.month : w.mon} ${w.year}`;
}

/** "1 Jun 2025" from a stored CALENDAR DAY, "2025-06-01": `shortDate`'s words
 *  for a day key, read in UTC like `longDayKey` so the typed day is the printed
 *  day. A key that is not a day comes back as it went in. Pure; safe on the client. */
export function shortDayKey(key: string): string {
  const d = keyDay(key);
  return d ? shortWords(wordsOf(d)) : key;
}

/** "Tue 14 Jul 2026" from a stored CALENDAR DAY: `fullDate`'s words for a day
 *  key, read in UTC like `longDayKey`. A key that is not a day comes back as it
 *  went in. Pure; safe on the client. */
export function fullDayKey(key: string): string {
  const d = keyDay(key);
  return d ? fullWords(wordsOf(d)) : key;
}

/** "14 Jul 2026" — a plain date with no weekday, for table columns where the day
 *  of the week is noise. Pure; safe on the client. */
export function shortDate(d: Date): string {
  return shortWords(londonWords(d));
}

/** "14 Jul 2026, 18:00": `shortDate` and the London time, for when something
 *  was saved or is scheduled to send. Pure; safe on the client. */
export function shortDateTime(d: Date): string {
  return `${shortDate(d)}, ${londonTime(d)}`;
}

/** "Tue 14 Jul 2026, 18:00" — date + 24-hour London time for a single instant
 *  (e.g. a reminder's send moment). Pure; safe on the client. */
export function fullDateTime(d: Date): string {
  return `${fullDate(d)}, ${londonTime(d)}`;
}

/** "18:00" — 24-hour London time alone, for a column whose rows already sit
 *  under a date. Pure; safe on the client. */
export function londonTime(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

/**
 * The Europe/London calendar day an instant falls in, as "2026-08-28".
 *
 * 🛑 LONDON, not the reader's machine. A trail grouped by the browser's own day
 * would file an 00:30 BST entry under the previous date for a reader in New York
 * and under the right one for a reader in London, from the same rows — and the
 * two would disagree about which day something happened on, which is the one
 * fact an audit trail exists to settle.
 */
export function londonDayKey(d: Date): string {
  const p: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d)) {
    p[part.type] = part.value;
  }
  return `${p.year}-${p.month}-${p.day}`;
}

/** The day before a `londonDayKey`, by calendar arithmetic rather than by
 *  subtracting 24 hours — the clocks change and the hours in a day don't. */
function dayKeyBefore(key: string): string {
  return shiftDayKey(key, -1);
}

/** The day after a `londonDayKey`. Same reasoning as `dayKeyBefore`, and the
 *  same arithmetic: `Date.UTC` never leaves UTC, so the day count is exact
 *  whatever London's clocks are doing. */
function dayKeyAfter(key: string): string {
  return shiftDayKey(key, 1);
}

/** A `londonDayKey` moved by whole days, by calendar arithmetic. */
export function shiftDayKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The heading over one day's worth of entries: "Today · Fri 28 Aug 2026",
 * "Yesterday · Thu 27 Aug 2026", or plain "Fri 21 Aug 2026".
 *
 * Both halves earn their place. The relative word orients a reader who has just
 * opened the screen; the date is the fact they will quote afterwards.
 */
export function dayHeading(d: Date, now: Date = new Date()): string {
  const key = londonDayKey(d);
  const today = londonDayKey(now);
  const dated = fullDate(d);
  if (key === today) return `Today · ${dated}`;
  if (key === dayKeyBefore(today)) return `Yesterday · ${dated}`;
  return dated;
}

// Europe/London offset (ms, London − UTC) at a given instant.
function londonOffsetMs(date: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: LONDON,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) p[part.type] = part.value;
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
  return asUTC - date.getTime();
}

/**
 * Parse a `<input type="datetime-local">` value ("yyyy-MM-ddTHH:mm"),
 * interpreted as Europe/London wall-clock, to the corresponding UTC instant.
 * Inverse of the events service's toLocalInput. Pure — unit-tested.
 */
export function londonLocalToUtc(local: string): Date {
  if (!local) return new Date(NaN);
  const naive = Date.parse(`${local}:00Z`); // first treat the wall-clock as UTC
  return new Date(naive - londonOffsetMs(new Date(naive)));
}

/**
 * THE UTC INSTANTS BOUNDING A REPORTING PERIOD, whose `from` and `to` are LONDON
 * calendar days: `[start, endExclusive)`.
 *
 * 🛑 THE ONE PLACE A REPORT PERIOD BECOMES INSTANTS. Harbour reports UK activity
 * to a UK society, so "July" is London's July. A bound built as
 * `new Date(`${day}T00:00:00Z`)` is a UTC day, and under BST that puts the
 * boundary at 01:00 London, so the first hour of every day falls into the
 * PREVIOUS period: a payment at 00:30 on 1 July would be reported in June, on
 * the annual accounts. Every report bound comes from here.
 *
 * 🛑 END-EXCLUSIVE, AND IT MUST STAY SO. `<= T23:59:59` drops sub-second rows (a
 * payment at 23:59:59.4 on the last day) into no period at all — see
 * docs/reports.md, "things that will bite you". The exclusive bound is the first
 * instant of the day AFTER `to`, by calendar arithmetic: a period ending on the
 * day the clocks go back is 25 hours long, and adding 86_400_000 would end it an
 * hour early.
 *
 * 🛑 AND WHATEVER BUCKETS INSIDE THE PERIOD MUST USE THE SAME ZONE. A London
 * WHERE clause over a UTC `to_char` grouping admits a 00:30 BST payment on 1 July
 * and then files it under "2026-06" — a month row for a month the period does not
 * contain, which the trend chart cannot draw and the total still counts.
 */
export function londonDayRange(from: string, to: string): { start: Date; endExclusive: Date } {
  return {
    start: londonLocalToUtc(`${from}T00:00`),
    endExclusive: londonLocalToUtc(`${dayKeyAfter(to)}T00:00`),
  };
}

/** "10:00 – 12:00 BST", or "10:00 BST" when there's no end time. An event the
 *  clocks change during names both zones, "09:00 BST – 17:00 GMT": one zone
 *  after both times would put the end an hour out. */
export function timeRange(start: Date, end: Date | null): string {
  const hm = (d: Date) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  const tz = (d: Date) => {
    const name = new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, timeZoneName: "short" })
      .formatToParts(d)
      .find((p) => p.type === "timeZoneName")?.value ?? "";
    // ICU can spell the same winter offset differently under Bun and Node.
    return name === "GMT+0" ? "GMT" : name;
  };
  if (!end) return `${hm(start)} ${tz(start)}`.trim();
  if (tz(end) !== tz(start)) return `${hm(start)} ${tz(start)} – ${hm(end)} ${tz(end)}`;
  return `${hm(start)} – ${hm(end)} ${tz(start)}`.trim();
}

/** The UK day an event ENDS on. An end at midnight closes the day before it
 *  (an evening that runs to 00:00 is one evening), and an end at or before the
 *  start is no end. */
function eventLastDay(start: Date, end: Date | null | undefined): Date {
  return end && end.getTime() > start.getTime() ? new Date(end.getTime() - 1) : start;
}

/** Whether an event ends on a later UK day than it starts. */
export function eventSpansDays(start: Date, end: Date | null | undefined): boolean {
  return londonDayKey(eventLastDay(start, end)) !== londonDayKey(start);
}

/**
 * AN EVENT'S DAY OR DAYS: "Sat 7 Nov 2026", or "Sat 7 – Sun 8 Nov 2026" when it
 * ends on a later UK day. `short` is the cards' form, "7 Nov" or "7 – 8 Nov".
 *
 * 🛑 THE DATE LINE OF AN EVENT IS THIS, NOT `fullDate(startsAt)`. That printed
 * the first day alone, so a weekend conference read as a Saturday, beside a
 * time range that then looked like one day's hours. The shared parts are said
 * once, as in `periodLabel` ("1 Jun 2024 – 31 May 2025"), the house range form.
 * The days are London's, like everything in this file.
 */
export function eventDays(start: Date, end: Date | null | undefined, opts: { short?: boolean } = {}): string {
  const a = londonWords(start);
  const b = londonWords(eventLastDay(start, end));
  if (!eventSpansDays(start, end)) return opts.short ? `${a.day} ${a.mon}` : fullDate(start);
  const sameMonth = a.mon === b.mon && a.year === b.year;
  if (opts.short) return sameMonth ? `${a.day} – ${b.day} ${b.mon}` : `${a.day} ${a.mon} – ${b.day} ${b.mon}`;
  const from = sameMonth ? `${a.dow} ${a.day}` : a.year === b.year ? `${a.dow} ${a.day} ${a.mon}` : `${a.dow} ${a.day} ${a.mon} ${a.year}`;
  return `${from} – ${b.dow} ${b.day} ${b.mon} ${b.year}`;
}

/** `eventDays` in words, for a document: "Sunday 15 November 2026", or
 *  "Saturday 14 – Sunday 15 November 2026" for an event over days. */
export function eventDaysInWords(start: Date, end: Date | null | undefined): string {
  const a = londonWords(start);
  const b = londonWords(eventLastDay(start, end));
  const last = `${b.weekday} ${b.day} ${b.month} ${b.year}`;
  if (!eventSpansDays(start, end)) return last;
  const from = a.month === b.month && a.year === b.year ? `${a.weekday} ${a.day}` : a.year === b.year ? `${a.weekday} ${a.day} ${a.month}` : `${a.weekday} ${a.day} ${a.month} ${a.year}`;
  return `${from} – ${last}`;
}

/** "Sat 7 Nov 2026, 10:00 – 16:00 GMT": an event's "When" line in an email,
 *  its days and then its times. The times are held together with no-break
 *  spaces, so a phone breaks the line after the comma and never before the
 *  dash. */
export const eventWhen = (start: Date, end: Date | null | undefined): string => `${eventDays(start, end)}, ${timeRange(start, end ?? null).replace(/ /g, "\u00a0")}`;

/** Pennies → "£18" (whole) or "£18.50" (with pence), thousands grouped:
 *  "£34,741". */
export function pounds(pennies: number): string {
  const digits = pennies % 100 === 0 ? 0 : 2;
  return `£${(pennies / 100).toLocaleString("en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Pennies → "18" (whole) or "18.50" (with pence): the value for a "£" input
 *  field — no symbol, since the field shows its own leading £. */
export function penniesToPounds(pennies: number): string {
  return pennies % 100 === 0 ? String(pennies / 100) : (pennies / 100).toFixed(2);
}

/** Pounds as typed → pennies: "7.50", "7.5", "£7.50" and "1,250" all read;
 *  nothing numeric is 0. The inverse of `penniesToPounds`, and the ONE copy.
 *
 *  🛑 PARSE A BOX'S TEXT, NEVER DRIVE THE BOX FROM THIS. `penniesToPounds(
 *  poundsToPennies("7."))` is "7", so a box re-derived from pennies on every
 *  keystroke eats the point and typing 7.50 stores £750. `src/admin/
 *  PoundsInput.tsx` holds the typed text instead. */
export function poundsToPennies(typed: string): number {
  return Math.round(parseFloat(typed.replace(/[^0-9.]/g, "")) * 100) || 0;
}

/**
 * A MEMBERSHIP TIER's price, for display: "Free" at zero, "£50" otherwise.
 *
 * 🛑 A TIER THAT BILLS NOTHING IS GRANTED, NOT SOLD (lib/membership-tiers.ts —
 * the same fact `tierNeverExpires` reads), so "£0" is the wrong word for it: a
 * bare zero beside a real price reads as a number somebody forgot to fill in.
 *
 * Distinct from the event helpers below, which weigh a member price against a
 * public one. A tier has one price, and zero means one thing.
 */
export const tierPrice = (pennies: number): string => (pennies <= 0 ? FREE : pounds(pennies));

/** What `tierPrice` calls nothing. Named so `tierRate` can recognise it without
 *  a second copy of the word. */
const FREE = "Free";

/**
 * A TIER'S RATE, WHICH IS ITS PRICE AND HOW OFTEN IT IS CHARGED: "£50 a year".
 *
 * 🛑 THE HOUSE FORM IS "£50 a year", AND IT IS HERE SO THERE IS ONE OF IT:
 * joined by hand, the same two facts come out several ways for one figure
 * ("£50/year" beside "£50 a year"). A slash is not the Society's voice
 * anywhere on the site.
 *
 * 🛑 A FREE TIER HAS NO INTERVAL, because it is granted rather than sold — the
 * fact `tierPrice` already draws by saying "Free" instead of "£0". "Free a
 * year" is not a rate, it is a joiner running over the case it does not
 * cover.
 *
 * Takes pennies, OR a price `tierPrice` has already rendered: the account
 * service hands its pages a formatted `price` and a separate `interval`, and a
 * formatter those pages cannot call is a formatter they will go on writing out
 * by hand.
 */
export const tierRate = (price: number | string, interval: string | null | undefined): string => {
  const rendered = typeof price === "number" ? tierPrice(price) : price;
  return interval && rendered !== FREE ? `${rendered} a ${interval}` : rendered;
};

// A listing's price line for one READER is `viewerPriceLine` in
// lib/event-price.ts, quoted from the tiers: the event's two stored headline
// columns cannot say "£18, or £9 if you're a student".

/**
 * "£18 / £12 members" — the headline price pair.
 *
 * 🛑 THE "/ N members" FORM ADVERTISES A MEMBER DISCOUNT, so it may only be used
 * when there is one. Both figures come from `deriveFromTiers`, which takes the
 * CHEAPEST tier per audience — and the cheapest public tier can be a concession
 * (student, unwaged, bursary) that is below the member rate. The Society conference
 * is exactly that shape: Member £65, Standard £95, Student/unwaged £45. The pair
 * came out (£45, £65) and rendered "£45 / £65 members" — members paying £20 more
 * — on the public conference page, immediately above the sentence "Members
 * attend at the reduced rate."
 *
 * When the member price is not actually lower, "from" is the honest form: every
 * price shown is real and none of them is claimed to be the member's.
 */
export function priceLine(memberPennies: number | null, publicPennies: number | null): string {
  // NO price set at all is not the same as a price of zero: an event with no
  // ticket tiers yet has both columns null (deriveFromTiers writes null when
  // there are none), and "Free" would publish a wrong price for a paid
  // conference. Same wording as viewerPriceLine.
  if (memberPennies == null && publicPennies == null) return "Pricing TBA";
  const pub = publicPennies ?? 0;
  const mem = memberPennies ?? 0;
  if (pub === 0 && mem === 0) return "Free";
  if (memberPennies == null || mem === pub) return pounds(pub);
  if (mem > pub) return `From ${pounds(pub)}`;
  if (mem === 0) return `${pounds(pub)} / Free members`;
  return `${pounds(pub)} / ${pounds(mem)} members`;
}

/** One consistent venue display label: "Name, Address, City Postcode". */
export function venueLabel(v: { name: string; address: string | null; city: string | null; postcode: string | null }): string {
  return [v.name, v.address, [v.city, v.postcode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

/** The event categories, in the order the admin picker lists them: the stored
 *  key and its label. A fixed list; `events.category` holds a key or null. */
export const EVENT_CATEGORY_LABEL: Record<string, string> = {
  webinar: "Webinar",
  conference: "Conference",
  reading_group: "Reading group",
  workshop: "Workshop",
  governance: "Governance",
  symposium: "Symposium",
  film_club: "Film club",
  forum: "Forum",
  supervision: "Supervision",
  trainee_hub: "Trainees Hub",
  cpd: "CPD",
};
export const eventCategoryLabel = (c: string | null): string => EVENT_CATEGORY_LABEL[c ?? ""] ?? "Event";
export const isEventCategory = (slug: string): boolean => Object.hasOwn(EVENT_CATEGORY_LABEL, slug);

/**
 * How the Society writes a card brand. Stripe's `card.brand` is a lower-case token —
 * *"Can be `american_express`, `cartes_bancaires`, `diners_club`, `discover`,
 * `eftpos_australia`, `interac`, `jcb`, `mastercard`, `union_pay`, `visa`, or
 * `other` and may contain more values in the future"* (the pinned SDK,
 * stripe@22.2.0, esm/resources/PaymentMethods.d.ts) — and a member reading
 * "visa ·· 4242" is reading a database value.
 *
 * 🛑 THE FALLBACK IS TITLE-CASE, NOT "OTHER". Stripe says outright that the list
 * grows, so an unknown token has to render as something a person can read rather
 * than as a placeholder that hides the card they actually hold. `some_brand`
 * becomes "Some Brand", which is right often enough and never wrong-looking.
 */
export const CARD_BRAND_LABEL: Record<string, string> = {
  amex: "American Express",
  american_express: "American Express",
  cartes_bancaires: "Cartes Bancaires",
  diners: "Diners Club",
  diners_club: "Diners Club",
  discover: "Discover",
  eftpos_australia: "Eftpos Australia",
  interac: "Interac",
  jcb: "JCB",
  mastercard: "Mastercard",
  union_pay: "UnionPay",
  unionpay: "UnionPay",
  visa: "Visa",
};
export const cardBrandLabel = (brand: string | null | undefined): string =>
  !brand ? "Card" : (CARD_BRAND_LABEL[brand.toLowerCase()] ?? brand.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()));

/** "Visa ending 4242" — the card named in prose, for an email sentence. Null when
 *  there is no card to name, so the caller drops the clause rather than printing
 *  a label with nothing after it. */
export function cardLabel(brand: string | null | undefined, last4: string | null | undefined): string | null {
  if (!last4) return null;
  return `${cardBrandLabel(brand)} ending ${last4}`;
}

/** "October 2027" — a card's expiry from Stripe's two numbers. Month is 1-based,
 *  as `exp_month` is. Fixed to UTC so the label cannot slip a month at either end
 *  of the year: this names a month, not an instant. */
export function cardExpiryLabel(expMonth: number, expYear: number): string {
  const w = wordsOf(new Date(Date.UTC(expYear, expMonth - 1, 1)));
  return `${w.month} ${w.year}`;
}
