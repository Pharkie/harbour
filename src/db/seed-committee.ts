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
