import { createHash } from "node:crypto";

import { and, eq, inArray, like, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailSuppressions } from "../db/schema/index.js";
import { parseDespite } from "../lib/email-despite.js";
import { env } from "../lib/env.js";
import { MAILCHIMP_CLEANED, stopsServiceEmail, type SuppressionReason } from "../lib/suppression.js";

// The do-not-email list (`email_suppressions`): the one place that decides what
// a row stops. services/ses.ts asks before anything goes to SES, and the staff
// screens ask the same question (lib/suppression.ts, `stopsServiceEmail`).

const clean = (address: string): string => address.trim().toLowerCase();

/** Addresses still written to although they are listed (lib/email-despite.ts).
 *  Campaigns leave listed addresses out of their audience, and the welcome
 *  leaves out those `serviceBlockFor` names, before this is asked, so it does
 *  not put anyone back in either. */
function allowedAnyway(): Set<string> {
  return new Set(parseDespite(env("EMAIL_DESPITE_SUPPRESSION")).hashes);
}

/** The rows for these addresses, however each was cased. */
async function rowsFor(addresses: string[]): Promise<{ email: string; reason: SuppressionReason; detail: string | null }[]> {
  const listed = sql<string>`lower(trim(${emailSuppressions.email}))`;
  return db.select({ email: listed, reason: emailSuppressions.reason, detail: emailSuppressions.detail }).from(emailSuppressions).where(inArray(listed, addresses));
}

/** Of these addresses, the ones this send may not go to, lower-cased. A `bulk`
 *  send skips every listed address. */
export async function blockedAmong(addresses: string[], { bulk = false }: { bulk?: boolean } = {}): Promise<Set<string>> {
  const wanted = addresses.map(clean);
  if (!wanted.length) return new Set();
  const rows = (await rowsFor(wanted)).filter((r) => bulk || stopsServiceEmail(r));
  const allowed = allowedAnyway();
  return new Set(rows.map((r) => r.email).filter((a) => !allowed.has(createHash("sha256").update(a).digest("hex"))));
}

/** The row that stops service email to this address, for a staff screen; null
 *  when none does. */
export async function serviceBlockFor(address: string): Promise<{ reason: SuppressionReason; detail: string | null } | null> {
  const row = (await rowsFor([clean(address)])).find(stopsServiceEmail);
  return row ? { reason: row.reason, detail: row.detail } : null;
}

/** Harbour's own email to this address permanently failed, or was reported as
 *  spam. It takes the place of a Mailchimp-only row, which would otherwise let
 *  service email keep going; a Mailchimp event never replaces it (those inserts
 *  do nothing on conflict). */
export async function recordOwnFailure(email: string, reason: "bounce" | "complaint"): Promise<void> {
  await db
    .insert(emailSuppressions)
    .values({ email, reason })
    .onConflictDoUpdate({
      target: emailSuppressions.email,
      set: { reason, detail: null, createdAt: new Date() },
      setWhere: and(eq(emailSuppressions.reason, "bounce"), like(emailSuppressions.detail, `${MAILCHIMP_CLEANED}%`)),
    });
}
