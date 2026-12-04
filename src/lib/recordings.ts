// Who may watch a recording, and how a recording's link is described. Pure (no
// db/env/service imports) so the SSR pages, the admin bundle and the service
// layer all read the same rule.
//
// 🛑 THIS FILE DECIDES NOTHING ON ITS OWN. `canSeeRecording` is a pure function
// over rights that only the SERVER can establish (staff role, active
// membership). The gate is applied in services/event-recordings.ts, server-side,
// before a row is ever serialized.

/** The levels an organiser chooses between, least open first (the order the
 *  picker renders in). "booked" is whoever holds a place on THIS event. */
export const RECORDING_VISIBILITIES = ["members", "booked", "public"] as const;
export type RecordingVisibility = (typeof RECORDING_VISIBILITIES)[number];

export const RECORDING_VISIBILITY_LABELS: Record<RecordingVisibility, string> = {
  members: "Members",
  booked: "People who booked",
  public: "Anyone",
};

export const isRecordingVisibility = (v: unknown): v is RecordingVisibility =>
  typeof v === "string" && (RECORDING_VISIBILITIES as readonly string[]).includes(v);

/**
 * The line a members' recording shows to someone who may not watch it. A
 * recording somebody may not watch is shown and marked, never silently absent:
 * the row keeps its title and this line, and carries no link, host or passcode
 * (the shape of `LockedRecording` in services/event-recordings.ts).
 */
export const RECORDING_LOCKED_AUDIENCE = "Available to members";
/** The same line for a recording only the event's bookers may watch. */
export const RECORDING_LOCKED_AUDIENCE_BOOKED = "Available to people who booked";

/**
 * What the server has established about this viewer.
 *
 * `staff` is the EVENTS section at read level, not "signed in" and not "role
 * isn't member": a website_editor or a journal_admin is staff and has no more
 * access to a recording than a visitor.
 */
export type ViewerRights = {
  /** Holds events:read (superadmin, events_admin). */
  staff: boolean;
  /** Signed in AND holds an active membership. */
  member: boolean;
};

/** May this viewer watch a recording at this visibility? `booked`: the viewer
 *  holds a live (not cancelled) place on the recording's event, a fact the
 *  service establishes per event. */
export function canSeeRecording(visibility: RecordingVisibility, rights: ViewerRights, booked = false): boolean {
  if (rights.staff || visibility === "public") return true;
  if (visibility === "booked") return booked;
  return rights.member;
}

/**
 * The host a recording link points at ("vimeo.com", "us02web.zoom.us"), for
 * telling someone where a link is about to take them. Display only — nothing
 * branches on the answer, and a link to a provider nobody has heard of works
 * exactly as well as one to YouTube. `www.` is dropped because it says nothing.
 */
export function recordingHost(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase() || null;
  } catch {
    return null;
  }
}
