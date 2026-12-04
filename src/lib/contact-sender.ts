/**
 * WHO A RELAYED MESSAGE IS FROM: the four contact forms (/contact, a "Send us a
 * message" block, an event's "Contact the organiser", a Find a therapist
 * listing's enquiry) and the relays they post to.
 *
 * 🛑 A SIGNED-IN PERSON IS NOT ASKED WHO THEY ARE. The forms show their name and
 * email from the record as a statement (`ContactSender.astro`) and post neither,
 * so the relay takes both from the session. A value the form did carry wins,
 * which is how a guest's typed name and email reach the relay unchanged.
 */

import { nameOf } from "./member-name.js";

/** The parts of the signed-in record a message is signed with. `name` is the
 *  shown name (`SessionMember.name`). */
export type SenderRecord = { name?: string; firstName: string; lastName: string; email: string };

/** The name a signed-in person's message goes out under. */
export const senderName = (m: SenderRecord): string => nameOf({ fullName: m.name, firstName: m.firstName, lastName: m.lastName });

/** The name and email a relay sends a message from: the form's, or else the signed-in record's. */
export function contactSender(form: FormData, member: SenderRecord | null | undefined): { name: string; email: string } {
  return {
    name: String(form.get("name") ?? "").trim() || (member ? senderName(member) : ""),
    email: String(form.get("email") ?? "").trim() || (member?.email ?? ""),
  };
}
