import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { appSettings, contributions, paymentDisputes, giftAidClaims, giftAidDeclarations, giftAidScheduleItems, giftAidSchedules, members } from "../db/schema/index.js";
import { UK_CANONICAL } from "../lib/countries.js";
import { toCsv } from "../lib/csv.js";
import { londonDayKey, londonDayRange, pounds, shiftDayKey, shortDayKey } from "../lib/format.js";
import {
  GIFT_AID_WORDING_VERSION,
  declarantDetailsComplete,
  giftAidDeclaration,
  giftAidPennies,
  isGiftAidWordingVersion,
  tidyDeclarantPostcode,
  type DeclarantDetails,
  type GiftAidAsk,
} from "../lib/gift-aid.js";
import { HMRC_SCHEDULE_COLUMNS, scheduleRow, type GiftAidClaim, type GiftAidClaimsView, type GiftAidScheduleDownloaded } from "../lib/gift-aid-claims.js";
import { UUID_RE } from "../lib/ids.js";
import { POSTCODE_RE } from "../lib/work-locations.js";
import { recordAudit } from "./audit.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";

/**
 * Gift Aid: recording what a donor declared, and keeping that apart from what we
 * have actually claimed.
 *
 * Three rules live here rather than in a form, because a form is not where a rule
 * belongs when money and HMRC are involved:
 *
 *  1. CLAIMING IS GATED ON AN HMRC REFERENCE. With none set, no declaration is
 *     collected anywhere. Gathering tax declarations we have no means to file
 *     would be asking people to make a statement about their own tax position for
 *     nothing.
 *  2. A DECLARATION ONLY ATTACHES TO A DONATION. Gift Aid cannot be claimed on an
 *     event ticket — the attendee gets a place in return, so it is a purchase.
 *     Refused here, and the database refuses it again.
 *  3. DECLARED IS NOT CLAIMED. Recording a declaration never puts it in a claim.
 *     Only recording a claim as filed with HMRC does (`fileGiftAidClaim`).
 */

/** The charity's HMRC reference, or null when Gift Aid is not configured. */
export async function giftAidReference(): Promise<string | null> {
  const [row] = await db.select({ ref: appSettings.giftAidHmrcReference }).from(appSettings).limit(1);
  return row?.ref?.trim() || null;
}

/**
 * Is Gift Aid open for business? Every donation form asks this before it renders
 * a declaration, so that "not configured" is one decision in one place rather
 * than a condition each form remembers.
 */
export async function giftAidEnabled(): Promise<boolean> {
  return (await giftAidReference()) !== null;
}

export type DeclarationInput = {
  /** MUST be a contribution of type `donation`. */
  contributionId: string;
  /** The declarant's person. Left out, it is whoever the gift is from: a guest
   *  booker is a person from the moment they book, and a signed-out gift is
   *  linked to one when it settles (services/stripe.ts). */
  memberId?: string | null;
  /** As declared, on the day — not looked up later. HMRC needs both to claim. */
  name: string;
  address: string;
  postcode?: string | null;
};

export type DeclarationResult =
  | { ok: true; id: string }
  | { ok: false; reason: "not_configured" | "not_found" | "not_a_donation" | "already_declared" | "incomplete" };

/**
 * Record a Gift Aid declaration against a donation.
 *
 * Never puts it in a claim: a declaration is the donor's statement, and a claim
 * is a separate act we perform later. Conflating them is how a charity reports income
 * it has not received.
 */
