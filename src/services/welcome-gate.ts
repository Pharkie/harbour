import { and, eq, inArray, isNull, like } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberOnboarding, members, memberships } from "../db/schema/index.js";

/**
 * Nobody hears "your renewal is due", or lapses, before they could sign in to
 * renew.
 *
 * The cut-over welcome goes out in waves over a few weeks (cut-over.md §6a), and
 * until a member's welcome has gone they hold no password: passwords did not
 * migrate. So for a member who came across from WordPress (`source_ref`
 * `wp:user:…`) with an active membership, the renewal reminders, the annual
 * check, the UKCP reminders and the lapse job all wait for the welcome.
 *
 * "Welcomed" is `member_onboarding.invited_at` (the send stamps it), or
 * `password_set_at` for a member who found `/welcome` first and set a password
 * before their wave: they can sign in, so the ordinary rules apply to them too.
 *
 * Everyone else passes straight through: members who joined in Harbour, and
 * imported members whose membership is lapsed or cancelled (the welcome is
 * never sent to them, so waiting for it would silence them for ever).
 *
 * This is the one place the reminder collectors and the lapse job ask.
 */
export type WelcomeGate = {
  /** True while this member's reminders and lapse wait for their welcome. */
  awaiting(memberId: string): boolean;
  /** When a gated member's welcome went (or they set a password); null for
   *  everyone the gate does not cover, and for those still awaiting it. */
  welcomedAt(memberId: string): Date | null;
};

export async function welcomeGate(memberIds: readonly string[]): Promise<WelcomeGate> {
  const ids = [...new Set(memberIds)];
  const gated = new Map<string, Date | null>();
  if (ids.length > 0) {
    const rows = await db
      .selectDistinct({ memberId: members.id, invitedAt: memberOnboarding.invitedAt, passwordSetAt: memberOnboarding.passwordSetAt })
      .from(members)
      .innerJoin(memberships, and(eq(memberships.memberId, members.id), eq(memberships.status, "active")))
      .leftJoin(memberOnboarding, eq(memberOnboarding.memberId, members.id))
      .where(and(inArray(members.id, ids), like(members.sourceRef, "wp:user:%"), isNull(members.deletedAt)));
    for (const r of rows) gated.set(r.memberId, earliest(r.invitedAt, r.passwordSetAt));
  }
  return {
    awaiting: (id) => gated.has(id) && gated.get(id) === null,
    welcomedAt: (id) => gated.get(id) ?? null,
  };
}

function earliest(a: Date | null, b: Date | null): Date | null {
  if (a && b) return a < b ? a : b;
  return a ?? b;
}
