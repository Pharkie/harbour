// Calls for contributions to the journal: which emails a journal
// issue sends before its submissions deadline, and the defaults a new issue
// starts with. Pure + client-safe shared vocabulary (see CLAUDE.md). The timing
// and the states are every scheduled email's (lib/scheduled-emails.ts).
//
// 🛑 THE ANCHOR IS AN ISSUE, NOT A CALENDAR. The submissions deadline belongs to
// the issue the way a start time belongs to an event.

import {
  CALL_STATUS_LABEL,
  isCallOffset,
  isTemplateIn,
  normaliseSendTime,
  templateOf,
  DEFAULT_SEND_AT_TIME,
  type CallStatus,
  type CallTemplate,
} from "./scheduled-emails.js";

export const JOURNAL_CALL_TEMPLATES: CallTemplate[] = [
  { id: "call", label: "Call for contributions", systemEmailKey: "journal-call-for-papers" },
  { id: "reminder", label: "Reminder", systemEmailKey: "journal-call-reminder" },
];

export type JournalCallTemplateId = CallTemplate["id"];

export const isCallTemplate = (id: unknown): id is JournalCallTemplateId => isTemplateIn(JOURNAL_CALL_TEMPLATES, id);

export const callTemplate = (id: string): CallTemplate => templateOf(JOURNAL_CALL_TEMPLATES, id);

export const callTemplateLabel = (id: string): string => callTemplate(id).label;

/**
 * 🛑 THE CALLS SEND UNDER THE JOURNAL'S OWN CATEGORY, AND IT IS NOT A SETTING.
 * Somebody who does not want the Society's regular roundup has not said they do
 * not want to be asked to write, and which consent a send borrows is the
 * member's decision, not the office's.
 */
export const JOURNAL_CALL_CATEGORY = "journal";

/** One entry in the list a new issue starts with. */
export type JournalCallDefault = { offsetDays: number; template: JournalCallTemplateId };

/** More than a handful is a different publication, not a setting. */
export const MAX_DEFAULT_CALLS = 6;

/**
 * What a new issue's calls start as: 12 weeks and 2 weeks before. A starting
 * point only: the list is editable at Journal → Journal settings, and every
 * call on the issue afterwards. An empty list means a new issue schedules
 * nothing.
 */
export const DEFAULT_JOURNAL_CALLS: JournalCallDefault[] = [
  { offsetDays: 84, template: "call" },
  { offsetDays: 14, template: "reminder" },
];

export type JournalCallDefaults = {
  /** The time every journal email goes out, London. One setting for all of
   *  them, not one per email. */
  sendAtTime: string;
  /** The audience key a new issue's calls start with ("view:<id>"), or "" for
   *  "the shipped Active members view". Stored as the key so it round-trips
   *  through the same picker the composer uses. */
  audienceKey: string;
  calls: JournalCallDefault[];
};

export const DEFAULT_JOURNAL_CALL_DEFAULTS: JournalCallDefaults = {
  sendAtTime: DEFAULT_SEND_AT_TIME,
  audienceKey: "",
  calls: DEFAULT_JOURNAL_CALLS,
};

/** The migration's column default, as a string, so the schema mirror, the
 *  migration and this file can be pinned to each other by a unit test. */
export const DEFAULT_JOURNAL_CALL_DEFAULTS_JSON = JSON.stringify(DEFAULT_JOURNAL_CALL_DEFAULTS);

/** Snap to an OFFERED offset: the screens only ever show these, so a stored 37
 *  would render as a dropdown with nothing selected. */
const snapOffset = (v: unknown, fallback: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && isCallOffset(n) ? n : fallback;
};

/** Coerce untrusted JSON into a usable default list. Repairs rather than throws,
 *  the settings convention: the screen has no per-field error and refusing the
 *  save would lose the rows typed beside it. */
export function parseJournalCallDefaults(value: unknown): JournalCallDefaults {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_JOURNAL_CALL_DEFAULTS };
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_JOURNAL_CALL_DEFAULTS };
  const r = raw as Record<string, unknown>;
  const rows = Array.isArray(r.calls) ? r.calls : [];
  const calls: JournalCallDefault[] = [];
  for (const item of rows.slice(0, MAX_DEFAULT_CALLS)) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    calls.push({
      offsetDays: snapOffset(c.offsetDays, DEFAULT_JOURNAL_CALLS[0]!.offsetDays),
      template: isCallTemplate(c.template) ? c.template : "call",
    });
  }
  return {
    sendAtTime: normaliseSendTime(r.sendAtTime),
    audienceKey: typeof r.audienceKey === "string" ? r.audienceKey.slice(0, 200) : "",
    // 🛑 AN EMPTY LIST IS KEPT, NOT REPLACED: "schedule nothing for a new issue"
    // is a real instruction.
    calls: Array.isArray(r.calls) ? calls : DEFAULT_JOURNAL_CALLS,
  };
}

/** A journal email is never held: there is no call to open. */
export type JournalCallStatus = Exclude<CallStatus, "held" | "past">;

/** "Needs a journal admin" says what to do about it, because it is the only
 *  state the reader cannot fix alone. */
export const JOURNAL_CALL_STATUS_LABEL: Record<JournalCallStatus, string> = { ...CALL_STATUS_LABEL, blocked: "Needs a journal admin" };