export async function recordDeclaration(input: DeclarationInput): Promise<DeclarationResult> {
  if (!(await giftAidEnabled())) return { ok: false, reason: "not_configured" };

  const name = input.name.trim();
  const address = input.address.trim();
  // HMRC needs a name and a home address; without both the claim cannot be filed,
  // so an incomplete declaration is refused rather than stored to fail later.
  if (!name || !address) return { ok: false, reason: "incomplete" };

  const [c] = await db
    .select({ id: contributions.id, type: contributions.type, memberId: contributions.memberId })
    .from(contributions)
    .where(eq(contributions.id, input.contributionId))
    .limit(1);
  if (!c) return { ok: false, reason: "not_found" };
  // THE RULE, at the only place that can enforce it before the write.
  if (c.type !== "donation") return { ok: false, reason: "not_a_donation" };

  const [existing] = await db
    .select({ id: giftAidDeclarations.id })
    .from(giftAidDeclarations)
    .where(eq(giftAidDeclarations.contributionId, c.id))
    .limit(1);
  if (existing) return { ok: false, reason: "already_declared" };

  const [row] = await db
    .insert(giftAidDeclarations)
    .values({
      contributionId: c.id,
      memberId: input.memberId ?? c.memberId,
      declarantName: name,
      declarantAddress: address,
      declarantPostcode: input.postcode?.trim() ? tidyDeclarantPostcode(input.postcode) : null,
      // The wording every form shows. Forms and this module deploy together, so
      // what the donor read is the current wording.
      wordingVersion: GIFT_AID_WORDING_VERSION,
    })
    .returning({ id: giftAidDeclarations.id });
  return { ok: true, id: row!.id };
}

/**
 * The name and home address we hold for a member, when they are enough to claim
 * on: a first address line, and a full UK postcode or a country outside the UK.
 * A WordPress-era district ("N5") is not a postcode HMRC will take, so a member
 * holding only that is asked, as a member with no address is.
 */
