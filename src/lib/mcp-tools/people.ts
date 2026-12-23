// People's tools (services/mcp-people.ts): the route each call is screened as,
// and how the key's route table treats it (lib/api-key-routes.ts). Client-safe.

import { aloneOf, person, peopleListed, type KeyHold, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const PEOPLE_TOOLS = {
  // A photo, from an upload (services/agent-uploads.ts).
  add_person_photo: { method: "POST", route: "/api/mcp/tools/add_person_photo/[id]", id: "person_id" },
  replace_person_photo: { method: "POST", route: "/api/mcp/tools/replace_person_photo/[id]", id: "person_id" },
  remove_person_photo: { method: "POST", route: "/api/mcp/tools/remove_person_photo/[id]", id: "person_id" },
  search_people: { method: "GET", route: "/api/mcp/tools/search_people" },
  get_person: { method: "GET", route: "/api/mcp/tools/get_person/[id]", id: "person_id" },
  person_bookings: { method: "GET", route: "/api/mcp/tools/person_bookings/[id]", id: "person_id" },
  update_contact_details: { method: "POST", route: "/api/mcp/tools/update_contact_details/[id]", id: "person_id" },
  set_directory_listing: { method: "POST", route: "/api/mcp/tools/set_directory_listing/[id]", id: "person_id" },
  person_history: { method: "GET", route: "/api/mcp/tools/person_history/[id]", id: "person_id" },
  export_people_csv: { method: "GET", route: "/api/mcp/tools/export_people_csv" },
  count_people: { method: "GET", route: "/api/mcp/tools/count_people" },
  saved_views: { method: "GET", route: "/api/mcp/tools/saved_views" },
  duplicate_groups: { method: "GET", route: "/api/mcp/tools/duplicate_groups" },
  erasure_requests: { method: "GET", route: "/api/mcp/tools/erasure_requests" },
  person_data_export: { method: "GET", route: "/api/mcp/tools/person_data_export/[id]", id: "person_id" },
  // Phase C: cannot be undone (services/agent-wide-changes.ts).
  request_erasure: { method: "POST", route: "/api/mcp/tools/request_erasure/[id]", id: "person_id" },
  // Phase 2: ordinary writes, each one reversible record.
  create_person: { method: "POST", route: "/api/mcp/tools/create_person" },
  update_person: { method: "POST", route: "/api/mcp/tools/update_person/[id]", id: "person_id" },
  add_staff_note: { method: "POST", route: "/api/mcp/tools/add_staff_note/[id]", id: "person_id" },
  // The view to delete is in the path, so each deletion is its own record
  // toward the key's bulk limit; a save is "none", a create.
  save_view: { method: "POST", route: "/api/mcp/tools/save_view/[id]", id: "delete_view_id" },
  // Phase 3a: each can't be undone (services/agent-people-changes.ts).
  // The merge's path names the record that goes.
  merge_people: { method: "POST", route: "/api/mcp/tools/merge_people/[id]", id: "merge_id" },
  archive_person: { method: "POST", route: "/api/mcp/tools/archive_person/[id]", id: "person_id" },
  // Phase 3a: one person each (services/agent-member-changes.ts).
  set_membership_dates: { method: "POST", route: "/api/mcp/tools/set_membership_dates/[id]", id: "person_id" },
  update_listing: { method: "POST", route: "/api/mcp/tools/update_listing/[id]", id: "person_id" },
  unsubscribe_person: { method: "POST", route: "/api/mcp/tools/unsubscribe_person/[id]", id: "person_id" },
  message_person: { method: "POST", route: "/api/mcp/tools/message_person/[id]", id: "person_id" },
  // A member's own sign-in link, to the address on file (services/agent-sign-in-link.ts).
  send_sign_in_link: { method: "POST", route: "/api/mcp/tools/send_sign_in_link/[id]", id: "person_id" },
  // Phase 3b: one person each (services/agent-people-records.ts).
  delete_staff_note: { method: "POST", route: "/api/mcp/tools/delete_staff_note/[id]", id: "person_id" },
  set_ukcp_registration: { method: "POST", route: "/api/mcp/tools/set_ukcp_registration/[id]", id: "person_id", module: "ukcp" },
} as const satisfies Record<string, McpToolRoute>;

// 🛑 A PERSON'S SIGN-IN EMAIL: a reset link follows the address, so a key that
// changes it could sign in as them. Harbour's alone, for every key
// (services/staff-logins.ts).
/** Set by `update_contact_details`' handler, never the agent: the town and
 *  postcode are their Find a therapist listing's (services/agent-member-changes.ts
 *  `addressIsPublic`). */
export const PUBLIC_ADDRESS_FLAG = "address_on_website";

// 🛑 A LISTING'S TOWN AND MAP PIN: someone who publishes their own address
// is shown at its town, and pinned by its postcode, whenever they are listed
// (opted in, or switched off by someone else: paused or lapsed, they come
// back without choosing it again). Changing either goes public in a key's
// words (risk 1), so its words are checked as a public name's are
// (services/agent-member-changes.ts `assertPublicAddress`).

const SIGN_IN_EMAIL: KeyHold = { hold: "alone", what: "change a person's sign-in email address", risk: 4, where: "On their record in Harbour, People", when: (body) => body.email != null };

/** `update_person`'s arguments, by the `MemberUpdate` field each sets
 *  (services/members-update.ts). */
export const PERSON_ARGS = { name: "name", legal_name: "legalName", pronouns: "pronouns", access_needs: "accessNeeds" } as const;

/** The update `update_person`'s arguments ask for: only the fields given. */
export function personUpdateOf(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(PERSON_ARGS).flatMap(([arg, field]) => (args[arg] !== undefined ? [[field, args[arg]]] : [])));
}

