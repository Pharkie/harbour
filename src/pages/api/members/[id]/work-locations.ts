import type { APIRoute } from "astro";

import { addressMessage } from "../../../../lib/address-messages.js";
import { assertCan, jsonRoute, ServiceError } from "../../../../services/authz.js";
import {
  accessFromBody,
  addWorkLocation,
  auditAddressEdit,
  directoryPlacement,
  homeDirectoryLine,
  listWorkLocations,
  reasonCannotListInDirectory,
  setHomeAccessFeatures,
  setUseHomeAddress,
  withPublicPins,
} from "../../../../services/work-locations.js";

// A person's directory addresses, for the admin record. Staff with People write
// (enforced in the service, which also allows a member acting on themselves).
//
// GET returns the placement as well as the list, because the admin panel has to
// say plainly whether this person is being placed by their OWN address.
//
// Every write is audited (`auditAddressEdit`), as the record's own form audits
// a staff edit.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  // The read helpers in the service take no actor (the member's own page calls them
  // for itself), so reading SOMEONE ELSE's addresses is gated here. Without this a
  // signed-in member could enumerate other therapists' practice addresses. They
  // are the Find a therapist listing's (`person.listing`), which the Events and
  // Emails admins do not read.
  assertCan(locals.actor, "person.listing", "read");
  const id = params.id ?? "";
  const placement = await directoryPlacement(id);
  return Response.json({
    // Each with the pin Find a therapist shows for it, for the record's map.
    locations: withPublicPins(await listWorkLocations(id)),
    useHome: placement.useHome,
    hasHomeLocation: placement.hasHomeLocation,
    // 🛑 WHAT THE DIRECTORY WOULD ACTUALLY PUBLISH FOR THEIR OWN ADDRESS — the
    // district, never the doorstep, and their town where they have no postcode —
    // so the staff member on the phone reads the line the member reads.
    homeLine: await homeDirectoryLine(id),
    homeAccessFeatures: placement.homeAccessFeatures,
    optedIn: placement.optedIn,
    blockReason: await reasonCannotListInDirectory(id),
  });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { label?: string; addressLine?: string; town?: string; postcode?: string; accessFeatures?: unknown };
  const memberId = params.id ?? "";
  const r = await addWorkLocation(locals.actor, memberId, {
    label: body.label,
    addressLine: body.addressLine,
    town: body.town,
    postcode: String(body.postcode ?? ""),
    accessFeatures: accessFromBody(body.accessFeatures),
  });
  if (!r.ok) {
    // 🛑 THE SAME SENTENCES THE MEMBER GETS, FROM `lib/address-messages.ts`, so
    // the office and the member describe one refusal in the same words. A
    // postcode is not compulsory — an overseas practice is placed by its town —
    // so "nothing to place this by" is its own refusal and says which box to
    // fill.
    //
    // No "everything else has been saved": this is one address, posted on its
    // own, and there is no page for the claim to be about.
    throw new ServiceError("invalid", addressMessage(r.reason) ?? "That address couldn’t be saved.");
  }
  await auditAddressEdit(locals.actor, memberId, "workLocations");
  return Response.json({ id: r.id });
});

/**
 * This person's OWN address: publish or unpublish it as a directory location
 * (`useHome`), or answer its access ticks (`homeAccessFeatures`). One at a time;
 * the panel sends each as it is pressed.
 */
export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { useHome?: unknown; homeAccessFeatures?: unknown };
  const memberId = params.id ?? "";
  const access = accessFromBody(body.homeAccessFeatures);
  if (access !== undefined) {
    await setHomeAccessFeatures(locals.actor, memberId, access);
    await auditAddressEdit(locals.actor, memberId, "homeAccessFeatures");
    return Response.json({ ok: true });
  }
  const r = await setUseHomeAddress(locals.actor, memberId, body.useHome === true);
  if (!r.ok) throw new ServiceError("invalid", r.message ?? "That would leave them listed with no address.");
  if (r.changed) await auditAddressEdit(locals.actor, memberId, "directoryUseHomeAddress");
  return Response.json({ ok: true });
});
