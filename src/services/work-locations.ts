import { asc, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberWorkLocations, members } from "../db/schema/index.js";
import { roleCan } from "../lib/capabilities.js";
import {
  canListInDirectory,
  directoryBlockReason,
  isPlaceable,
  isStorablePostcode,
  MAX_WORK_LOCATIONS,
  normalisePostcode,
  outwardCode,
  type DirectoryPlacement,
} from "../lib/work-locations.js";
import { ACCESS_OPTIONS, pickKnown } from "../lib/directory-fields.js";
import { recordAudit } from "./audit.js";
import { isSelf, ServiceError, type Actor } from "./authz.js";
import { geocodeLocation, geocodePostcode, publishedPoint } from "./directory.js";

/**
 * A member's directory addresses: their own, and any practice addresses.
 *
 * Editable by the member for themselves and by staff with People write for
 * anyone, so both paths go through the same invariant. That invariant spans two
 * tables (`members.directory_opt_in` and this one), so it cannot be a database
 * constraint and has to live here — which means every write must come through
 * these functions rather than touching the tables directly.
 */

export type WorkLocation = {
  id: string;
  label: string | null;
  addressLine: string | null;
  town: string | null;
  /** Null for an address placed by its town instead — an overseas practice. One
   *  of postcode/town is always present; see placeBy. */
  postcode: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Access to THIS address — ACCESS_OPTIONS in lib/directory-fields.ts. Asked
   *  per location because that is where it is true; see the schema comment. */
  accessFeatures: string[];
  sortOrder: number;
};

/** Self, or staff who can write People. Anything else is a 403. */
function assertMayEdit(actor: Actor, memberId: string): void {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in to change your addresses.");
  if (isSelf(actor, memberId)) return;
  if (roleCan(actor, "people", "write")) return;
  throw new ServiceError("forbidden", "You can only change your own addresses.");
}

export async function listWorkLocations(memberId: string): Promise<WorkLocation[]> {
  return db
    .select({
      id: memberWorkLocations.id,
      label: memberWorkLocations.label,
      addressLine: memberWorkLocations.addressLine,
      town: memberWorkLocations.town,
      postcode: memberWorkLocations.postcode,
      latitude: memberWorkLocations.latitude,
      longitude: memberWorkLocations.longitude,
      accessFeatures: memberWorkLocations.accessFeatures,
      sortOrder: memberWorkLocations.sortOrder,
    })
    .from(memberWorkLocations)
    .where(eq(memberWorkLocations.memberId, memberId))
    .orderBy(asc(memberWorkLocations.sortOrder), asc(memberWorkLocations.createdAt));
}

/** Each address with the pin Find a therapist publishes for it
 *  (`publishedPoint`, the ~250 m square), null where it has not placed. The
 *  record's map shows a work address there: the listing's view
 *  of it, never the doorstep. */
export function withPublicPins<T extends Pick<WorkLocation, "id" | "latitude" | "longitude">>(
  locations: T[],
): (T & { publicPoint: { lat: number; lng: number } | null })[] {
  return locations.map((l) => ({
    ...l,
    publicPoint: l.latitude != null && l.longitude != null ? publishedPoint(l.latitude, l.longitude, l.id) : null,
  }));
}

