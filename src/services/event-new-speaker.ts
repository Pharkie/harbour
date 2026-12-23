import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { erasedPeople, members } from "../db/schema/index.js";
import { forKey } from "../lib/api-key-grants.js";
import { isEmailAddress } from "../lib/email-address.js";
import { UUID_RE } from "../lib/ids.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { isUniqueViolation } from "./db-retry.js";
import { assertEventAccess, assertEventsChange } from "./event-access.js";
import { emailFingerprint } from "./member-erase.js";
import { createSpeakerContact } from "./members-create.js";
import { countLookup, resolvePeople, type PersonHit } from "./people-lookup.js";

// "ADD <NAME> AS A NEW SPEAKER", the one Speakers search's way to somebody who
// has no record. The person is made AT ONCE, as People → Add person makes them
// (a contact: no membership, no consent, no email sent), so they are found by
// the next search. They stay whether or not the event edit is saved.
//
// 🛑 THE PERMISSION IS THE EVENT'S: whoever may change events makes this
// record, People at Edit or not (`createSpeakerContact`). A name and an email
// is all it can make; adding people in general stays People at Edit.
//
// 🛑 EVERY CALL IS A SEARCH, hit or miss, counted with the pickers' own
// (`countLookup`): otherwise addresses could be tried without limit.

/** `made` false: the address is somebody already, offered instead. `person`
 *  null: an erased address, or one a deleted record holds. No record is made,
 *  and the editor keeps a guest row. */
export type NewSpeakerResult = { person: PersonHit; made: boolean } | { person: null };

export async function addNewSpeaker(actor: Actor, input: { name?: unknown; email?: unknown; eventId?: unknown }): Promise<NewSpeakerResult> {
  assertEventsChange(actor);
  assertCan(actor, "person.basic", "read");
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!name) throw new ServiceError("invalid", "A name is required.");
  if (name.length > 200) throw new ServiceError("invalid", "That name is too long.");
  if (!isEmailAddress(email)) throw new ServiceError("invalid", "A valid email address is required.");

  // The event it is made for, for the record: one the actor may edit.
  const eventId = typeof input.eventId === "string" && UUID_RE.test(input.eventId) ? input.eventId : null;
  if (eventId) await assertEventAccess(actor, eventId, "write");

  await countLookup(actor?.id);

  const holder = await holderOf(email);
  if (holder) return offer(actor, holder);
  // Somebody erased is not made again from here, as on a guest's save.
  const [erased] = await db.select({ id: erasedPeople.id }).from(erasedPeople).where(eq(erasedPeople.emailSha256, emailFingerprint(email))).limit(1);
  if (erased) return { person: null };

  let id: string;
  try {
    ({ id } = await createSpeakerContact(actor, { name, email }, eventId));
  } catch (err) {
    // Somebody else added the address since it was looked up: offer them.
    const raced = isUniqueViolation(err) || (err instanceof ServiceError && err.code === "invalid") ? await holderOf(email) : undefined;
    if (!raced) throw err;
    return offer(actor, raced);
  }
  const [person] = await resolvePeople([id]);
  return { person: person!, made: true };
}

async function holderOf(email: string): Promise<{ id: string; deletedAt: Date | null } | undefined> {
  const [holder] = await db.select({ id: members.id, deletedAt: members.deletedAt }).from(members).where(eq(members.email, email)).limit(1);
  return holder;
}

/** The person an address already belongs to, with only what the picker shows. */
async function offer(actor: Actor, holder: { id: string; deletedAt: Date | null }): Promise<NewSpeakerResult> {
  if (holder.deletedAt) return { person: null };
  const [person] = forKey(actor, await resolvePeople([holder.id]), { membership: ["member"] });
  return person ? { person, made: false } : { person: null };
}
