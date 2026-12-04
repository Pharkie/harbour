import { and, eq, exists, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, memberships } from "../db/schema/index.js";
import { toCsv } from "../lib/csv.js";
import { oneLine, plain } from "../lib/export-format.js";
import { londonDayKey } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";
import { canOpenReport, POSTAL_LIST } from "../lib/reports.js";
import { recordAudit } from "./audit.js";
import { ServiceError, type Actor } from "./authz.js";
import type { ExportResult } from "./exports.js";
import { effectiveCountrySql } from "./home-address.js";
import { liveMembership } from "./membership-check.js";
import { NEWSLETTER } from "../lib/modules.js";

// The newsletter postal list: the name and postal address of every
// active member, for the mailing house.
//
// 🛑 NAME AND ADDRESS, NOTHING ELSE. The file goes to a third party, so no
// email, phone, member number or tier rides along.
//
// "Active" is `liveMembership`, the predicate behind the Membership breakdown's
// "Active members" figure, so the list and the figure count the same people
// (one row per person, where the figure counts membership rows).

export const POSTAL_LIST_HEADER = ["Name", "Address line 1", "Address line 2", "Town", "Postcode", "Country"] as const;

export type PostalListRow = {
  name: string;
  address1: string;
  address2: string;
  town: string;
  postcode: string;
  country: string;
  /** The People list's surname order; never shown. */
  sortLast: string;
  sortFirst: string;
};

/**
 * Can the mailing house post to this row? A first address line is the line a
 * letter cannot go without; a town or postcode alone places a member on the
 * map but does not deliver to them.
 */
export const hasPostalAddress = (r: Pick<PostalListRow, "address1">): boolean => r.address1 !== "";

const bySurname = (a: PostalListRow, b: PostalListRow): number =>
  a.sortLast.localeCompare(b.sortLast, "en-GB", { sensitivity: "base" }) ||
  a.sortFirst.localeCompare(b.sortFirst, "en-GB", { sensitivity: "base" }) ||
  a.name.localeCompare(b.name, "en-GB");

/**
 * Every active member, those with a postal address first and those without at
 * the end, each half in surname order, so the office can see who to chase.
 */
export async function postalListRows(now: Date = new Date()): Promise<PostalListRow[]> {
  const rows = await db
    .select({
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      address: members.address,
      addressLine2: members.addressLine2,
      town: members.town,
      postcode: members.postcode,
      country: effectiveCountrySql,
    })
    .from(members)
    .where(
      exists(
        db
          .select({ one: sql`1` })
          .from(memberships)
          .where(and(eq(memberships.memberId, members.id), liveMembership(now))),
      ),
    );

  const list = rows.map(
    (r): PostalListRow => ({
      // `nameOf` reads `full_name`, which is where a title lives ("Dr Ada
      // Nkemelu"): Harbour holds no title column.
      name: nameOf(r),
      address1: oneLine(r.address),
      address2: oneLine(r.addressLine2),
      town: plain(r.town),
      postcode: plain(r.postcode),
      country: plain(r.country),
      sortLast: plain(r.lastName),
      sortFirst: plain(r.firstName),
    }),
  );
  return [...list.filter(hasPostalAddress).sort(bySurname), ...list.filter((r) => !hasPostalAddress(r)).sort(bySurname)];
}

/** The list as a CSV, with its Activity line. */
export async function exportPostalList(actor: Actor, now: Date = new Date()): Promise<ExportResult> {
  if (!canOpenReport(actor, POSTAL_LIST)) throw new ServiceError("forbidden", "You don't have access to this area");

  const rows = await postalListRows(now);
  // Through lib/csv.ts, so a cell opening with =, +, -, @, a tab or a
  // carriage return is neutralised: names and addresses are typed by members.
  const csv = toCsv(
    POSTAL_LIST_HEADER,
    rows.map((r) => [r.name, r.address1, r.address2, r.town, r.postcode, r.country]),
  );
  const withoutAddress = rows.filter((r) => !hasPostalAddress(r)).length;

  await recordAudit({ actor, action: "export.postal_list", detail: { rows: rows.length, withoutAddress } });
  return { filename: `${NEWSLETTER.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-postal-list-${londonDayKey(now)}.csv`, csv, count: rows.length };
}
