import { createContext, useContext } from "react";

import { opensRecord } from "../lib/capabilities";
import type { Me } from "./data";

/** The signed-in staff member, for components deep in a screen that need to
 *  know what their role reaches. AdminApp provides it. */
export const MeContext = createContext<Me | null>(null);

/**
 * Where a person's record opens, or null for a role that cannot open one.
 *
 * 🛑 A NAME THAT LINKS TO A RECORD THE READER CANNOT OPEN IS A LINK THAT
 * BOUNCES. The Conference organiser and the Journal admin have no People tab,
 * so `/people/<id>` sends them straight back to their own section. For them a
 * person's name is plain text, as it is for a guest with no record. The rule
 * is AdminApp's route guard's, `opensRecord`: a role with no People list may
 * still open a record (the Registration officer, the Treasurer).
 *
 * Outside a provider (a component rendered on its own) it links: the route's
 * own guard still decides.
 */
export function usePersonHref(): (id: string | null | undefined) => string | null {
  const me = useContext(MeContext);
  const opens = me === null || opensRecord(me.roles);
  return (id) => (id && opens ? `/people/${id}` : null);
}
