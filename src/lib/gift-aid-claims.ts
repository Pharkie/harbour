// Gift Aid claims: HMRC's donations schedule, row by row, and the shapes the
// Gift Aid report's claims panel reads. Pure and client-safe: the service builds
// the schedule from these, and the admin island reads the types.

import { POSTCODE_RE, normalisePostcode } from "./work-locations";

/**
 * The columns of the donations table in HMRC's Gift Aid donations schedule
 * (the Charities Online spreadsheet), in its order and in its words. The
 * spreadsheet numbers its own rows in Item, so the file's rows paste straight
 * in from its first row.
 */
export const HMRC_SCHEDULE_COLUMNS = [
  "Item",
  "Title",
  "First name",
  "Last name",
  "House name or number",
  "Postcode",
  "Aggregated donations",
  "Sponsored event",
  "Donation date",
  "Amount",
] as const;

/** The schedule's character limits, per column. */
const TITLE_MAX = 4;
const NAME_MAX = 35;
const HOUSE_MAX = 40;

/** Titles a donor may type in front of their name. Each fits the schedule's
 *  four characters once its full stop is dropped. */
const TITLES = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "prof", "rev", "revd", "sir", "dame", "lady", "lord"]);

const cap = (s: string, n: number): string => s.slice(0, n).trim();

/**
 * The declared name as the schedule's Title, First name and Last name.
 *
 * The first name takes no spaces (the schedule's rule), so it is the first word
 * and anything after it is the last name. When the donor's own record holds the
 * pair and they make up the declared name, the record's last name is used, so
 * "Mary Ann" + "Hart" files as Mary, Hart rather than Mary, Ann Hart. A hyphen
 * in a last name becomes a space, as HMRC asks.
 */
export function scheduleName(
  declared: string,
  person?: { firstName?: string | null; lastName?: string | null } | null,
): { title: string; first: string; last: string } {
  const words = declared.trim().split(/\s+/).filter(Boolean);
  let title = "";
  const lead = words[0]?.replace(/\.$/, "") ?? "";
  if (words.length > 2 && TITLES.has(lead.toLowerCase())) {
    title = lead;
    words.shift();
  }
  const same = (a: string, b: string) => a.toLowerCase().replace(/\s+/g, " ") === b.toLowerCase().replace(/\s+/g, " ");
  const pFirst = person?.firstName?.trim() ?? "";
  const pLast = person?.lastName?.trim() ?? "";
  let first: string;
  let last: string;
  if (pFirst && pLast && same(words.join(" "), `${pFirst} ${pLast}`)) {
    first = pFirst.split(/\s+/)[0]!;
    last = pLast;
  } else if (words.length === 1) {
    // One name: the schedule's Last name, which HMRC matches on.
    first = "";
    last = words[0]!;
  } else {
    first = words[0] ?? "";
    last = words.slice(1).join(" ");
  }
  return { title: cap(title, TITLE_MAX), first: cap(first, NAME_MAX), last: cap(last.replace(/-/g, " "), NAME_MAX) };
}

/** The UK postcode in the schedule's form (upper case, one space), or null for
 *  an address HMRC treats as outside the UK: abroad, and the Isle of Man and the
 *  Channel Islands, whose postcodes the schedule must not carry. */
export function ukSchedulePostcode(postcode: string | null | undefined): string | null {
  const compact = normalisePostcode(postcode ?? "").replace(/\s+/g, "");
  if (!POSTCODE_RE.test(compact) || /^(IM|JE|GY)\d/.test(compact)) return null;
  return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

/** Cut to the schedule's limit at a word, so a long address ends on a whole word. */
function fitHouse(s: string): string {
  const t = s.trim();
  if (t.length <= HOUSE_MAX) return t;
  const cut = t.slice(0, HOUSE_MAX + 1);
  const at = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf(","));
  return (at > 0 ? cut.slice(0, at) : t.slice(0, HOUSE_MAX)).replace(/[,\s]+$/, "");
}

