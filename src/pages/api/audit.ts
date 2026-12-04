import type { APIRoute } from "astro";

import { isAuditKind } from "../../lib/audit-actions.js";
import { jsonRoute } from "../../services/authz.js";
import { auditPage } from "../../services/audit.js";

// The staff-action trail (Reports → Activity, superadmin), one page at a time.
//
// There is no POST: exports run server-side (services/exports.ts), so the
// export and its audit entry are one operation. An endpoint that let a client
// write audit entries would be a way to forge them — worse than no log.
export const prerender = false;

// `kind` and `actor` repeat rather than joining on a comma: an actor label is a
// person's name, and names contain commas.
export const GET: APIRoute = jsonRoute(async ({ locals, url }) =>
  Response.json(
    await auditPage(locals.actor, {
      kinds: url.searchParams.getAll("kind").filter(isAuditKind),
      actors: url.searchParams.getAll("actor").filter(Boolean),
      page: Number(url.searchParams.get("page") ?? 0) || 0,
    }),
  ),
);
