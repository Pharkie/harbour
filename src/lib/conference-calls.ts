// The emails a conference sends about its own call for proposals: which email
// each one is, the list a conference starts with, and what holds one back.
// Pure + client-safe shared vocabulary (see CLAUDE.md). The timing and the
// states are every scheduled email's (lib/scheduled-emails.ts), so "12 weeks
// before" means one thing on the journal's screen and the conference's.

import { CALL_STATUS_LABEL, callOffsetLabel, templateOf, type CallStatus, type CallTemplate } from "./scheduled-emails.js";

export const CONFERENCE_CALL_TEMPLATES: CallTemplate[] = [
  { id: "call", label: "Call for proposals", systemEmailKey: "conference-call-for-proposals" },
  { id: "reminder", label: "Reminder", systemEmailKey: "conference-call-reminder" },
];

export type ConferenceCallTemplateId = CallTemplate["id"];

export const conferenceCallTemplate = (id: string): CallTemplate => templateOf(CONFERENCE_CALL_TEMPLATES, id);

/**
 * 🛑 THE EVENTS CATEGORY, AND NOT A SETTING. The key is `event-reminders` and
 * the member sees it labelled "Events" (lib/email-prefs.ts), whose description
 * already promises "invitations to give a talk". Which consent a send borrows
 * is the member's decision, so nobody picks it from a dropdown.
 */
export const CONFERENCE_CALL_CATEGORY = "event-reminders";

/** The members a call goes to, before the category's opt-outs: the shipped
 *  system view every event reminder starts with. */
export const CONFERENCE_CALL_VIEW = "Active members";

/** One entry in the list a conference starts with. */
export type ConferenceCallDefault = { offsetDays: number; template: ConferenceCallTemplateId };

/** What a conference's calls start as when the closing day is first set: 12
 *  weeks and 2 weeks before, the journal's pair. Every row is editable or
 *  deletable, and a conference whose rows have all been deleted sends nothing. */
export const DEFAULT_CONFERENCE_CALLS: ConferenceCallDefault[] = [
  { offsetDays: 84, template: "call" },
  { offsetDays: 14, template: "reminder" },
];

/**
 * Why a call will not send even when its day comes, or null when it will.
 *
 * 🛑 THE CALL HAS TO BE OPEN FOR THE EMAIL TO GO. An email asking members to
 * propose a session, sent while the event is unpublished or the form has no
 * questions, sends six hundred people to a page with nothing to fill in. So the
 * send is held, and the row says which of these is holding it.
 */
export type ConferenceCallHold = "cancelled" | "unpublished" | "no-questions";

export function conferenceCallHold(ev: { published: boolean; cancelled: boolean; questions: number }): ConferenceCallHold | null {
  if (ev.cancelled) return "cancelled";
  if (!ev.published) return "unpublished";
  if (ev.questions === 0) return "no-questions";
  return null;
}

export type ConferenceCallStatus = CallStatus;

export const CONFERENCE_CALL_STATUS_LABEL: Record<ConferenceCallStatus, string> = { ...CALL_STATUS_LABEL, blocked: "Needs a conference organiser" };

/** "12 weeks before proposals close", as the row and the picker both say it. */
export const conferenceCallOffsetLabel = (days: number): string => `${callOffsetLabel(days)} proposals close`;
