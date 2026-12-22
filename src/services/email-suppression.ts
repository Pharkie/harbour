import { createHash } from "node:crypto";

import { inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailSuppressions } from "../db/schema/index.js";
import { env } from "../lib/env.js";

// The do-not-email list (`email_suppressions`), as the transport asks it:
// services/ses.ts drops every listed address before anything goes to SES.

const clean = (address: string): string => address.trim().toLowerCase();

/** EMAIL_DESPITE_SUPPRESSION: addresses Harbour still writes to although they
 *  are listed, each given as the SHA-256 (hex) of the lower-cased address,
 *  comma separated. Campaigns and the welcome leave listed addresses out of
 *  their audiences before this is asked, so it does not put anyone back there. */
function allowedAnyway(): Set<string> {
  return new Set((env("EMAIL_DESPITE_SUPPRESSION") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** Of these addresses, the ones nothing may be sent to, lower-cased. */
export async function blockedAmong(addresses: string[]): Promise<Set<string>> {
  const wanted = addresses.map(clean);
  if (!wanted.length) return new Set();
  const listed = sql<string>`lower(trim(${emailSuppressions.email}))`;
  const rows = await db.select({ email: listed }).from(emailSuppressions).where(inArray(listed, wanted));
  const allowed = allowedAnyway();
  return new Set(rows.map((r) => r.email).filter((a) => !allowed.has(createHash("sha256").update(a).digest("hex"))));
}

/** Why this address is listed, for a staff screen; null when it is not. */
export async function suppressionReasonFor(address: string): Promise<"bounce" | "complaint" | "manual" | null> {
  const [row] = await db
    .select({ reason: emailSuppressions.reason })
    .from(emailSuppressions)
    .where(sql`lower(trim(${emailSuppressions.email})) = ${clean(address)}`)
    .limit(1);
  return row?.reason ?? null;
}
