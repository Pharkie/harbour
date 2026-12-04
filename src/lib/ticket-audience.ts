// Who a ticket type is for: the four an organiser chooses from in the ticket
// editor, composed from the three stored fields in ONE place.
//
//   anyone           audience public,  concession false
//   members          audience members, studentMembersOnly false
//   student_members  audience members, studentMembersOnly true
//   declared         audience public,  concession true
//
// 🛑 STORED AS THREE FIELDS, READ AS ONE. `audience` and `concession` predate
// this, and every rule about headline prices, members' events and the member
// rate asks `audience === "members"`. A student members' type IS a members'
// rate (members only, once per event), with one more condition, so it stays
// `audience: "members"` and all of those rules hold for it unchanged. The
// previous app version reads it the same way: members only, never public.
//
// 🛑 A DECLARED RATE IS OPEN TO ANYBODY WHO SAYS THEY ARE ELIGIBLE. Nothing is
// checked: the booker ticks a statement, the place stores when, and the door
// may ask for proof. A student members' rate is the checked one.
//
// Client-safe: the admin editor, the public panel and the services all read it.
import { ORG_SHORT_NAME } from "./org.js";

export const TICKET_AUDIENCES = ["anyone", "members", "student_members", "declared"] as const;
export type TicketAudience = (typeof TICKET_AUDIENCES)[number];

type Stored = { audience: "public" | "members"; concession?: boolean | null; studentMembersOnly?: boolean | null };

/** The audience a stored type reads as. */
export function ticketAudience(t: Stored): TicketAudience {
  if (t.audience === "members") return t.studentMembersOnly ? "student_members" : "members";
  return t.concession ? "declared" : "anyone";
}

/** The stored fields for an audience. A members' type is never a concession
 *  (services/events.ts says why), and only a members' type can be for
 *  student members. */
export function audienceFields(a: TicketAudience): { audience: "public" | "members"; concession: boolean; studentMembersOnly: boolean } {
  switch (a) {
    case "members":
      return { audience: "members", concession: false, studentMembersOnly: false };
    case "student_members":
      return { audience: "members", concession: false, studentMembersOnly: true };
    case "declared":
      return { audience: "public", concession: true, studentMembersOnly: false };
    default:
      return { audience: "public", concession: false, studentMembersOnly: false };
  }
}

/** The editor's names for them, and the attendee list's. */
export const TICKET_AUDIENCE_LABEL: Record<TicketAudience, string> = {
  anyone: "Anyone",
  members: `${ORG_SHORT_NAME} members`,
  student_members: `${ORG_SHORT_NAME} student members`,
  declared: "Students and concessions (self-declared)",
};

/** Does booking this type ask the booker to declare they are eligible? */
export const asksDeclaration = (t: Stored): boolean => ticketAudience(t) === "declared";

/**
 * A reduced rate that is not what its audience ordinarily pays: a declared
 * concession, or a student members' rate. Kept out of the headline prices
 * (services/events-tiers.ts, lib/event-price.ts) for the reason the
 * `concession` column gives, and counted as a concession by the attendee list
 * and the Conference tickets report.
 */
export const isReducedRate = (t: Stored): boolean => t.concession === true || (t.audience === "members" && t.studentMembersOnly === true);