/**
 * The schedule's House name or number: the number at the start of the first
 * line ("14 Wrenfold Lane" files as 14), or the first line itself when it is a
 * name ("Rose Cottage"). A donor outside the UK files their address here, with
 * X for the postcode.
 */
export function scheduleHouse(address: string, uk: boolean, postcode?: string | null): string {
  if (!uk) return fitHouse([address, postcode?.trim()].filter(Boolean).join(", "));
  const line1 = address.split(",")[0]?.trim() ?? "";
  const n = /^(\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)?)(?=[\s,]|$)/i.exec(line1);
  return fitHouse(n ? n[1]!.replace(/\s+/g, "") : line1);
}

/** "2026-10-07" → "07/10/26", the schedule's DD/MM/YY. */
export function scheduleDate(dayKey: string): string {
  const [y, m, d] = dayKey.split("-");
  return `${d}/${m}/${(y ?? "").slice(-2)}`;
}

/** Pennies → "25.00": two places and no £ sign, as the schedule asks. */
export const scheduleAmount = (pennies: number): string => (pennies / 100).toFixed(2);

/** One donation as the claim files it. */
export type ScheduleDonation = {
  declarantName: string;
  /** The donor's record, when the declaration is linked to one. */
  person?: { firstName?: string | null; lastName?: string | null } | null;
  address: string;
  postcode: string | null;
  /** The London day the gift was made. */
  donatedOn: string;
  amountPennies: number;
};

/** One row of the schedule's donations table, Item first. Aggregated donations
 *  and Sponsored event are left blank: each row is one donor's own gift. */
export function scheduleRow(item: number, d: ScheduleDonation): string[] {
  const { title, first, last } = scheduleName(d.declarantName, d.person);
  const postcode = ukSchedulePostcode(d.postcode);
  return [
    String(item),
    title,
    first,
    last,
    scheduleHouse(d.address, postcode !== null, d.postcode),
    postcode ?? "X",
    "",
    "",
    scheduleDate(d.donatedOn),
    scheduleAmount(d.amountPennies),
  ];
}

/** A claim the Society has filed, as the report lists it. */
export type GiftAidClaim = {
  id: string;
  /** Day keys, "2026-10-07". */
  filedOn: string;
  coversUpTo: string;
  hmrcReference: string | null;
  donationCount: number;
  amountPennies: number;
  reclaimPennies: number;
};

/** What a claim covering donations up to `upTo` would carry. */
export type GiftAidNextClaim = {
  upTo: string;
  /** The last day a claim may cover: yesterday, so a gift made while the
   *  schedule is being filed cannot be marked as filed without being in it. */
  latestUpTo: string;
  donationCount: number;
  amountPennies: number;
  reclaimPennies: number;
  /** The schedule's "Earliest donation date in the period of claim". */
  earliestOn: string | null;
};

/** Gifts worth less now than the claim that carried them said (a refund, whole
 *  or part, after filing): HMRC was claimed on the difference, so the next
 *  claim can be adjusted. `refundedPennies` is that difference. */
export type GiftAidRefundedAfterClaiming = { count: number; refundedPennies: number; reclaimPennies: number };

/** A schedule downloaded and not yet recorded as filed. */
export type GiftAidScheduleDownloaded = {
  /** The 8 characters at the end of its file name. */
  code: string;
  coversUpTo: string;
  donationCount: number;
  amountPennies: number;
  reclaimPennies: number;
  downloadedAt: string;
};

export type GiftAidClaimsView = {
  next: GiftAidNextClaim;
  claims: GiftAidClaim[];
  /** Downloaded, not yet recorded, newest first: what "Mark as filed" picks from. */
  schedules: GiftAidScheduleDownloaded[];
  refundedAfterClaiming: GiftAidRefundedAfterClaiming;
};
