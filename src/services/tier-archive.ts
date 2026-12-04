import { and, count, countDistinct, eq, isNotNull, isNull, ne, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { membershipTiers, memberships } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { tierIsJoinable, type TierArchivePlan } from "../lib/membership-tiers.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { liveMembership } from "./membership-check.js";

/**
 * Retiring a membership tier, and bringing it back. docs/membership-tiers.md (c).
 *
 * 🛑 ARCHIVE, NEVER DELETE. `memberships.tier_id` is a non-null foreign key and
 * `membership_periods.tier_id` is ON DELETE SET NULL, so a delete would blank
 * the tier out of every historic run. There is no delete here.
 *
 * 🛑 ONLY AN EMPTY TIER IS ARCHIVED. A tier with a live membership or an
 * undecided free-year application on it is refused, naming the count; the
 * office moves those people first, one at a time on their record. Lapsed
 * memberships stay on the tier as history. Superadmin, asserted here.
 */

async function loadTier(id: string) {
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "That tier no longer exists.");
  const [row] = await db.select().from(membershipTiers).where(eq(membershipTiers.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "That tier no longer exists.");
  return row;
}

/** Why archiving is refused, or null. The last joinable tier cannot go: the
 *  Society would have nothing to sell on /join. */
async function archiveRefusal(tier: typeof membershipTiers.$inferSelect, now: Date): Promise<string | null> {
  if (tier.archivedAt) return `${tier.name} is already archived.`;
  const [[live], [applications], others] = await Promise.all([
    // A member with a staff move waiting to this tier counts as on it.
    db
      .select({ n: countDistinct(memberships.memberId) })
      .from(memberships)
      .where(and(or(eq(memberships.tierId, tier.id), eq(memberships.pendingTierId, tier.id)), liveMembership(now))),
    // An application nobody has decided: pending, applied, neither approved nor declined.
    db
      .select({ n: count() })
      .from(memberships)
      .where(
        and(
          eq(memberships.tierId, tier.id),
          eq(memberships.status, "pending"),
          isNotNull(memberships.introductoryAppliedAt),
          isNull(memberships.introductoryApprovedAt),
          isNull(memberships.introductoryDeclinedAt),
        ),
      ),
    db.select().from(membershipTiers).where(ne(membershipTiers.id, tier.id)),
  ]);
  const members = live?.n ?? 0;
  if (members > 0) return `${tier.name} has ${members === 1 ? "1 member" : `${members} members`}. Move them to another tier first.`;
  const waiting = applications?.n ?? 0;
  if (waiting > 0) {
    return `${waiting === 1 ? "1 application" : `${waiting} applications`} for a free first year ${waiting === 1 ? "is" : "are"} waiting on ${tier.name}. Decide ${waiting === 1 ? "it" : "them"} first.`;
  }
  if (tierIsJoinable(tier) && !others.some(tierIsJoinable)) return `${tier.name} is the only tier anyone can join.`;
  return null;
}

export async function planTierArchive(actor: Actor, tierId: string, opts: { now?: Date } = {}): Promise<TierArchivePlan> {
  assertSuperadmin(actor);
  const tier = await loadTier(tierId);
  return { blocked: await archiveRefusal(tier, opts.now ?? new Date()) };
}

/**
 * Archive an empty tier. Featured and on-sale are cleared too, so a tier
 * brought back later returns off sale and off the Membership page until
 * somebody chooses otherwise.
 */
export async function archiveTier(actor: Actor, tierId: string, opts: { now?: Date } = {}): Promise<void> {
  assertSuperadmin(actor);
  const now = opts.now ?? new Date();
  const tier = await loadTier(tierId);
  const blocked = await archiveRefusal(tier, now);
  if (blocked) throw new ServiceError("invalid", blocked);

  const [done] = await db
    .update(membershipTiers)
    .set({ archivedAt: now, featuredOnMembershipPage: false, publicJoinable: false })
    .where(and(eq(membershipTiers.id, tier.id), isNull(membershipTiers.archivedAt)))
    .returning({ id: membershipTiers.id });
  if (!done) throw new ServiceError("invalid", `${tier.name} is already archived.`);

  await recordAudit({ actor, action: "membership.tier_archived", subjectLabel: tier.name, detail: { slug: tier.slug } });
}

/** Bring an archived tier back, off sale and off the Membership page. */
export async function restoreTier(actor: Actor, tierId: string): Promise<void> {
  assertSuperadmin(actor);
  const tier = await loadTier(tierId);
  const [done] = await db
    .update(membershipTiers)
    .set({ archivedAt: null })
    .where(and(eq(membershipTiers.id, tier.id), isNotNull(membershipTiers.archivedAt)))
    .returning({ id: membershipTiers.id });
  if (!done) throw new ServiceError("invalid", `${tier.name} is not archived.`);

  await recordAudit({ actor, action: "membership.tier_restored", subjectLabel: tier.name, detail: { slug: tier.slug } });
}
