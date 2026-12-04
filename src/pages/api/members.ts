import type { APIRoute } from "astro";

import { createMember, listMembers, type NewMemberInput } from "../../services/members.js";
import { listTierOptions } from "../../services/membership.js";
import { listSpokeAtEvents } from "../../services/people-facets.js";
import { jsonRoute } from "../../services/authz.js";
import { listFieldVisible } from "../../lib/people-list.js";

// Thin REST adapter over the members service: resolve the locals.actor, call the
// service, map errors to HTTP. No DB access here. Out-of-process consumers
// (the admin SPA, external integrations) use this; SSR pages call the service
// directly in-process instead.
export const prerender = false;

// 🛑 The tier vocabulary travels with the people, in one payload.
//
// Every row carries its tier's slug, name and price, and this list carries every
// tier, including ones nobody currently holds, so the facet can offer them. The
// admin island must hold no copy of the tiers or their prices: the tiers screen
// is the one source.
//
// One fetch rather than two because the People list needs both together: a
// second round trip would paint the rate column as "—" until it landed.
// `listMembers` has already asserted the list, and a tier's name and price are
// on the public /membership page anyway.
//
// The Spoke at facet's events travel the same way, for the same reason: each
// row carries event ids, and the rail needs a title for each. Only to a role
// whose rows carry the facet (lib/people-list.ts): an empty list otherwise.
export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const data = await listMembers(locals.actor);
  const [tiers, spokeAtEvents] = await Promise.all([listTierOptions(), listFieldVisible(locals.actor, "spokeAt") ? listSpokeAtEvents(locals.actor) : []]);
  return Response.json({ members: data, tiers, spokeAtEvents });
});

// The fields POST forwards to createMember, named ONCE.
//
// 🛑 A field missing here is silently discarded: the person is created, just
// wrong, and nothing fails. So the assertions below make a field added to
// NewMemberInput and not named here fail `bun run typecheck`, which is part of
// the gate.
//
// It stays a list rather than becoming a spread of the request body, because
// this route is the out-of-process entry point and a caller must not be able to
// post a key the service should not honour.
//
// 🛑 `password` is absent on purpose: staff never hold a member credential, and
// new members and new admins alike get in from a link they complete themselves.
// It is not a field of NewMemberInput, so a pick over NewMemberInput's own keys
// cannot forward it, and the `satisfies` below rejects anyone who adds it here.
//
// Exported for the route's integration test, which asserts it covers every name
// in here, so a new field has to grow an assertion that it SURVIVES the trip,
// not just an entry saying it is forwarded.
export const CREATE_MEMBER_FIELDS = [
  "name",
  "email",
  "accreditation",
  "town",
  "settings",
  "clientTypes",
  "workTypes",
  "bio",
  "phone",
  "address",
  "addressLine2",
  "postcode",
  "workEmail",
  "country",
  "ukcpRegistered",
  "tierSlug",
  "status",
  "renewalDate",
  "roles",
] as const satisfies readonly (keyof NewMemberInput)[];

/** Any NewMemberInput field the list above forgot. Empty, or the build breaks. */
type DroppedField = Exclude<keyof NewMemberInput, (typeof CREATE_MEMBER_FIELDS)[number]>;
// Add a field to NewMemberInput without naming it above and this stops
// compiling, with the missing field's name as the expected type. (The `satisfies`
// on the list covers the other direction: a name here that is not a field.)
const _everyInputFieldIsForwarded: [DroppedField] extends [never] ? true : DroppedField = true;

// Create a member (the admin "Add person" flow) with profile + membership.
export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: Partial<NewMemberInput>;
  try {
    body = (await request.json()) as Partial<NewMemberInput>;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  // `email` is the one field NewMemberInput requires. Seeding it empty rather
  // than asserting the body has it keeps the validation in one place:
  // createMember answers a missing address with "A valid email address is
  // required", exactly as it does for a blank one.
  const input: NewMemberInput = { email: "" };
  for (const field of CREATE_MEMBER_FIELDS) {
    const value = body[field];
    // An absent key is left absent rather than forced to a default — every
    // field createMember treats as required already reads it as `?? ""`.
    if (value !== undefined) (input as Record<string, unknown>)[field] = value;
  }
  const { id } = await createMember(locals.actor, input);
  return Response.json({ id });
});
