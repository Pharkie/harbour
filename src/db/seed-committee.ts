import { asc, eq, isNull } from "drizzle-orm";

import type { DbOrTx } from "./client.js";
import { committeeAppointments, committeePositions } from "./schema/index.js";

/** Assign fixture members in committee display order, independent of row storage. */
export function unlinkedCommitteeAppointments(db: DbOrTx) {
  return db
    .select({ id: committeeAppointments.id })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .where(isNull(committeeAppointments.memberId))
    .orderBy(
      asc(committeePositions.grouping),
      asc(committeePositions.position),
      asc(committeeAppointments.position),
      asc(committeePositions.mailbox),
      asc(committeePositions.title),
      asc(committeeAppointments.displayName),
      asc(committeeAppointments.termStart),
      asc(committeeAppointments.termEnd),
      asc(committeeAppointments.id),
    );
}

/** Eligible committee members in fixture order, independent of INSERT RETURNING order. */
export function committeeBadgeHolderIds(
  fixture: readonly { email: string }[],
  memberIdByEmail: ReadonlyMap<string, string>,
  lifeEmails: ReadonlySet<string>,
  alreadyLinked: ReadonlySet<string>,
): string[] {
  const seen = new Set(alreadyLinked);
  const holders: string[] = [];
  for (const { email } of fixture) {
    if (lifeEmails.has(email)) continue;
    const memberId = memberIdByEmail.get(email);
    if (memberId === undefined || seen.has(memberId)) continue;
    holders.push(memberId);
    seen.add(memberId);
  }
  return holders;
}
