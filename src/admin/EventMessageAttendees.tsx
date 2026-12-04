import { useEffect, useState, type RefObject } from "react";

import { Dialog } from "./Dialog";
import { EventNoteComposer, postNote } from "./EventNoteComposer";
import { EventSpeakerNote } from "./EventSpeakerNote";
import { RecSection } from "./record/parts";
import { loadJson, LoadError, loadMessage } from "./useLoad";

import { audienceLine, EVENT_NOTE_AUDIENCE_LABEL, eventNoteSentLine, type AudienceCounts, type EventNoteAudience } from "../lib/event-notes";
import { fullDateTime } from "../lib/format";

// One-off notes from an event: to everyone at it, the people who have booked
// and its speakers and hosts (a host telling everyone the room has changed), and to the speakers and hosts on its
// programme. Transactional, sent immediately, with nothing to save first. The
// tab LISTS what has gone out, because its job is the log; each
// composer is a dialog behind a button.
//
// 🛑 ONE LOG FOR BOTH, each row tagged with who it went to. The two are the same
// act to different people, recorded in the same table (`event_messages.audience`),
// and "what has this event told anyone" is one question.
//
// Both composers are EventNoteComposer, which is the member record's
// Send-a-message dialog in every respect that matters (§139).
type Msg = { id: string; subject: string; body: string; sentAt: string; recipientCount: number; audience: EventNoteAudience };

export function EventMessageAttendees({
  eventId,
  speakersReachable,
  open,
  onOpen,
  onClose,
  openerRef,
}: {
  eventId: string;
  /** Whether the programme names anybody a note could reach. When it does not,
   *  the speakers-and-hosts button is not drawn, here or on the identity row. */
  speakersReachable: boolean;
  /** 🛑 CONTROLLED FROM THE RECORD, because two buttons open each dialog:
   *  this section's, and the matching one on the identity row. That row's
   *  button opens the dialog itself rather than leaving the reader on a screen
   *  of lists with nothing obviously to press. */
  open: EventNoteAudience | null;
  onOpen: (audience: EventNoteAudience) => void;
  onClose: () => void;
  /** Set by whichever button opened a dialog, so focus goes back to that one
   *  rather than to the top of the document. */
  openerRef: RefObject<HTMLElement | null>;
}) {
  const [messages, setMessages] = useState<Msg[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Who "Email all attendees" would reach, as a count by kind. Fetched on each
  // open: the programme and the bookings change on other tabs of this record.
  const [reach, setReach] = useState<AudienceCounts | null>(null);
  const [reachError, setReachError] = useState<string | null>(null);
  useEffect(() => {
    if (open !== "attendees") return;
    let live = true;
    setReach(null);
    setReachError(null);
    loadJson<AudienceCounts>("who it would reach", `/api/events/${eventId}/messages/attendees`)
      .then((d) => live && setReach(d))
      .catch((e: unknown) => live && setReachError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [open, eventId]);
  const total = reach?.total ?? 0;

  // A failed load leaves `messages` null rather than empty: "None", under a
  // count of zero, is the organiser's answer to "has anyone been told about the
  // room change" — and the next thing they do is send it again.
  const load = () =>
    loadJson<{ messages?: Msg[] }>("the emails sent", `/api/events/${eventId}/messages`)
      .then((d) => {
        setMessages(d.messages ?? []);
        setLoadError(null);
      })
      .catch((e: unknown) => setLoadError(loadMessage(e)));

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId]);

  const opener = (audience: EventNoteAudience, label: string) => (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={(ev) => {
        openerRef.current = ev.currentTarget;
        onOpen(audience);
      }}
    >
      {label}
    </button>
  );

  return (
    <div>
      {/* §113. The one sentence here is about REPORTING, a mechanism a reader
          would otherwise get wrong; it sits under the log, beside the numbers it
          qualifies. */}
      <RecSection count={messages?.length}>Emails sent</RecSection>
      <div className="mt-2 space-y-3">
        {loadError ? (
          <LoadError message={loadError} />
        ) : messages === null ? (
          <p className="text-ui-xs text-foreground-subtle">Loading…</p>
        ) : messages.length === 0 ? (
          <p className="rounded border border-dashed border-border bg-recessed px-3 py-4 text-ui-xs text-foreground-subtle">None</p>
        ) : (
          <div className="rounded border border-border bg-recessed p-3">
            <ul className="space-y-1.5">
              {messages.map((m) => (
                <li key={m.id} data-note={m.audience} className="text-ui-xs">
                  {/* Who it went to, after the subject, as the reminder rows
                      above put theirs: "Active members · 3 weeks before". */}
                  <span className="font-medium text-foreground">{m.subject}</span>
                  <span data-note-audience className="text-foreground-muted"> · {EVENT_NOTE_AUDIENCE_LABEL[m.audience]}</span>
                  <span className="mono block text-ui-xs text-foreground-subtle">
                    {fullDateTime(new Date(m.sentAt))} · {m.recipientCount} recipient{m.recipientCount === 1 ? "" : "s"}
                  </span>
                </li>
              ))}
            </ul>
            {/* §113: what the numbers beside each message do and do not measure.
                Nothing on screen can show it. */}
            <p className="mt-2.5 border-t border-border pt-2.5 text-ui-xs text-foreground-subtle">Opens are not reported. Sends and clicks are.</p>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {opener("attendees", "Email all attendees…")}
          {speakersReachable && opener("speakers", "Email speakers and hosts…")}
        </div>
      </div>

      <Dialog
        open={open === "attendees"}
        onClose={onClose}
        title="Email all attendees"
        returnFocusRef={openerRef}
        /* Send lives in the composer, beside the fields it sends and the line
           saying what happened to them — so this row is only the way out. The
           "confirming action first" contract does not bite where there is
           nothing to confirm; MemberDetail's message dialog is the precedent. */
        actions={
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        }
      >
        <div className="flex flex-col gap-2">
          {reachError ? (
            <LoadError message={reachError} />
          ) : (
            <p data-audience className="text-ui-sm text-foreground">
              {reach === null ? "Loading…" : audienceLine(reach)}
            </p>
          )}
          <EventNoteComposer
            open={open === "attendees"}
            bodyLabel="Message to attendees"
            sendLabel={reach === null ? "Send" : total === 0 ? "Nobody to send to" : `Send to ${total} ${total === 1 ? "person" : "people"}`}
            canSend={total > 0 && !reachError}
            send={async (subject, body) => {
              const result = await postNote(`/api/events/${eventId}/messages`, subject, body);
              await load();
              return eventNoteSentLine(result, (n) => (n === 1 ? "person" : "people"));
            }}
          />
        </div>
      </Dialog>

      <EventSpeakerNote eventId={eventId} open={open === "speakers"} onClose={onClose} openerRef={openerRef} onSent={() => void load()} />
    </div>
  );
}