export const PEOPLE_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  // A photo replaced or removed goes to the bin (services/photo-bin.ts).
  "/api/mcp/tools/add_person_photo/[id]": { POST: person("id") },
  "/api/mcp/tools/replace_person_photo/[id]": { POST: person("id") },
  "/api/mcp/tools/remove_person_photo/[id]": { POST: person("id") },
  "/api/mcp/tools/search_people": peopleListed,
  "/api/mcp/tools/get_person/[id]": person("id"),
  "/api/mcp/tools/person_bookings/[id]": person("id"),
  // Answers with the person's name and email, so it counts as opening them.
  "/api/mcp/tools/update_contact_details/[id]": { POST: person("id", SIGN_IN_EMAIL) },
  // Answers with the person's name, so it counts as opening them.
  "/api/mcp/tools/set_directory_listing/[id]": { POST: person("id") },
  // One person's record changes, field names only: counts as opening them.
  "/api/mcp/tools/person_history/[id]": person("id"),
  // A list of named people the agent already holds: runs, each counted toward the key's cap.
  "/api/mcp/tools/export_people_csv": peopleListed,
  // A number only, and the views' names and filters: nobody named.
  "/api/mcp/tools/count_people": "ordinary",
  "/api/mcp/tools/saved_views": "ordinary",
  // Lists naming people: each counts the people it returns.
  "/api/mcp/tools/duplicate_groups": peopleListed,
  "/api/mcp/tools/erasure_requests": peopleListed,
  // One person's whole record, as the staff screen downloads it: counts as
  // opening them (the 2 Nov ruling: ordinary, under the hourly cap).
  "/api/mcp/tools/person_data_export/[id]": person("id"),
  // One person, named by the path: counts as opening them.
  "/api/mcp/tools/request_erasure/[id]": { POST: person("id", aloneOf("log an erasure request for a person", 3, "On their record in Harbour, People, Erase")) },
  // One new record, no roles: nothing is charged until they pay (the 2 Nov
  // ruling). Answers with whom it made, so it counts them.
  "/api/mcp/tools/create_person": { POST: peopleListed },
  // One person, named by the path: counts as opening them.
  "/api/mcp/tools/update_person/[id]": { POST: person("id") },
  "/api/mcp/tools/add_staff_note/[id]": { POST: person("id") },
  // A view's name and filter: nobody named. The filter is checked against the
  // owner's own list (services/saved-views.ts `createSavedView`).
  "/api/mcp/tools/save_view/[id]": { POST: "ordinary" },
  // Phase 3a. A merge deletes one record into another, and archiving turns a
  // person's listing and mailing flags off without remembering them: neither
  // can be undone, and either can land on the wrong one of two near-identical
  // records with nobody looking (risk 3). The route check counts both
  // people a merge names.
  "/api/mcp/tools/merge_people/[id]": { POST: person("id", aloneOf("merge two people's records into one", 3, "People, Duplicates")) },
  "/api/mcp/tools/archive_person/[id]": { POST: person("id", aloneOf("archive or reinstate a person's record", 3, "On their record in Harbour, People")) },
  // Phase 3a, one person each, counted as opening them. A status or renewal
  // date can land on the wrong one of two records with nobody looking (risk
  // 3). A listing is public, in words a key may have read anywhere (risk 1).
  // An opt-out is theirs to undo, never staff's, so a wrong one is lost to the
  // Society (risk 3). A note goes out in the key's own words (risk 1).
  "/api/mcp/tools/set_membership_dates/[id]": { POST: person("id") },
  "/api/mcp/tools/update_listing/[id]": { POST: person("id") },
  "/api/mcp/tools/unsubscribe_person/[id]": { POST: person("id", aloneOf("opt a person out of the Society's emails", 3, "On their record in Harbour, People")) },
  "/api/mcp/tools/message_person/[id]": { POST: person("id", aloneOf("email a person", 1, "On their record in Harbour, People, Email")) },
  // The link goes only to the member's own address and never to the agent (risk
  // 4 is why only a superadmin's key may: services/agent-sign-in-link.ts).
  "/api/mcp/tools/send_sign_in_link/[id]": { POST: person("id") },
  // Phase 3b, one person each, counted as opening them. A deleted note can't
  // be undone, and the UKCP register sets which years a member renews and at
  // what fee: either can land on the wrong record with nobody looking (risk 3).
  "/api/mcp/tools/delete_staff_note/[id]": { POST: person("id", aloneOf("delete a staff note", 3, "On their record in Harbour, People, Notes")) },
  "/api/mcp/tools/set_ukcp_registration/[id]": { POST: person("id", aloneOf("change the UKCP register", 3, "On their record in Harbour, People, UKCP")) },
};
