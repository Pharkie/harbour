import type { APIRoute } from "astro";

import { addressMessage } from "../../../../../lib/address-messages.js";
import { jsonRoute, ServiceError } from "../../../../../services/authz.js";
import { accessFromBody, auditAddressEdit, removeWorkLocation, updateWorkLocation } from "../../../../../services/work-locations.js";

// One practice address on a person's record: edit or remove it. Authorization and
// the directory invariant both live in the service — the member id in the path is
// not trusted, because the service reads the owner from the row itself.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { label?: string; addressLine?: string; town?: string; postcode?: string; accessFeatures?: unknown };
  // Absent access leaves the stored ticks alone: an edit from a card that does
  // not ask (an online-only member's) must not clear them.
  const r = await updateWorkLocation(locals.actor, params.locationId ?? "", {
    label: body.label,
    addressLine: body.addressLine,
    town: body.town,
    postcode: body.postcode,
    accessFeatures: accessFromBody(body.accessFeatures),
  });
  if (!r.ok) {
    if (r.reason === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
    // An edit that clears the postcode is only wrong if it leaves nothing to
    // place the address by, so the two refusals read differently. Same map as
    // the wizard's banner, `/account/profile` and the sibling POST route —
    // lib/address-messages.ts — so an address that fails to save says one thing
    // whoever is typing it.
    throw new ServiceError("invalid", addressMessage(r.reason) ?? "That address couldn’t be saved.");
  }
  await auditAddressEdit(locals.actor, r.memberId, "workLocations");
  return Response.json({ ok: true });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const r = await removeWorkLocation(locals.actor, params.locationId ?? "");
  if (!r.ok) {
    if (r.reason === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
    // The refusal that matters: removing the last thing placing a listed member.
    // Its wording comes from lib/work-locations.ts so member and staff read the
    // same sentence about the same rule.
    throw new ServiceError("invalid", r.message ?? "That would leave them listed with no address.");
  }
  await auditAddressEdit(locals.actor, r.memberId, "workLocations");
  return Response.json({ ok: true });
});