async function heldDeclarant(memberId: string): Promise<{ name: string; address: string; postcode: string | null } | null> {
  const [m] = await db
    .select({
      first: members.firstName,
      last: members.lastName,
      address: members.address,
      addressLine2: members.addressLine2,
      town: members.town,
      postcode: members.postcode,
      country: members.country,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!m?.address?.trim()) return null;
  const postcode = m.postcode?.trim() || null;
  const abroad = !!m.country?.trim() && m.country.trim() !== UK_CANONICAL;
  if (!(postcode && POSTCODE_RE.test(postcode)) && !abroad) return null;
  const lines = [m.address, m.addressLine2, m.town, abroad ? m.country : null].map((x) => (x ?? "").trim()).filter(Boolean);
  return { name: `${m.first ?? ""} ${m.last ?? ""}`.trim(), address: lines.join(", "), postcode };
}

/**
 * Declare on behalf of a signed-in member, using the home address already on
 * their record.
 *
 * HMRC needs the donor's name and home address to claim, and asking for them
 * again when we hold them is a form nobody should have to fill twice. The values
 * are COPIED here, not referenced: a claim filed months later must carry what
 * was true when the donor declared, not whatever the address has since become.
 *
 * Refuses when we hold no address good enough to claim on. A declaration we
 * cannot file is worse than no declaration: it tells the donor we are claiming
 * when we are not. The forms ask such a member for one (`giftAidAskFor`).
 */
export async function declareForMember(
  contributionId: string,
  memberId: string,
): Promise<DeclarationResult | { ok: false; reason: "no_address" }> {
  const [exists] = await db.select({ id: members.id }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!exists) return { ok: false, reason: "not_found" };
  const held = await heldDeclarant(memberId);
  if (!held) return { ok: false, reason: "no_address" };
  return recordDeclaration({ contributionId, memberId, ...held });
}

/**
 * What a donation form must ask this donor for before they can declare. The
 * page asks once, as it renders, and the route asks again before it writes
 * anything, so the two cannot disagree about what was needed.
 */
export async function giftAidAskFor(actor: Actor): Promise<GiftAidAsk> {
  if (!actor?.id) return "name-and-address";
  return (await heldDeclarant(actor.id)) ? "nothing" : "address";
}

/** True when the donor has given everything `giftAidAskFor` asks of them. */
export async function declarantDetailsReady(actor: Actor, details: DeclarantDetails): Promise<boolean> {
  return declarantDetailsComplete(await giftAidAskFor(actor), details);
}

/**
 * Record the declaration a donor made on a gift: from the address we hold for a
 * signed-in member, or from what the donor typed beside the tick.
 *
 * A guest is declared against the gift's own person (see `recordDeclaration`).
 * A member with no usable address on file gives one on the form; their name is
 * the one on their record.
 */
export async function declareGiftAid(
  contributionId: string,
  actor: Actor,
  details: DeclarantDetails,
): Promise<DeclarationResult | { ok: false; reason: "no_address" }> {
  if (actor?.id && (await heldDeclarant(actor.id))) return declareForMember(contributionId, actor.id);
  let name = details.name?.trim() ?? "";
  if (actor?.id) {
    const [m] = await db.select({ first: members.firstName, last: members.lastName }).from(members).where(eq(members.id, actor.id)).limit(1);
    name = `${m?.first ?? ""} ${m?.last ?? ""}`.trim() || name;
  }
  if (!details.postcode?.trim()) return { ok: false, reason: "incomplete" };
  return recordDeclaration({
    contributionId,
    memberId: actor?.id ?? undefined,
    name,
    address: details.address ?? "",
    postcode: details.postcode,
  });
}

export type GiftAidTotals = {
  /** Declarations the donor has made. */
  declaredCount: number;
  /** The people who made them: a member once, and a donor with no account
   *  once per name and postcode they declared with. */
  donorCount: number;
  declaredPennies: number;
  /** What we would reclaim on those, at 25p per £1. */
  reclaimablePennies: number;
  /** What the claims filed with HMRC carried, as filed. */
  claimedCount: number;
  claimedPennies: number;
  claimedReclaimPennies: number;
  /** Declared and in no filed claim. */
  unclaimedCount: number;
  unclaimedPennies: number;
  unclaimedReclaimPennies: number;
  /** Null when Gift Aid isn't configured — the caller shows nothing, not zeroes. */
  reference: string | null;
};

/**
 * What a gift is worth to claim on: what was paid less what has been refunded.
 * A partial refund (a Dashboard refund spread over a booking and its gift, or
 * of a plain donation) leaves the row `succeeded` with `refund_amount_pennies`
 * set; a full one makes it `refunded`, which the queries below leave out.
 */
const netPennies = sql<number>`greatest(${contributions.amountPennies} - coalesce(${contributions.refundAmountPennies}, 0), 0)`;

/** The London day a gift was made, "2026-10-07": the schedule's donation date. */
const donatedOn = sql<string>`to_char(coalesce(${contributions.settledAt}, ${contributions.createdAt}) at time zone 'Europe/London', 'YYYY-MM-DD')`;

/**
 * Declared, filed and still to claim, side by side and never added together.
 *
 * Only SUCCEEDED donations count: a pending or failed payment has no gift to
 * reclaim on, and counting it would overstate what HMRC owes us. Declared and
 * still to claim are net of refunds; filed is what the claims carried, so a
 * refund made after filing does not rewrite it.
 */
export async function giftAidTotals(actor: Actor): Promise<GiftAidTotals> {
  assertCan(actor, "money", "read");
  const reference = await giftAidReference();

  const [row] = await db
    .select({
      declaredCount: sql<number>`count(*)::int`,
      donorCount: sql<number>`count(distinct coalesce(${giftAidDeclarations.memberId}::text, lower(trim(${giftAidDeclarations.declarantName})) || '|' || lower(replace(coalesce(${giftAidDeclarations.declarantPostcode}, ''), ' ', ''))))::int`,
      declaredPennies: sql<number>`coalesce(sum(${netPennies}), 0)::int`,
      unclaimedCount: sql<number>`count(*) filter (where ${giftAidDeclarations.claimId} is null and ${netPennies} > 0 and ${noRefundWaiting})::int`,
      unclaimedPennies: sql<number>`coalesce(sum(${netPennies}) filter (where ${giftAidDeclarations.claimId} is null and ${noRefundWaiting}), 0)::int`,
    })
    .from(giftAidDeclarations)
    .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
    .where(eq(contributions.status, "succeeded"));
  const [filed] = await db
    .select({
      count: sql<number>`coalesce(sum(${giftAidClaims.donationCount}), 0)::int`,
      pennies: sql<number>`coalesce(sum(${giftAidClaims.amountPennies}), 0)::int`,
    })
    .from(giftAidClaims);

  const declaredPennies = Number(row?.declaredPennies ?? 0);
  const claimedPennies = Number(filed?.pennies ?? 0);
  const unclaimedPennies = Number(row?.unclaimedPennies ?? 0);
  return {
    declaredCount: Number(row?.declaredCount ?? 0),
    donorCount: Number(row?.donorCount ?? 0),
    declaredPennies,
    // Floor, as in lib/gift-aid.ts: over-claiming is the error that matters.
    reclaimablePennies: giftAidPennies(declaredPennies),
    claimedCount: Number(filed?.count ?? 0),
    claimedPennies,
    claimedReclaimPennies: giftAidPennies(claimedPennies),
    unclaimedCount: Number(row?.unclaimedCount ?? 0),
    unclaimedPennies,
    unclaimedReclaimPennies: giftAidPennies(unclaimedPennies),
    reference,
  };
}

// ── Claims ───────────────────────────────────────────────────────────────────

/** "2026-10-07", and a real day: `2026-02-30` and `2026-13-01` are refused. */
const isDayKey = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/**
 * The last day a claim may cover: yesterday, in London.
 *
 * The schedule is downloaded, filed with HMRC, and only then marked as filed.
 * A claim reaching today would mark a gift made in between as filed when the
 * schedule never carried it; ending at yesterday, the two always cover the
 * same donations.
 */
export function latestClaimableDay(now: Date = new Date()): string {
  return shiftDayKey(londonDayKey(now), -1);
}

/** When the gift settled: `settled_at`, or `created_at` on a row from before it existed.
 *  A donation Session lives 24 hours, so the two can be a day apart. */
const settledAt = sql`coalesce(${contributions.settledAt}, ${contributions.createdAt})`;

/** No refund still owed or unconfirmed: what a gift is worth is not known
 *  until that is settled. */
const noRefundWaiting = sql`(${contributions.refundNote} is null and ${contributions.metadata}->'refundUnconfirmed' is null)`;

/** Declared, settled, worth something, in no claim, settled on or before
 *  `upTo`, and with no refund waiting. */
function claimable(upTo: string) {
  const { endExclusive } = londonDayRange(upTo, upTo);
  return and(
    isNull(giftAidDeclarations.claimId),
    sql`not exists (select 1 from ${paymentDisputes} where ${paymentDisputes.paymentIntentId} = ${contributions.stripePaymentIntentId} and ${paymentDisputes.outcome} in ('open', 'awaiting_payment'))`,
    eq(contributions.status, "succeeded"),
    noRefundWaiting,
    sql`${settledAt} < ${endExclusive.toISOString()}::timestamptz`,
    sql`${netPennies} > 0`,
  );
}

function upToOrRefuse(upTo: unknown): string {
  if (!isDayKey(upTo)) throw new ServiceError("invalid", "Choose the last day of donations the claim covers.");
  if (upTo > latestClaimableDay()) throw new ServiceError("invalid", "A claim can cover donations up to yesterday.");
  return upTo;
}

const toSchedule = (r: typeof giftAidSchedules.$inferSelect): GiftAidScheduleDownloaded => ({
  code: r.code,
  coversUpTo: r.coversUpTo,
  donationCount: r.donationCount,
  amountPennies: r.amountPennies,
  reclaimPennies: giftAidPennies(r.amountPennies),
  downloadedAt: r.createdAt.toISOString(),
});

const toClaim = (r: typeof giftAidClaims.$inferSelect): GiftAidClaim => ({
  id: r.id,
  filedOn: r.filedOn,
  coversUpTo: r.coversUpTo,
  hmrcReference: r.hmrcReference,
  donationCount: r.donationCount,
  amountPennies: r.amountPennies,
  reclaimPennies: giftAidPennies(r.amountPennies),
});

/**
 * What a schedule covers: how many gifts, their total, and a short code over the
 * day it covers up to and each declaration with the amount it carries. The code
 * names the schedule stored at download (`giftAidSchedules`).
 */
export type ScheduleCoverage = { count: number; amountPennies: number; code: string };

function coverageOf(upTo: string, rows: { id: string; pennies: number | string }[]): ScheduleCoverage {
  const lines = rows.map((r) => `${r.id}:${Number(r.pennies)}`).sort();
  return {
    count: rows.length,
    amountPennies: rows.reduce((a, r) => a + Number(r.pennies), 0),
    code: createHash("sha256").update(`${upTo}\n${lines.join("\n")}`).digest("hex").slice(0, 8),
  };
}

/**
 * The claims panel on the Gift Aid report: what a claim up to `upTo` would
 * carry (yesterday when none is chosen, or one past it is), and every claim
 * filed, newest first.
 */
export async function giftAidClaimsView(actor: Actor, upTo?: string | null): Promise<GiftAidClaimsView> {
  assertCan(actor, "money", "read");
  const latestUpTo = latestClaimableDay();
  const day = isDayKey(upTo) && upTo <= latestUpTo ? upTo : latestUpTo;
  const [next] = await db
    .select({
      count: sql<number>`count(*)::int`,
      pennies: sql<number>`coalesce(sum(${netPennies}), 0)::int`,
      earliest: sql<string | null>`to_char(min(${settledAt}) at time zone 'Europe/London', 'YYYY-MM-DD')`,
    })
    .from(giftAidDeclarations)
    .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
    .where(claimable(day));
  const claims = await db.select().from(giftAidClaims).orderBy(desc(giftAidClaims.filedOn), desc(giftAidClaims.createdAt));
  // A refund after filing is never written back into the claim (it is what HMRC
  // was sent); what a claim carried for a gift, less what the gift is worth now,
  // is listed here so the next claim can be adjusted. Part and full refunds alike.
  const [refunded] = await db
    .select({
      count: sql<number>`count(*)::int`,
      pennies: sql<number>`coalesce(sum(${giftAidDeclarations.claimedPennies} - ${netPennies}), 0)::int`,
    })
    .from(giftAidDeclarations)
    .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
    .where(and(isNotNull(giftAidDeclarations.claimId), sql`${giftAidDeclarations.claimedPennies} > ${netPennies}`));
  const refundedPennies = Number(refunded?.pennies ?? 0);
  const schedulesRows = await db
    .select()
    .from(giftAidSchedules)
    .where(
      and(
        isNull(giftAidSchedules.claimId),
        // One with a gift already in a claim can't be recorded: left out.
        sql`not exists (select 1 from ${giftAidScheduleItems} i join ${giftAidDeclarations} d on d.id = i.declaration_id where i.schedule_id = ${giftAidSchedules.id} and d.claim_id is not null)`,
      ),
    )
    .orderBy(desc(giftAidSchedules.createdAt));
  const pennies = Number(next?.pennies ?? 0);
  return {
    next: {
      upTo: day,
      latestUpTo,
      donationCount: Number(next?.count ?? 0),
      amountPennies: pennies,
      reclaimPennies: giftAidPennies(pennies),
      earliestOn: next?.earliest ?? null,
    },
    claims: claims.map(toClaim),
    schedules: schedulesRows.map(toSchedule),
    refundedAfterClaiming: { count: Number(refunded?.count ?? 0), refundedPennies, reclaimPennies: giftAidPennies(refundedPennies) },
  };
}

/**
 * HMRC's donations schedule for a claim covering donations up to `upTo`: one row
 * per gift, oldest first, in the columns and formats of HMRC's own spreadsheet
 * (lib/gift-aid-claims.ts), to paste into it and file through Charities Online.
 *
 * Money-read, as the report is. It carries every declarant's name and home
 * address out of Harbour, so the file and its Activity line are one operation.
 */
export async function giftAidSchedule(actor: Actor, upTo: string): Promise<{ filename: string; csv: string; count: number; amountPennies: number; code: string }> {
  assertCan(actor, "money", "read");
  const day = upToOrRefuse(upTo);
  const rows = await db
    .select({
      id: giftAidDeclarations.id,
      declarantName: giftAidDeclarations.declarantName,
      address: giftAidDeclarations.declarantAddress,
      postcode: giftAidDeclarations.declarantPostcode,
      firstName: members.firstName,
      lastName: members.lastName,
      donatedOn,
      amountPennies: netPennies,
    })
    .from(giftAidDeclarations)
    .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
    .leftJoin(members, eq(members.id, giftAidDeclarations.memberId))
    .where(claimable(day))
    .orderBy(asc(settledAt), asc(giftAidDeclarations.id));
  if (rows.length === 0) throw new ServiceError("invalid", "No donations to claim up to that day.");
  const cover = coverageOf(day, rows.map((r) => ({ id: r.id, pennies: r.amountPennies })));
  // Kept as downloaded: the claim is recorded against this, not against whatever
  // is claimable on the day it is recorded. The same gifts at the same amounts
  // are the same schedule.
  await db.transaction(async (tx) => {
    const [made] = await tx
      .insert(giftAidSchedules)
      .values({ code: cover.code, coversUpTo: day, donationCount: cover.count, amountPennies: cover.amountPennies })
      .onConflictDoNothing()
      .returning({ id: giftAidSchedules.id });
    if (made) await tx.insert(giftAidScheduleItems).values(rows.map((r) => ({ scheduleId: made.id, declarationId: r.id, pennies: Number(r.amountPennies) })));
  });

  const csv = toCsv(
    HMRC_SCHEDULE_COLUMNS,
    rows.map((r, i) =>
      scheduleRow(i + 1, {
        declarantName: r.declarantName,
        person: { firstName: r.firstName, lastName: r.lastName },
        address: r.address,
        postcode: r.postcode,
        donatedOn: r.donatedOn,
        amountPennies: Number(r.amountPennies),
      }),
    ),
  );
  await recordAudit({ actor, action: "export.gift_aid_schedule", detail: { donationsUpTo: day, rows: rows.length, scheduleCode: cover.code } });
  return { filename: `gift-aid-schedule-to-${day}-${cover.code}.csv`, csv, count: cover.count, amountPennies: cover.amountPennies, code: cover.code };
}

/** `scheduleCode`: the code of the schedule that was filed, from its file name.
 *  `upTo`, when given, must be the day that schedule covers. */
export type FileClaimInput = { filedOn?: unknown; upTo?: unknown; hmrcReference?: unknown; scheduleCode?: unknown };

type Q = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `filedOn` as a day that can be recorded (the real call and the dry run share this). */
function filedOnOrRefuse(filedOn: unknown): string {
  if (!isDayKey(filedOn)) throw new ServiceError("invalid", "Choose the day the claim was filed.");
  if (filedOn > londonDayKey(new Date())) throw new ServiceError("invalid", "The day it was filed can’t be in the future.");
  return filedOn;
}

/**
 * The stored schedule a code names and what it carried (from its stored gifts,
 * not the header), or the plain refusal for why it can't be recorded: no code,
 * unknown, recorded already, another last day, filed before it, or a gift on it
 * already in another claim.
 */
async function scheduleToRecord(q: Q, code: unknown, upTo: unknown, filedOn: unknown) {
  const filed = filedOnOrRefuse(filedOn);
  if (typeof code !== "string" || !code.trim()) throw new ServiceError("invalid", "Say which schedule was filed: its code is at the end of the file’s name.");
  const [sch] = await q.select().from(giftAidSchedules).where(eq(giftAidSchedules.code, code.trim().toLowerCase())).limit(1);
  if (!sch) throw new ServiceError("invalid", "No downloaded schedule has that code. Download the HMRC schedule in Harbour first.");
  if (sch.claimId) throw new ServiceError("invalid", "That schedule has already been recorded as filed.");
  if (upTo != null && upTo !== "" && upTo !== sch.coversUpTo) throw new ServiceError("invalid", "That schedule covers a different last day.");
  if (filed < sch.coversUpTo) throw new ServiceError("invalid", "A claim can’t be filed before the last day it covers.");
  const items = await q.select().from(giftAidScheduleItems).where(eq(giftAidScheduleItems.scheduleId, sch.id));
  const taken = items.length
    ? await q
        .select({ id: giftAidDeclarations.id })
        .from(giftAidDeclarations)
        .where(and(inArray(giftAidDeclarations.id, items.map((i) => i.declarationId)), isNotNull(giftAidDeclarations.claimId)))
        .limit(1)
    : [];
  if (taken.length) throw new ServiceError("invalid", "Some gifts on that schedule are already in another claim. Download the schedule again.");
  if (items.length === 0) throw new ServiceError("invalid", "Nothing is left on that schedule to record. Download it again.");
  return { sch, filedOn: filed, items, count: items.length, amountPennies: items.reduce((a, i) => a + i.pennies, 0) };
}

/** What recording this schedule would carry, or why it can't be (the dry run). */
export async function giftAidScheduleToRecord(actor: Actor, code: unknown, upTo: unknown, filedOn: unknown): Promise<GiftAidScheduleDownloaded> {
  assertCan(actor, "money", "edit");
  const r = await scheduleToRecord(db, code, upTo, filedOn);
  return { ...toSchedule(r.sch), donationCount: r.count, amountPennies: r.amountPennies, reclaimPennies: giftAidPennies(r.amountPennies) };
}

/**
 * Record a claim as filed with HMRC: every declaration on the schedule that was
 * filed is marked as covered by it, and stops counting as still to claim.
 *
 * RECORDED AS THE SCHEDULE WAS FILED. The schedule is stored when it is
 * downloaded (`giftAidSchedule`), and the claim names it by its code: its gifts
 * are marked at the amounts it carried, so the record equals what HMRC was sent
 * even if a gift was refunded since. (What that over-claimed shows on the report
 * as refunded after claiming.) A schedule is recorded once.
 *
 * Money-edit: the Treasurer's. The declarations and their payments are locked
 * while they are marked, so two filings cannot both take one gift.
 */
export async function fileGiftAidClaim(actor: Actor, input: FileClaimInput): Promise<GiftAidClaim> {
  assertCan(actor, "money", "edit");
  const reference = typeof input.hmrcReference === "string" ? input.hmrcReference.trim().slice(0, 100) || null : null;

  const claim = await db.transaction(async (tx) => {
    const { sch, filedOn, items, count, amountPennies } = await scheduleToRecord(tx, input.scheduleCode, input.upTo, input.filedOn);
    const ids = items.map((i) => i.declarationId);
    const locked = await tx
      .select({ id: giftAidDeclarations.id, claimId: giftAidDeclarations.claimId })
      .from(giftAidDeclarations)
      .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
      .where(inArray(giftAidDeclarations.id, ids))
      .for("update", { of: [giftAidDeclarations, contributions] });
    if (locked.length !== ids.length || locked.some((l) => l.claimId)) {
      throw new ServiceError("invalid", "Some gifts on that schedule are already in another claim. Download the schedule again.");
    }
    const [row] = await tx
      .insert(giftAidClaims)
      .values({
        filedOn,
        coversUpTo: sch.coversUpTo,
        hmrcReference: reference,
        donationCount: count,
        amountPennies,
        scheduleCode: sch.code,
      })
      .returning();
    await tx.execute(sql`
      update ${giftAidDeclarations} d set claim_id = ${row!.id}, claimed_pennies = i.pennies
      from ${giftAidScheduleItems} i
      where i.schedule_id = ${sch.id} and i.declaration_id = d.id`);
    await tx.update(giftAidSchedules).set({ claimId: row!.id }).where(eq(giftAidSchedules.id, sch.id));
    return row!;
  });

  await recordAudit({
    actor,
    action: "gift_aid.claim_filed",
    subjectLabel: `Donations up to ${shortDayKey(claim.coversUpTo)}`,
    detail: { filedOn: claim.filedOn, scheduleCode: claim.scheduleCode, hmrcReference: reference, donations: claim.donationCount, value: pounds(claim.amountPennies) },
  });
  return toClaim(claim);
}

/**
 * Remove a claim recorded by mistake. Its declarations go back to still to
 * claim (the foreign key sets them free), and the Activity line keeps what the
 * claim said.
 */
export async function removeGiftAidClaim(actor: Actor, id: string): Promise<void> {
  assertCan(actor, "money", "edit");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "No such claim.");
  const gone = await db.transaction(async (tx) => {
    // The foreign keys free its gifts and its schedule; what it carried goes with it.
    await tx.update(giftAidDeclarations).set({ claimedPennies: null }).where(eq(giftAidDeclarations.claimId, id));
    const [g] = await tx.delete(giftAidClaims).where(eq(giftAidClaims.id, id)).returning();
    return g;
  });
  if (!gone) throw new ServiceError("not_found", "No such claim.");
  await recordAudit({
    actor,
    action: "gift_aid.claim_removed",
    subjectLabel: `Donations up to ${shortDayKey(gone.coversUpTo)}`,
    detail: { filedOn: gone.filedOn, hmrcReference: gone.hmrcReference, donations: gone.donationCount, value: pounds(gone.amountPennies) },
  });
}

