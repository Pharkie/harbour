import { can, type Who } from "./capabilities";
import { reportAtPath } from "./reports";

/**
 * Where a typed admin address that no screen serves goes instead, or null when
 * the usual guards decide. Run before them: the target is guarded again.
 *
 * - `/reports/<key>` for a key the catalogue does not hold (the postal list is
 *   a download on the index, not a page) goes to the index.
 * - A person's application (`/people/:id/approve`) needs their membership; a
 *   role that opens the record without it goes to the record.
 */
export function routeEdgeRedirect(who: Who, pathname: string): string | null {
  const report = /^\/reports\/([^/]+)/.exec(pathname)?.[1];
  if (report && !reportAtPath(report)) return "/reports";
  const approve = /^\/people\/([^/]+)\/approve\/?$/.exec(pathname)?.[1];
  if (approve && !can(who, "person.membership", "read")) return `/people/${approve}`;
  return null;
}
