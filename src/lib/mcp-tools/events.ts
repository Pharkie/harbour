// Events' tools (services/mcp-events.ts): the route each call is screened as,
// and how the key's route table treats it (lib/api-key-routes.ts). Client-safe.

import { aloneOf, peopleListed, type KeyHold, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

/** What `event_reminders` does (services/agent-events-reminders.ts). */
export const REMINDER_ACTIONS = ["add", "remove", "attend_on", "attend_off"] as const;
/** The most proposals one `decide_proposals` call decides: each is named on the card. */
export const MAX_KEY_DECISIONS = 50;
/** What `conference_calls` does (services/agent-events-calls.ts). */
export const CALL_ACTIONS = ["set_close_day", "add", "change", "remove"] as const;
export type CallAction = (typeof CALL_ACTIONS)[number];
/** What `event_recordings` does (services/agent-events-records.ts). */
export const RECORDING_ACTIONS = ["add", "change", "remove"] as const;
export type RecordingAction = (typeof RECORDING_ACTIONS)[number];
/** What `triage_proposal` does; the last two delete the proposal. */
export const TRIAGE_ACTIONS = ["link_to_member", "add_to_speakers", "delete", "mark_spam"] as const;
// Linking a guest's proposal stays ordinary; adding its proposer to the
// speakers names them on the event's page, from a record nobody has looked at.
// Deleting one, or marking it spam (which deletes it), can't be undone, and the
// id can name the wrong proposal with nobody looking.
const PROPOSAL_DELETE: KeyHold = { hold: "alone", what: "delete a proposal", risk: 3, where: "Events, on the event, Proposals", when: (body) => body.action === "delete" || body.action === "mark_spam" };

export const EVENTS_TOOLS = {
  // The event's picture or a file, from an upload (services/agent-uploads.ts).
  upload_event_file: { method: "POST", route: "/api/mcp/tools/upload_event_file/[id]", id: "event_id" },
  list_events: { method: "GET", route: "/api/mcp/tools/list_events" },
  // One event in full, by sections; what it has taken; its waiting list.
  get_event: { method: "GET", route: "/api/mcp/tools/get_event" },
  event_money: { method: "GET", route: "/api/mcp/tools/event_money" },
  waiting_list: { method: "GET", route: "/api/mcp/tools/waiting_list" },
  event_attendees: { method: "GET", route: "/api/mcp/tools/event_attendees" },
  export_attendees_csv: { method: "GET", route: "/api/mcp/tools/export_attendees_csv" },
  // Drafts (services/agent-drafts.ts). A create names no record yet: its
  // request is logged against the new one once made (`noteKeyCreated`).
  create_event_draft: { method: "POST", route: "/api/mcp/tools/create_event_draft" },
  update_event_draft: { method: "POST", route: "/api/mcp/tools/update_event_draft/[id]", id: "event_id" },
  publish_event: { method: "POST", route: "/api/mcp/tools/publish_event/[id]", id: "event_id" },
  // Venues (services/venues.ts): find one, or add a new one. Changing one
  // stays in Harbour: live events share it.
  find_venues: { method: "GET", route: "/api/mcp/tools/find_venues" },
  create_venue: { method: "POST", route: "/api/mcp/tools/create_venue" },
  event_proposals: { method: "GET", route: "/api/mcp/tools/event_proposals" },
  // One event's feedback, named only where its setting shows names.
  event_feedback: { method: "GET", route: "/api/mcp/tools/event_feedback" },
  // The two event downloads: the rows the CSVs hold.
  export_event_proposals: { method: "GET", route: "/api/mcp/tools/export_event_proposals" },
  export_event_catering: { method: "GET", route: "/api/mcp/tools/export_event_catering" },
  // Phase C: many people and money (services/agent-wide-changes.ts).
  cancel_event: { method: "POST", route: "/api/mcp/tools/cancel_event/[id]", id: "event_id" },
  // Phase 2: ordinary writes, one event's own records each.
  duplicate_event: { method: "POST", route: "/api/mcp/tools/duplicate_event/[id]", id: "event_id" },
  mark_attendance: { method: "POST", route: "/api/mcp/tools/mark_attendance/[id]", id: "event_id" },
  remove_from_waiting_list: { method: "POST", route: "/api/mcp/tools/remove_from_waiting_list/[id]", id: "event_id" },
  triage_proposal: { method: "POST", route: "/api/mcp/tools/triage_proposal/[id]", id: "event_id" },
  proposal_form: { method: "POST", route: "/api/mcp/tools/proposal_form/[id]", id: "event_id" },
  // Event settings, read only.
  event_settings: { method: "GET", route: "/api/mcp/tools/event_settings" },
  // Phase 3a (services/agent-events-changes.ts).
  change_live_event: { method: "POST", route: "/api/mcp/tools/change_live_event/[id]", id: "event_id" },
  cancel_booking: { method: "POST", route: "/api/mcp/tools/cancel_booking/[id]", id: "booking_id" },
  message_attendees: { method: "POST", route: "/api/mcp/tools/message_attendees/[id]", id: "event_id" },
  event_reminders: { method: "POST", route: "/api/mcp/tools/event_reminders/[id]", id: "event_id" },
  decide_proposals: { method: "POST", route: "/api/mcp/tools/decide_proposals/[id]", id: "event_id" },
  // Phase 3b (services/agent-events-records.ts, agent-events-calls.ts).
  delete_event_draft: { method: "POST", route: "/api/mcp/tools/delete_event_draft/[id]", id: "event_id" },
  issue_cpd_certificates: { method: "POST", route: "/api/mcp/tools/issue_cpd_certificates/[id]", id: "event_id" },
  event_recordings: { method: "POST", route: "/api/mcp/tools/event_recordings/[id]", id: "event_id" },
  conference_calls: { method: "POST", route: "/api/mcp/tools/conference_calls/[id]", id: "event_id" },
} as const satisfies Record<string, McpToolRoute>;

export const EVENTS_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  "/api/mcp/tools/upload_event_file/[id]": { POST: "ordinary" },
  "/api/mcp/tools/list_events": "ordinary",
  // The organisers and speakers it names, who paid, who is waiting: they count.
  "/api/mcp/tools/get_event": peopleListed,
  "/api/mcp/tools/event_money": peopleListed,
  "/api/mcp/tools/waiting_list": peopleListed,
  "/api/mcp/tools/event_attendees": peopleListed,
  "/api/mcp/tools/export_attendees_csv": peopleListed,
  // Drafts: one record each, under the write limits; publishing runs at once.
  "/api/mcp/tools/create_event_draft": { POST: "ordinary" },
  "/api/mcp/tools/update_event_draft/[id]": { POST: "ordinary" },
  // Publishing runs at once and schedules the event's emails; one due within
  // 24 hours is Harbour's alone (services/agent-soon-email.ts), and taking
  // the event off the site before a reminder's time stops it.
  "/api/mcp/tools/publish_event/[id]": { POST: "ordinary" },
  "/api/mcp/tools/find_venues": "ordinary",
  // A new venue, used by nothing yet: one record, under the write limits.
  "/api/mcp/tools/create_venue": { POST: "ordinary" },
  // One event's proposals, the proposers named: they count.
  "/api/mcp/tools/event_proposals": peopleListed,
  // One event's feedback: a named answer names its writer, so they count.
  "/api/mcp/tools/event_feedback": peopleListed,
  // One event's proposals download, the proposers named: they count.
  "/api/mcp/tools/export_event_proposals": peopleListed,
  // One event's catering list, health information about named people: they
  // count.
  "/api/mcp/tools/export_event_catering": peopleListed,
  "/api/mcp/tools/cancel_event/[id]": { POST: aloneOf("cancel an event", 2, "Events, on the event") },
  // Ordinary: a draft copy, nothing on the site; attendance on a past event
  // (ten places or more at once wait for the owner, as any write's list does);
  // one entry off a waiting list, which sends nothing; a guest proposal linked
  // to the member with its address; and a draft's form. None answers with a
  // person.
  "/api/mcp/tools/duplicate_event/[id]": { POST: "ordinary" },
  "/api/mcp/tools/mark_attendance/[id]": { POST: "ordinary" },
  "/api/mcp/tools/remove_from_waiting_list/[id]": { POST: aloneOf("take someone off a waiting list", 3, "Events, on the event, Waiting list") },
  "/api/mcp/tools/triage_proposal/[id]": { POST: PROPOSAL_DELETE },
  "/api/mcp/tools/proposal_form/[id]": { POST: "ordinary" },
  // Which events the committee's free ticket reaches: no one named.
  "/api/mcp/tools/event_settings": "ordinary",
  // Phase 3a. A live event's change shows on its page at once, in words a key
  // may have read anywhere (risk 1). One booking cancelled refunds it and
  // emails them, and the id can name the wrong person's place with nobody
  // looking (risk 3). A note to those booked or the speakers goes out in the
  // key's own words (risk 1). Each route check counts whom it names.
  "/api/mcp/tools/change_live_event/[id]": { POST: "ordinary" },
  "/api/mcp/tools/cancel_booking/[id]": { POST: aloneOf("cancel a booking", 3, "Events, on the event, Attendees") },
  "/api/mcp/tools/message_attendees/[id]": { POST: aloneOf("email an event's people", 1, "Events, on the event, Message attendees") },
  // An event's reminders: a reminder to book
  // reaches a saved view of people the event never met, and the one to those
  // booked carries the joining details (risk 2). Each sends only while the
  // event is on the site, at its time: taking it off or removing it stops it.
  "/api/mcp/tools/event_reminders/[id]": { POST: "ordinary" },
  // Accepting or declining emails each proposer, on proposals whose words
  // anyone may have typed for an agent to read (risk 1), with the key's note.
  "/api/mcp/tools/decide_proposals/[id]": { POST: aloneOf("accept or decline proposals", 1, "Events, on the event, Proposals") },
  // Phase 3b. Deleting a draft can't be undone, and the id can name the wrong
  // event with nobody looking (risk 3). Certificates email everyone owed one
  // at once (risk 2). A recording's link and words are the key's, put in
  // front of members (risk 1): removing one deletes it and its passcode for
  // good, and making one public puts a members' link and passcode on the
  // public page, so both are Harbour's alone (risk 3). A call for proposals
  // schedules emails to every member who gets Events emails (risk 2),
  // opening the call on the site.
  "/api/mcp/tools/delete_event_draft/[id]": { POST: aloneOf("delete an event", 3, "Events, on the event") },
  "/api/mcp/tools/issue_cpd_certificates/[id]": { POST: aloneOf("issue CPD certificates", 2, "Events, on the event, Attendees") },
  "/api/mcp/tools/event_recordings/[id]": {
    POST: { hold: "alone", what: "remove a recording, or show one to the public", risk: 3, where: "Events, on the event, Recordings", when: (body) => body.action === "remove" || body.visibility === "public" },
  },
  "/api/mcp/tools/conference_calls/[id]": { POST: aloneOf("change a call for proposals and the emails it schedules", 2, "Events, on the event, Call for proposals") },
};
