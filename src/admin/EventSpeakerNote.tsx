import { useEffect, useState, type RefObject } from "react";
import { Link } from "react-router-dom";

import { Dialog } from "./Dialog";
import { EventNoteComposer, postNote } from "./EventNoteComposer";
import { LoadError, loadJson, loadMessage } from "./useLoad";

import { EVENT_PERSON_ROLE_LABEL } from "../lib/event-people";
import { eventNoteSentLine, type SpeakerNoteAudience } from "../lib/event-notes";
import { speakerEmailMissing } from "../lib/event-speakers";

/**
 * "Send a note to speakers and hosts": the attendee note's twin, to everyone
 * named on the programme. Same composer, same send
 * path, same log; the one thing it adds is the list of who it goes to, because
 * a programme is a handful of named people where a booking list is a number.
 *
 * 🛑 THE LIST IS THE SERVER'S, one entry per address (`eventProgramme` in
 * services/event-messages.ts), so the dialog shows exactly who will be written
 * to: a member listed twice once, a guest with a member's address once.
 *
 * 🛑 A GUEST WITHOUT AN EMAIL ON AN UPCOMING EVENT BLOCKS THE SEND: every guest
 * speaker on an upcoming event must have one. One without is named above the
 * list with the editor's own error, "Add an email address for …", as a link to
 * the speakers editor, and Send stays disabled until it is fixed. The server
 * refuses the send too. On a past event such a guest is not a recipient and is
 * not shown.
 *
 * The names are not links: following one would navigate away from a note
 * half-written in a dialog. The missing-email lines are, because nothing can
 * be sent until they are dealt with. And no copy buttons beside the addresses:
 * on a phone they double each row's height.
 */
export function EventSpeakerNote({
  eventId,
  open,
  onClose,
  openerRef,
  onSent,
}: {
  eventId: string;
  open: boolean;
  onClose: () => void;
  openerRef: RefObject<HTMLElement | null>;
  /** The log lives in the section that owns this dialog; it reloads on a send. */
  onSent: () => void;
}) {
  const [audience, setAudience] = useState<SpeakerNoteAudience | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Fetched on each open, not once: the programme is edited on the Details tab
  // of this same record, and a list from before that edit would be a lie.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadError(null);
    setAudience(null);
    loadJson<Partial<SpeakerNoteAudience>>("the speakers and hosts", `/api/events/${eventId}/messages/speakers`)
      .then((d) => live && setAudience({ recipients: d.recipients ?? [], missingEmail: d.missingEmail ?? [] }))
      .catch((e: unknown) => live && setLoadError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [open, eventId]);

  const people = audience?.recipients ?? null;
  const missing = audience?.missingEmail ?? [];
  const reachable = people?.length ?? 0;
  const sendLabel = people === null ? "Send" : reachable === 0 ? "Nobody to send to" : `Send to ${reachable} ${reachable === 1 ? "person" : "people"}`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Email speakers and hosts"
      size="inventory"
      returnFocusRef={openerRef}
      actions={
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="flex flex-col gap-4">
        {missing.length > 0 && (
          <ul className="flex flex-col gap-1">
            {missing.map((name, i) => (
              <li key={`${i}:${name}`}>
                {/* The record's own route: EventDetail opens the Details
                    region on `?edit=speakers` and puts the caret in the first
                    speaker email that needs filling. */}
                <Link to={`/events/${eventId}?edit=speakers`} className="text-ui-sm text-danger underline underline-offset-2 hover:no-underline">
                  {speakerEmailMissing(name)}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {loadError ? (
          <LoadError message={loadError} />
        ) : people === null ? (
          <p className="text-ui-xs text-foreground-subtle">Loading…</p>
        ) : people.length === 0 ? (
          <p className="rounded border border-dashed border-border bg-recessed px-3 py-4 text-ui-xs text-foreground-subtle">None</p>
        ) : (
          <ul aria-label="Recipients" className="grid max-h-72 gap-x-6 gap-y-2.5 overflow-y-auto border border-border bg-surface px-3.5 py-3 sm:grid-cols-2">
            {people.map((p) => (
              <li key={`${p.email ?? ""}:${p.name}`} data-recipient className="min-w-0">
                <span className="block truncate">
                  <span className="text-ui-sm">{p.name}</span> <span className="text-ui-xs text-foreground-subtle">· {EVENT_PERSON_ROLE_LABEL[p.role]}</span>
                </span>
                <span className="block truncate text-ui-xs text-foreground-subtle">{p.email}</span>
              </li>
            ))}
          </ul>
        )}
        <EventNoteComposer
          open={open}
          bodyLabel="Message to speakers and hosts"
          sendLabel={sendLabel}
          canSend={reachable > 0 && missing.length === 0 && !loadError}
          send={async (subject, body) => {
            const result = await postNote(`/api/events/${eventId}/messages/speakers`, subject, body);
            onSent();
            return eventNoteSentLine(result, (n) => (n === 1 ? "person" : "people"));
          }}
        />
      </div>
    </Dialog>
  );
}
