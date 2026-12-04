/**
 * How an email audience is named in every picker that offers one: the campaign
 * composer, an event's reminder to book and a journal call.
 *
 * 🛑 THE NUMBER IS WHO THE EMAIL REACHES, NOT THE VIEW'S SIZE. People counts
 * everyone a saved view selects; a picker counts the ones who may be emailed in
 * that category (services/campaigns.ts, `audienceCount`). Side by side, "Donors
 * who aren't members 3" on People and "(1)" in the composer read as a
 * contradiction, so the label says what it counts.
 *
 * "shared" is the People rail's own tag for a view every member of staff sees,
 * shown in each picker alike. A system view and your own personal view carry
 * none, as on the rail.
 */
export function audienceLabel(a: { name: string; count: number; scope?: string }): string {
  return `${a.name} (${a.count.toLocaleString("en-GB")} can be emailed)${a.scope === "shared" ? " · shared" : ""}`;
}