export type DeclarationRecord = {
  declaredAt: Date;
  name: string;
  address: string;
  postcode: string | null;
  /** The words the donor agreed to, for this gift, in the wording they read. */
  wording: string;
  /** The day the claim that covered it was filed ("2026-10-07"), and HMRC's
   *  reference for it; null until it is in a filed claim. */
  claimFiledOn: string | null;
  claimReference: string | null;
};

/**
 * The declaration on one gift, as declared: what the treasurer files a claim
 * from. Money-read, as the report is, because it names the declarant and their
 * home address.
 */
export async function declarationOn(actor: Actor, contributionId: string): Promise<DeclarationRecord | null> {
  assertCan(actor, "money", "read");
  const [r] = await db
    .select({
      declaredAt: giftAidDeclarations.declaredAt,
      name: giftAidDeclarations.declarantName,
      address: giftAidDeclarations.declarantAddress,
      postcode: giftAidDeclarations.declarantPostcode,
      wordingVersion: giftAidDeclarations.wordingVersion,
      claimFiledOn: giftAidClaims.filedOn,
      claimReference: giftAidClaims.hmrcReference,
      amountPennies: contributions.amountPennies,
    })
    .from(giftAidDeclarations)
    .innerJoin(contributions, eq(contributions.id, giftAidDeclarations.contributionId))
    .leftJoin(giftAidClaims, eq(giftAidClaims.id, giftAidDeclarations.claimId))
    .where(eq(giftAidDeclarations.contributionId, contributionId))
    .limit(1);
  if (!r) return null;
  return {
    declaredAt: r.declaredAt,
    name: r.name,
    address: r.address,
    postcode: r.postcode,
    // An unknown key would be a wording this build never shipped; say so plainly
    // rather than print a different wording as if it were the one agreed to.
    wording: isGiftAidWordingVersion(r.wordingVersion) ? giftAidDeclaration(r.amountPennies, r.wordingVersion) : `Wording ${r.wordingVersion}`,
    claimFiledOn: r.claimFiledOn,
    claimReference: r.claimReference,
  };
}