/** Everything the placement rules need, read in one go. */
export async function directoryPlacement(
  memberId: string,
): Promise<DirectoryPlacement & { optedIn: boolean; homeAccessFeatures: string[] }> {
  const [m] = await db
    .select({
      optedIn: members.directoryOptIn,
      useHome: members.directoryUseHomeAddress,
      postcode: members.postcode,
      town: members.town,
      homeAccessFeatures: members.homeAccessFeatures,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  const [countRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(memberWorkLocations)
    .where(eq(memberWorkLocations.memberId, memberId));
  return {
    optedIn: m?.optedIn ?? false,
    useHome: m?.useHome ?? true,
    // The shared address rule, not a local "must have a postcode".
    hasHomeLocation: isPlaceable({ postcode: m?.postcode, town: m?.town }),
    workLocationCount: countRow?.n ?? 0,
    // 🛑 STORED WHATEVER `useHome` SAYS, and read here without regard to it: the
    // account page has to show a member their own ticks so they can change
    // them, and unpublishing an address then republishing it must not silently
    // lose the answers. Deciding whether the PUBLIC sees them is the caller's
    // job — services/directory.ts gates on useHome, as it does for the postcode.
    homeAccessFeatures: pickKnown(ACCESS_OPTIONS, m?.homeAccessFeatures ?? []),
  };
}

/**
 * How this member's OWN address reads where it is shown back to them — or to a
 * staff member looking at their record. One answer for both, so the member and
 * the office read the same line.
 *
 * The district and never the full postcode, because the district is all the
 * directory ever publishes; their town where they have no postcode, because that
 * is what places an international member. Null when there is nothing on file.
 */
export async function homeDirectoryLine(memberId: string): Promise<string | null> {
  const [m] = await db.select({ postcode: members.postcode, town: members.town }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return null;
  return (m.postcode ? (outwardCode(m.postcode) ?? m.postcode) : null) ?? (m.town?.trim() || null);
}

/**
 * Resolve what an address is placed by: its UK postcode if it has one, otherwise
 * its town as free text. The one place that decides which.
 *
 * Returns null when neither is usable, so the caller refuses the save rather than
 * storing an address that places nobody.
 *
 * 🛑 A POSTCODE THIS COLUMN CANNOT HOLD FALLS THROUGH TO THE TOWN. "Torstrasse
 * 1, Berlin, 10115" is placeable by its town; refusing it for a non-UK postcode
 * would be a second placeability rule under `isPlaceable` (a postcode OR a town,
 * and either alone is enough).
 *
 * 🛑 THE FOREIGN POSTCODE IS DROPPED, NOT STORED, because of the column's
 * meaning. `postcode` is what `outwardCode` publishes and what `geocodePostcode`
 * sends to postcodes.io, both UK-only — keeping "10115" there would put an
 * unpublishable string in a public field and send a doomed lookup. The town
 * places them, worldwide, through Nominatim.
 *
 * An address with a bad postcode and NO town is still refused, with
 * `invalid_postcode` rather than `no_place`, so a UK member who mistypes is told
 * about the typo rather than about a blank field they can see is filled in.
 */
function placeBy(input: { town?: string; postcode?: string }): { postcode: string | null; town: string | null } | null {
  const postcode = normalisePostcode(input.postcode ?? "");
  const town = input.town?.trim() ?? "";
  if (postcode && isStorablePostcode(postcode)) return { postcode, town: town || null };
  return town ? { postcode: null, town } : null;
}

/**
 * Geocode an address by whichever identifier it has: postcodes.io for a UK
 * postcode (exact), Nominatim for a bare town (worldwide).
 *
 * Never throws. A practice address the member typed correctly should be stored
 * even if the lookup is down; the directory simply cannot map it until it has
 * coordinates.
 */
async function geocodeAddress(place: { postcode: string | null; town: string | null }): Promise<{ lat: number; lng: number } | null> {
  if (place.postcode) return geocodePostcode(place.postcode).catch(() => null);
  if (place.town) return geocodeLocation(place.town).catch(() => null);
  return null;
}

export async function addWorkLocation(
  actor: Actor,
  memberId: string,
  input: { label?: string; addressLine?: string; town?: string; postcode?: string; accessFeatures?: string[] },
): Promise<{ ok: true; id: string } | { ok: false; reason: "invalid_postcode" | "no_place" | "too_many" }> {
  assertMayEdit(actor, memberId);

  const place = placeBy(input);
  // Two different refusals on purpose: a postcode that doesn't parse is a typo to
  // correct; an empty address is a field to fill in. One message for both would
  // send people hunting for a mistake in a box they had left blank.
  if (!place) return { ok: false, reason: (input.postcode ?? "").trim() ? "invalid_postcode" : "no_place" };

  const existing = await listWorkLocations(memberId);
  if (existing.length >= MAX_WORK_LOCATIONS) return { ok: false, reason: "too_many" };

  const geo = await geocodeAddress(place);

  const [row] = await db
    .insert(memberWorkLocations)
    .values({
      memberId,
      label: input.label?.trim() || null,
      addressLine: input.addressLine?.trim() || null,
      town: place.town,
      postcode: place.postcode,
      latitude: geo?.lat ?? null,
      longitude: geo?.lng ?? null,
      // Only the canonical eight are stored, whatever the form posted: this is
      // a public claim about whether somebody can get through the door.
      accessFeatures: pickKnown(ACCESS_OPTIONS, input.accessFeatures ?? []),
      sortOrder: existing.length,
    })
    .returning({ id: memberWorkLocations.id });
  return { ok: true, id: row!.id };
}

/**
 * Remove a practice address, unless it is the last thing placing a listed member.
 *
 * This is the invariant's sharp end. Silently un-listing them instead would be
 * worse: a therapist would vanish from the directory because they tidied an
 * address, and nothing would tell them.
 */
export async function removeWorkLocation(
  actor: Actor,
  id: string,
): Promise<{ ok: true; memberId: string } | { ok: false; reason: "not_found" | "would_unlist"; message?: string }> {
  const [row] = await db.select({ memberId: memberWorkLocations.memberId }).from(memberWorkLocations).where(eq(memberWorkLocations.id, id)).limit(1);
  if (!row) return { ok: false, reason: "not_found" };
  assertMayEdit(actor, row.memberId);

  const p = await directoryPlacement(row.memberId);
  const after = { ...p, workLocationCount: Math.max(0, p.workLocationCount - 1) };
  if (p.optedIn && !canListInDirectory(after)) {
    return { ok: false, reason: "would_unlist", message: directoryBlockReason(after) ?? undefined };
  }
  await db.delete(memberWorkLocations).where(eq(memberWorkLocations.id, id));
  return { ok: true, memberId: row.memberId };
}

export async function updateWorkLocation(
  actor: Actor,
  id: string,
  input: { label?: string; addressLine?: string; town?: string; postcode?: string; accessFeatures?: string[] },
): Promise<{ ok: true; memberId: string } | { ok: false; reason: "not_found" | "invalid_postcode" | "no_place" }> {
  const [row] = await db
    .select({ memberId: memberWorkLocations.memberId, postcode: memberWorkLocations.postcode, town: memberWorkLocations.town })
    .from(memberWorkLocations)
    .where(eq(memberWorkLocations.id, id))
    .limit(1);
  if (!row) return { ok: false, reason: "not_found" };
  assertMayEdit(actor, row.memberId);

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.label !== undefined) patch.label = input.label.trim() || null;
  if (input.addressLine !== undefined) patch.addressLine = input.addressLine.trim() || null;
  // 🛑 undefined, not []: a form that doesn't carry the access checkboxes must
  // leave them alone. An empty array is a real answer ("none of these") and an
  // absent field is not, and conflating the two would let the admin's address
  // editor quietly untick a member's step-free entrance.
  if (input.accessFeatures !== undefined) patch.accessFeatures = pickKnown(ACCESS_OPTIONS, input.accessFeatures);

  // Town and postcode are resolved TOGETHER, against the row's current values for
  // whichever the caller didn't send. Handling them one at a time would let an
  // edit that only clears the postcode leave an address with neither — stored,
  // listed, and placing the member nowhere.
  if (input.town !== undefined || input.postcode !== undefined) {
    const place = placeBy({
      town: input.town !== undefined ? input.town : (row.town ?? ""),
      postcode: input.postcode !== undefined ? input.postcode : (row.postcode ?? ""),
    });
    if (!place) return { ok: false, reason: (input.postcode ?? row.postcode ?? "").trim() ? "invalid_postcode" : "no_place" };

    patch.town = place.town;
    patch.postcode = place.postcode;
    // Re-geocode only when what places it actually moved, so an unrelated edit
    // does not silently blank coordinates because a lookup happened to fail.
    if (place.postcode !== row.postcode || (!place.postcode && place.town !== row.town)) {
      const geo = await geocodeAddress(place);
      patch.latitude = geo?.lat ?? null;
      patch.longitude = geo?.lng ?? null;
    }
  }
  await db.update(memberWorkLocations).set(patch).where(eq(memberWorkLocations.id, id));
  return { ok: true, memberId: row.memberId };
}

/**
 * An access answer from a JSON body, for the admin's address routes: undefined
 * when the body carries none, which leaves the stored ticks alone (see
 * `updateWorkLocation`), and otherwise only the canonical options.
 */
export function accessFromBody(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return pickKnown(
    ACCESS_OPTIONS,
    value.filter((v): v is string => typeof v === "string"),
  );
}

/**
 * The audit entry for a write through the admin's address panel: "Profile
 * edited", as the record's own form writes for a staff edit, naming the field
 * and never its value.
 *
 * Called by the admin routes, not by the functions above: the member's own
 * pages write through them too, and the trail records staff actions.
 */
export async function auditAddressEdit(
  actor: Actor,
  memberId: string,
  field: "workLocations" | "directoryUseHomeAddress" | "homeAccessFeatures",
): Promise<void> {
  await recordAudit({ actor, action: "member.profile_updated", subjectId: memberId, detail: { fields: [field] } });
}

/**
 * Access features for the member's OWN address — the same question
 * `updateWorkLocation` answers for a practice address, asked of the one address
 * that has no row of its own. A therapist who sees people at home has no other
 * address to say the entrance is step-free on, and the Access facet exists to
 * find them.
 *
 * 🛑 NO PLACEMENT CONSEQUENCES, and that is deliberate. Ticking a box about a
 * door cannot list, unlist or move anybody, so this takes no `would_unlist`
 * path — unlike `setUseHomeAddress` beside it, which decides whether an address
 * is published at all. Storing it for a member who does not currently publish
 * their own address is correct: the answer is about the address, not about
 * today's decision to show it.
 */
export async function setHomeAccessFeatures(actor: Actor, memberId: string, features: string[]): Promise<{ ok: true }> {
  assertMayEdit(actor, memberId);
  await db
    .update(members)
    // Only the canonical eight are stored, whatever the form posted: this is a
    // public claim about whether somebody can get through the door.
    .set({ homeAccessFeatures: pickKnown(ACCESS_OPTIONS, features), updatedAt: new Date() })
    .where(eq(members.id, memberId));
  return { ok: true };
}

/**
 * Publish or unpublish the member's own address as a directory location.
 *
 * 🛑 ONLY UNPUBLISHING CAN BE REFUSED. Judge the CHANGE, not the post-state:
 * publishing never reduces the places somebody can be found, so it cannot break
 * the invariant. Asking `canListInDirectory(after)` for both directions would
 * refuse a listed member whose own address has neither postcode nor town every
 * time they ticked the box, and trap them on the wizard's "Where you work" step.
 *
 * `hasHomeLocation` false is not this function's problem to solve. Storing the
 * intent is right — "I see people here" is a fact about how they work, not a
 * claim that the directory can place them — and the directory places only an
 * address `isPlaceable` passes, so nothing unplaceable is ever published. What the
 * member needs is to be TOLD, which is the home card's job on all three screens
 * that draw it, and `placeable` here is what lets a caller say so.
 */
export async function setUseHomeAddress(
  actor: Actor,
  memberId: string,
  useHome: boolean,
): Promise<{ ok: true; placeable: boolean; changed: boolean } | { ok: false; reason: "would_unlist"; message?: string }> {
  assertMayEdit(actor, memberId);
  const p = await directoryPlacement(memberId);
  if (!useHome && p.optedIn && !canListInDirectory({ ...p, useHome: false })) {
    return { ok: false, reason: "would_unlist", message: directoryBlockReason({ ...p, useHome: false }) ?? undefined };
  }
  // 🛑 `changed` IS WHAT STOPS A PAGE CLAIMING A CHANGE THAT DID NOT HAPPEN.
  // The control is a checkbox with a marker, so it posts on EVERY press of
  // every button on the page. Without this, /account/profile's flash would
  // announce "Your home address is now published as a practice location"
  // every time somebody saved their bio.
  const changed = p.useHome !== useHome;
  if (changed) {
    await db.update(members).set({ directoryUseHomeAddress: useHome, updatedAt: new Date() }).where(eq(members.id, memberId));
  }
  return { ok: true, placeable: p.hasHomeLocation, changed };
}

/**
 * Guard for the directory opt-in itself, called by whatever saves the profile.
 * Returns the reason it cannot be turned on, or null if it can.
 *
 * `homePostcode` lets a caller ask about the state the save is ABOUT to create:
 * the admin form can set a postcode and tick the opt-in in one PATCH, and judging
 * that against the stored (still empty) postcode would refuse a valid save.
 */
export async function reasonCannotListInDirectory(
  memberId: string,
  opts: { useHome?: boolean; homePostcode?: string } = {},
): Promise<string | null> {
  const p = await directoryPlacement(memberId);
  return directoryBlockReason({
    ...p,
    useHome: opts.useHome ?? p.useHome,
    hasHomeLocation: opts.homePostcode === undefined ? p.hasHomeLocation : Boolean(opts.homePostcode.trim()),
  });
}

export { MAX_WORK_LOCATIONS };
