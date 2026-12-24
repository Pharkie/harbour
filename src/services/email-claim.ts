import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberCommunications } from "../db/schema/index.js";
import { deliveryStamp } from "../lib/email-only-to.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";

import { type SendResult, surelyNotSent } from "./email.js";

// A claim on an automatic email: its timeline row, written BEFORE the send, so
// two callers cannot both send it and an email SES may have accepted is never
// sent again. Until the send is known to have gone the row reads "Not confirmed
// as sent.", which is what a process that dies in between leaves behind.

type Claim = { memberId: string; kind: string; subject: string; externalRef: string };

/** The claim's id, or null when somebody else has it. */
export async function claimEmail(claim: Claim): Promise<string | null> {
  const [row] = await db
    .insert(memberCommunications)
    .values({ ...claim, channel: "email", body: WELCOME_UNCONFIRMED, sentBy: "system" })
    // Bare: the only unique constraint is the partial (member_id, external_ref)
    // index, and naming a partial index's columns as the target needs its
    // predicate restated beside them.
    .onConflictDoNothing()
    .returning({ id: memberCommunications.id });
  return row?.id ?? null;
}

/** The once-only key of a send `alreadySent` guards. A row written while mail
 *  was diverted or held does not count once the mode is cleared
 *  (services/renewal-reminders.ts), so it must not hold the key either. */
export function onceRef(kind: string): string {
  const stamp = deliveryStamp();
  return stamp ? `${kind} ${stamp}` : kind;
}

/** Close a claim on what the send answered: keep the copy that went, give the
 *  claim back when nothing left, and otherwise leave it not confirmed. */
export async function settleClaim(id: string, result: SendResult, body: string): Promise<"sent" | "unconfirmed" | "released"> {
  if (result.ok) {
    await db.update(memberCommunications).set({ body }).where(eq(memberCommunications.id, id));
    return "sent";
  }
  if (!surelyNotSent(result)) return "unconfirmed";
  await db.delete(memberCommunications).where(eq(memberCommunications.id, id));
  return "released";
}
