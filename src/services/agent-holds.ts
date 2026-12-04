import type { KeyBody } from "../lib/api-key-limits.js";
import type { Actor } from "./authz.js";

// THE CHECKED TOOLS' CHECK, one table per area (services/agent-<area>-holds.ts),
// keyed by the tool's route (lib/mcp-tools/<area>.ts) and merged in
// services/agent-area-holds.ts. A leaf: it imports no area, so the areas build
// on it while the merge imports them. An area's file reaches its services by
// dynamic import, so no table here loads the database at import time.
//
//   check    🛑 RUN BEFORE EVERY CALL AND ITS DRY RUN (services/api-key-guard.ts):
//            some are not in the handlers (`export_people_csv` People at
//            Edit, the public address words), so a call Harbour keeps to
//            itself still answers whether the key could have made it. Given
//            the path's `[id]` ("" when none).

export type HoldEntry = {
  check?: (actor: Actor, id: string, body: KeyBody) => Promise<unknown>;
};
