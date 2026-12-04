import { sql } from "drizzle-orm";

import { memberships } from "../db/schema/index.js";

// A leaf module, so the settlement and the renewal readers can import these
// without the import cycle pending-tier-move.ts would bring.

/** The tier the coming renewal is billed on: a staff move's waiting tier, else
 *  the membership's own (pending-tier-move.ts). For a join `on` the tier table. */
export const renewalTierId = sql`coalesce(${memberships.pendingTierId}, ${memberships.tierId})`;

/** The columns a waiting move clears, in one place. */
export const NO_PENDING_MOVE = { pendingTierId: null, pendingTierAfter: null, pendingTierPriorPriceId: null } as const;
