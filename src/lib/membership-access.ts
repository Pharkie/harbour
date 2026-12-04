// What the journal and the newsletter say about access, in one place,
// so the two read the same. Pure (no DB/env).
//
// A ROW says one of three things:
//   • "Open access"                 anything open, to anyone;
//   • "Paid content"                gated, for a reader who is not a current member;
//   • "Included in your membership" gated, for a signed-in current member.
// The access BOX (components/site/MembershipAccess.astro) says the rest: how a
// non-member gets in, or that a member already has.
//
// `member` means a CURRENT member (services/membership-check.ts `isCurrentMember`),
// never "may read": staff read gated content by role and are not members, so they
// see the non-member wording, and so does somebody who bought one issue.
import { ORG_SHORT_NAME } from "./org.js";

export const OPEN_ACCESS_LABEL = "Open access";
export const PAID_CONTENT_LABEL = "Paid content";
export const MEMBER_ACCESS_LABEL = "Included in your membership";

/** The row label for a gated or open item, as this viewer should read it. */
export function accessLabel(gated: boolean, member: boolean): string {
  if (!gated) return OPEN_ACCESS_LABEL;
  return member ? MEMBER_ACCESS_LABEL : PAID_CONTENT_LABEL;
}

/** The access box's two states under one kicker. The member's line says what they
 *  have and where it comes from, not that a check was made; the kicker
 *  reads the same signed out. */
export const ACCESS_BOX = {
  kicker: "Full-text access",
  member: `Included in your ${ORG_SHORT_NAME} membership.`,
  nonMember: "Full-text access to every issue is included with membership.",
  /** Over the buy buttons, inside the box, where a page sells the item. */
  purchase: "Not a member? You can purchase access and read it straight away.",
} as const;

/** The whole-issue buy button, with what the buyer gets: the issue's published
 *  articles, the count its table of contents shows. */
export function buyIssueLabel(articleCount: number, price: string): string {
  const n = articleCount > 0 ? ` (${articleCount} article${articleCount === 1 ? "" : "s"})` : "";
  return `Buy the whole issue${n} · ${price}`;
}
