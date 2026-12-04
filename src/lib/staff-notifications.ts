import type { Section } from "./capabilities.js";

/**
 * The emails a member of staff can ask to receive about work waiting for them.
 *
 * 🛑 OPT-IN, ALWAYS, AND NEVER BY ROLE. A registration admin is not
 * subscribed by being a registration admin — the role says what they MAY do, and
 * this says what they want in their inbox, which are different questions and
 * belong to different people. The role does bound it: `section`/`level` below is
 * what may hold the preference at all, re-asked at send time, so somebody
 * demoted stops receiving without anybody remembering to unsubscribe them.
 *
 * Client-safe: the staff member's own account page renders the list and the
 * service reads the same one, so the label on the tick-box and the label in the
 * audit cannot drift.
 */
export type StaffNotificationDef = {
  key: string;
  /** The tick-box's whole text. No sentence under it — a control that needs one
   *  is the wrong control (docs/copy-style.md). */
  label: string;
  /** Who may hold it, and who still gets it when the send re-asks. */
  section: Section;
  level: "read" | "write";
};

export const STAFF_NOTIFICATIONS: StaffNotificationDef[] = [
  {
    key: "membership-application",
    label: "Email me when a student application needs approval",
    // `people:write` — the same gate `approveFreeYear` asserts, so the email
    // never reaches somebody who would be refused by the button it carries.
    section: "people",
    level: "write",
  },
  {
    key: "journal-call-ready",
    label: "Email me when an issue’s calls for contributions are scheduled",
    // `journal:write` — the same gate the call timeline itself is behind, so
    // the email never reaches somebody who cannot change the calls it names.
    // NOT `emails:write`: this is the editor's timetable, and the editor is who
    // the nudge is for.
    section: "journal",
    level: "write",
  },
];

export const STAFF_NOTIFICATION_KEYS: string[] = STAFF_NOTIFICATIONS.map((n) => n.key);

export const staffNotification = (key: string): StaffNotificationDef | undefined => STAFF_NOTIFICATIONS.find((n) => n.key === key);

export const isStaffNotificationKey = (v: unknown): v is string => typeof v === "string" && STAFF_NOTIFICATION_KEYS.includes(v);
