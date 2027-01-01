// Events' rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const EVENTS_PARITY: AreaParity = {
  agentTools: {
    "POST /api/events/[id]/attachments": ["upload_event_file"],
    "POST /api/events/images": ["upload_event_file"],
    "GET /api/events": ["list_events"],
    "POST /api/events": ["create_event_draft"],
    // The editor's new speaker: the person, then their place on a live event.
    // create_person needs People at Edit, so an events role's key cannot make
    // the person yet, though its owner can on screen.
    "POST /api/events/speakers": ["create_person", "search_people", "change_live_event"],
    "GET /api/events/[id]/attendees": ["event_attendees"],
    "POST /api/events/[id]/attendees/export": ["export_attendees_csv"],
    "POST /api/events/[id]/cancel": ["cancel_event"],
    // A draft's details and speakers, publishing it, and a live event's details, booking,
    // place on the site, organisers (fewer only) and speakers; its ticket types
    // and prices stay in Harbour (E11).
    "PATCH /api/events/[id]": ["update_event_draft", "publish_event", "change_live_event"],
    "POST /api/bookings/[id]/cancel": ["cancel_booking"],
    "POST /api/events/[id]/messages": ["message_attendees"],
    // The speakers' note's recipients: get_event's people, with guests' addresses.
    "GET /api/events/[id]/messages/attendees": ["message_attendees"],
    "GET /api/events/[id]/messages/speakers": ["get_event", "message_attendees"],
    "POST /api/events/[id]/messages/speakers": ["message_attendees"],
    "GET /api/events/[id]": ["get_event"],
    "GET /api/events/[id]/messages": ["get_event"],
    "GET /api/events/[id]/reminders": ["get_event"],
    "GET /api/events/[id]/money": ["event_money"],
    "GET /api/events/[id]/waiting-list": ["waiting_list"],
    "GET /api/events/[id]/catering": ["export_event_catering"],
    "POST /api/events/[id]/catering/export": ["export_event_catering"],
    "GET /api/events/[id]/proposals": ["event_proposals"],
    "GET /api/events/[id]/proposals/[proposalId]": ["event_proposals"],
    "POST /api/events/[id]/proposals/export": ["export_event_proposals"],
    // The feedback, read only: its settings and form are set in Harbour.
    "GET /api/events/[id]/feedback": ["event_feedback"],
    "GET /api/events/[id]/feedback/results": ["event_feedback"],
    "POST /api/events/[id]/feedback/export": ["event_feedback"],
    "POST /api/events/[id]/duplicate": ["duplicate_event"],
    "POST /api/events/[id]/attendees": ["mark_attendance"],
    "DELETE /api/events/[id]/waiting-list/[entryId]": ["remove_from_waiting_list"],
    "POST /api/events/[id]/proposals/[proposalId]/link": ["triage_proposal"],
    "POST /api/events/[id]/proposals/[proposalId]/speakers": ["triage_proposal"],
    "POST /api/events/[id]/proposals/[proposalId]/decision": ["decide_proposals"],
    "POST /api/events/[id]/proposals/decision": ["decide_proposals"],
    // A reminder's audience is a saved view email_audiences lists, sized for
    // the event-reminders category.
    "POST /api/events/[id]/reminders": ["event_reminders"],
    "DELETE /api/events/[id]/reminders/[reminderId]": ["event_reminders"],
    "PUT /api/events/[id]/attend-reminder": ["event_reminders"],
    "GET /api/events/reminder-audiences": ["email_audiences", "event_reminders"],
    // A draft's form; a live event's is changed in Harbour, as its other details are.
    "GET /api/events/[id]/proposal-form": ["get_event"],
    "POST /api/events/[id]/proposal-form": ["proposal_form"],
    "GET /api/forms/[id]": ["get_event"],
    "POST /api/forms/[id]/questions": ["proposal_form"],
    "PUT /api/forms/[id]/questions": ["proposal_form"],
    "PATCH /api/forms/[id]/questions/[questionId]": ["proposal_form"],
    "DELETE /api/forms/[id]/questions/[questionId]": ["proposal_form"],
    // Phase 3b. A draft deleted; an event's certificates (who is owed one is
    // event_attendees' certificate field), recordings and call for proposals.
    "DELETE /api/events/[id]": ["delete_event_draft"],
    "POST /api/events/[id]/proposals/[proposalId]/spam": ["triage_proposal"],
    "DELETE /api/events/[id]/proposals/[proposalId]": ["triage_proposal"],
    "GET /api/events/[id]/cpd-certificates": ["event_attendees", "issue_cpd_certificates"],
    "POST /api/events/[id]/cpd-certificates": ["issue_cpd_certificates"],
    "GET /api/events/[id]/recordings": ["get_event", "event_recordings"],
    "POST /api/events/[id]/recordings": ["event_recordings"],
    "PATCH /api/events/[id]/recordings/[recordingId]": ["event_recordings"],
    "DELETE /api/events/[id]/recordings/[recordingId]": ["event_recordings"],
    // The closing day opens the call and schedules its emails.
    "PATCH /api/events/[id]/proposal-form": ["conference_calls"],
    "GET /api/events/[id]/proposal-calls": ["get_event", "conference_calls"],
    "POST /api/events/[id]/proposal-calls": ["conference_calls"],
    "PATCH /api/events/[id]/proposal-calls/[callId]": ["conference_calls"],
    "DELETE /api/events/[id]/proposal-calls/[callId]": ["conference_calls"],
    "GET /api/venues": ["find_venues"],
    "POST /api/venues": ["create_venue"],
  },
  websiteOnly: {
    "GET /api/events/[id]/recording-sale": "Not planned: a recording's ticket and prices stay in Harbour with the other ticket types (E11; 19 Nov)",
    "POST /api/events/[id]/recording-sale": "Not planned: a recording's ticket and prices stay in Harbour with the other ticket types (E11; 19 Nov)",
    "PUT /api/events/[id]/recording-sale": "Not planned: a recording's ticket and prices stay in Harbour with the other ticket types (E11; 19 Nov)",
    "DELETE /api/events/[id]/recording-sale": "Not planned: a recording's ticket and prices stay in Harbour with the other ticket types (E11; 19 Nov)",
    "PATCH /api/venues/[id]": "Risk 3: live events share a venue (E36; 28 Oct)",
    "DELETE /api/venues/[id]": "Risk 3: live events share a venue (E36; 28 Oct)",
    "GET /api/events/speakers": "The screen's own: whether a speaker's card offers to correct their address",
    "PATCH /api/events/speakers": "Sign-in and staff access: a mistyped new speaker's sign-in email, corrected on screen only, as update_contact_details refuses one",
    "GET /api/events/images": "The screen's own: the picture picker (website_files lists the library)",
    "PATCH /api/events/images": "Not planned: a picture already in the library is described with organise_files (E12)",
    "GET /api/events/[id]/attachment/[file]": "Public: an event's file, served to the event page",
    "POST /api/events/[id]/proposals": "Public: the proposal form a proposer sends",
    "POST /api/events/[id]/feedback": "The screen's own: makes the default feedback form on first look",
    "PATCH /api/events/[id]/feedback": "Not planned: feedback settings are set in Harbour (9 Nov)",
    "PUT /api/events/[id]/feedback/sessions": "Not planned: feedback settings are set in Harbour (9 Nov)",
    "POST /api/events/[id]/feedback/writer": "Sign-in and staff access: a superadmin finding who wrote a hidden feedback answer",
    "POST /api/events/[id]/waiting-list": "Public: joining a full event's waiting list from its page",
    "GET /api/events/form-defaults": "The screen's own: the add-an-event form's Zoom sentence",
    "POST /api/events/[id]/attendees/zoom-record": "Not planned: reading Zoom's record again is a staff button on the Attendees tab (18 Nov)",
  },
};
