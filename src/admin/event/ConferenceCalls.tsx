import { CONFERENCE_CALL_STATUS_LABEL, CONFERENCE_CALL_TEMPLATES } from "../../lib/conference-calls";
import { RecSection } from "../record/parts";
import { ScheduledCalls, useCallsView, type CallKind, type CallRow } from "../ScheduledCalls";

// THE EMAILS A CONFERENCE SENDS ABOUT ITS CALL FOR PROPOSALS, on the event's
// Emails tab under Scheduled emails: an issue's calls, for a conference.
//
// 🛑 Two differences, both from the organiser's access: there is no "Who" to
// choose, only how many it reaches; and no link to the composer, because the
// organiser has no Emails section. The wording is the template's, for every
// conference, and only somebody who can open System emails is offered it.

type View = { closeOn: string | null; recipientCount: number; canWrite: boolean; calls: CallRow[] };

const members = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "member" : "members"}`;

const CONFERENCE: CallKind = {
  templates: CONFERENCE_CALL_TEMPLATES,
  statusLabel: CONFERENCE_CALL_STATUS_LABEL,
  closes: "proposals close",
  reach: members,
  blocked: (name) => `${name} scheduled this and no longer has access to this conference, so it will not send. Delete it and add it again to send it in your name.`,
  unanchored: "Scheduled from the day proposals close, set on the Proposals tab.",
  // Recessed cards, as the event's reminders above them are.
  cards: true,
};

export function ConferenceCalls({ eventId, canWording }: { eventId: string; canWording: boolean }) {
  const url = `/api/events/${eventId}/proposal-calls`;
  const load = useCallsView<View>(url, "Couldn’t load the call’s emails");
  const view = load.view;
  return (
    // No rule above: the attendee reminder's "Carries" row above ends in one.
    <div className="mt-6">
      <RecSection count={view?.calls.length}>Calls for proposals</RecSection>
      <ScheduledCalls
        kind={CONFERENCE}
        url={url}
        load={load}
        closeOn={view?.closeOn ?? null}
        seesWording={canWording}
        canWrite={view?.canWrite ?? false}
        canAdd={view?.canWrite ?? false}
        addBody={{}}
        // 🛑 HOW MANY, NEVER WHO. The organiser has no member list, and the
        // journal's "Who" picker offers saved views built from one. The number
        // is what a person scheduling a send to the membership has to know.
        who={
          <div className="mt-4 flex flex-col gap-1.5">
            <span className="kicker">Who</span>
            <span className="text-ui-sm text-foreground">{members(view?.recipientCount ?? 0)} who get Events emails</span>
          </div>
        }
      />
    </div>
  );
}
