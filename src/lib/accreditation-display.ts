// How the member's renewal page (/account/accreditation) and its parts in
// src/components/account/accreditation/ print a renewal: status labels, the
// declarations' questions, the CPD guide, and the small formatters every part
// shares. Client-safe: no database, no env.

import { shortDate, shortDayKey } from "./format.js";
import { ORG_SHORT_NAME } from "./org.js";

/** Each status's tag and the line under it on the status card. */
export function renewalStatuses(isFiveYear: boolean): Record<string, { label: string; tag: string; note: string }> {
  return {
    // Draft has no note: the tag says it, and the sections and the send button
    // are on screen. Each other note carries something the tag does not.
    draft: { label: "Draft", tag: "tag-warn", note: "" },
    submitted: { label: "Submitted: under review", tag: "tag-warn", note: "Sent to the Registration Officer. You'll hear back by email; the form is locked while it's reviewed." },
    approved: { label: "Approved", tag: "tag-good", note: `Your ${isFiveYear ? "five-year re-accreditation" : "registration renewal"} is approved. There's nothing further to do.` },
    queried: { label: "Query: action needed", tag: "tag-bad", note: "The Registration Officer needs a little more before approving. Read the note, update the form, and resubmit." },
  };
}

/** CPD activity definitions (from the Society renewal pack) for the CPD step's reference sidebar. */
export const CPD_GUIDE: Record<number, string> = {
  1: "Education & training in any modality (recognised long/short courses).",
  2: "Conferences & seminars of an educative nature.",
  3: "Internal training programmes with employers or practice institutions.",
  4: "Imparting knowledge: writing articles, books or papers; preparing courses/trainings.",
  5: "Contributing to the profession/community: committees, charitable work.",
  6: "Research; developing or applying new ideas and models (non-academic).",
  7: "Written reflection: personal therapy, structured contemplation, enriching experiences, peer/reflection groups, reading.",
  8: `Clinical supervision over and above the ${ORG_SHORT_NAME}/UKCP minimum.`,
};

/** The four declarations, in the order the form and the summaries print them. */
export const DECL_FIELDS = [
  { key: "declComplaints", detailKey: "declComplaintsDetail", label: "Any complaints made against you?" },
  { key: "declDisciplined", detailKey: "declDisciplinedDetail", label: "Disciplined by any professional or regulatory body?" },
  { key: "declCriminal", detailKey: "declCriminalDetail", label: "Any criminal offence, conditional discharge, or police caution?" },
  { key: "declSuspended", detailKey: "declSuspendedDetail", label: "Suspended or practice-restricted over concerns about your practice, competence, or health?" },
];

/** A stored day ("2027-03-01") prints as stored; an instant (the declaration's
 *  signing) prints the London day it fell on. */
export const fmtDate = (d: string | null) => (d ? (d.length === 10 ? shortDayKey(d) : shortDate(new Date(d))) : "—");

/** "A1 A2 B7": activity types as the CPD list prints them. */
export const typeCodes = (types: number[]) => (types.length ? types.map((t) => `${t <= 4 ? "A" : "B"}${t}`).join(" ") : "—");

/** The activity types a renewal's own CPD lines cover, in order: the detailed
 *  year's row in the five-year table. */
export const cpdTypes = (cpd: ReadonlyArray<{ type: number }>) => [...new Set(cpd.map((e) => e.type))].sort((a, b) => a - b);

/** Whole hours print without a decimal; 12.5 keeps its half. */
export const hrs = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)}h`;

export const onlineLabel = (v: boolean | null | undefined) => (v === true ? "Covers online work" : v === false ? "Doesn't cover online work" : "Online work not answered");

type SupervisionState = { confirmed: boolean; hasToken: boolean; requestSent: boolean; supervisorEmail: string | null };

/**
 * A supervision arrangement whose confirmation request failed to send.
 *
 * 🛑 "Request sent" only if one went: `requestSent` is the send itself
 * (`confirmation_sent_to`), not "a link exists". Every listed supervisor must
 * confirm before the renewal can be submitted, so a failed send must say so;
 * the card's button tries again.
 */
export const notSent = (s: SupervisionState) => !s.confirmed && s.hasToken && !s.requestSent && Boolean(s.supervisorEmail);

/** A supervision arrangement's confirmation state, for display. */
export const confirmLabel = (s: SupervisionState & { confirmedVia: "reply" | "letter" | null }) =>
  s.confirmed
    ? s.confirmedVia === "letter"
      ? "Confirmed: written confirmation on file"
      : "Confirmed by supervisor"
    : s.requestSent
      ? "Request sent: awaiting the supervisor's reply"
      : notSent(s)
        ? "Couldn't send the request"
        : "Awaiting confirmation";
