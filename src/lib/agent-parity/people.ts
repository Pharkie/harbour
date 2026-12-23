// People's rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const PEOPLE_PARITY: AreaParity = {
  agentTools: {
    "POST /api/members/[id]/photo": ["add_person_photo", "replace_person_photo", "remove_person_photo"],
    "DELETE /api/members/[id]/photo": ["remove_person_photo"],
    "POST /api/members/[id]/speaker-photo": ["add_person_photo", "replace_person_photo"],
    "DELETE /api/members/[id]/speaker-photo": ["remove_person_photo"],
    "GET /api/people/lookup": ["search_people"],
    "GET /api/members/[id]": ["get_person"],
    "GET /api/members/[id]/history": ["person_history"],
    // The count only: the list itself is the register, kept in Harbour (P3, #28).
    "GET /api/members": ["count_people"],
    "GET /api/saved-views": ["saved_views"],
    "GET /api/members/duplicates": ["duplicate_groups"],
    "GET /api/members/[id]/payments": ["get_person"],
    "GET /api/members/[id]/notes": ["get_person"],
    "GET /api/members/[id]/email-prefs": ["get_person"],
    "GET /api/members/erasure-requests": ["erasure_requests"],
    "GET /api/members/[id]/export": ["person_data_export"],
    "GET /api/members/[id]/erasure-request": ["request_erasure"],
    "POST /api/members/[id]/erasure-request": ["request_erasure"],
    "POST /api/exports/people": ["export_people_csv"],
    "POST /api/members": ["create_person"],
    "POST /api/members/merge": ["merge_people"],
    // Archive and reinstate; its erase stays signed in (P30).
    "POST /api/members/[id]/filing": ["archive_person"],
    "POST /api/saved-views": ["save_view"],
    "DELETE /api/saved-views/[id]": ["save_view"],
    "POST /api/members/[id]/notes": ["add_staff_note"],
    // Opting out only: opting a member in stays theirs.
    "PATCH /api/members/[id]/email-prefs": ["unsubscribe_person"],
    "GET /api/members/[id]/message": ["message_person"],
    "POST /api/members/[id]/message": ["message_person"],
    // Emailing the member their link only; copying it stays in Harbour (S3).
    "POST /api/members/[id]/password": ["send_sign_in_link"],
    "GET /api/members/[id]/work-locations": ["get_person", "update_listing"],
    "POST /api/members/[id]/work-locations": ["update_listing"],
    // Publishing their own address; its access ticks stay in Harbour.
    "PATCH /api/members/[id]/work-locations": ["update_listing"],
    "PATCH /api/members/[id]/work-locations/[locationId]": ["update_listing"],
    "DELETE /api/members/[id]/notes/[noteId]": ["delete_staff_note"],
    // The record's save, field by field; putting a listing up stays the member's (P15).
    "PATCH /api/members/[id]": ["update_contact_details", "set_directory_listing", "update_person", "set_membership_dates", "update_listing", "set_ukcp_registration"],
    "DELETE /api/members/[id]/work-locations/[locationId]": ["update_listing"],
  },
  websiteOnly: {
    "GET /api/members/map": "Risk 2: the register, every member's address on a map (P5, #28)",
    "GET /api/members/map-place": "The screen's own: where a place typed into the People map is",
    "GET /api/members/[id]/filing": "Risk 3: the erase inventory, the first step of erasing a record, which can't be undone; erasing stays signed in (P30)",
    "POST /api/members/erasure-requests/[id]/discharge": "Risk 3: carrying out an erasure can't be undone; a key starts the request, staff carry it out (P30)",
    "GET /api/members/[id]/photo": "The screen's own: the photo as the page draws it",
    "GET /api/members/[id]/speaker-photo": "The screen's own: the photo as the page draws it",
    "GET /api/members/[id]/speaker-card": "The screen's own: the card the event editor starts a just-picked speaker or host from",
  },
};
