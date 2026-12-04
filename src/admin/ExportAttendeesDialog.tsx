import { useState } from "react";

import { Dialog } from "./Dialog";
import { downloadCsv } from "./download";
import { ExportDocsLink } from "./ExportDocsLink";
import { attendeeExportFilename } from "../lib/event-attendee-export";

// ONE EVENT'S ATTENDEE LIST, AS A FILE (§147 routes the export to the attendee
// list; §125 gives every export this shape).
//
// 🛑 IT IS A DIALOG AND NOT A LINK, AND THAT IS THE WHOLE REASON THIS FILE
// EXISTS. §125: an export never runs from a bare link and never on a timer.
// Fourteen people's names, emails and access needs leave Harbour when this is
// pressed, and the Activity line saying who took them is written by the same
// server request that produces the bytes (src/admin/download.ts).
//
// 🛑 THE BODY LISTS THE FILE, NOT THE IDEA OF IT (docs/copy-style.md). The
// filename is the one the download actually lands as — shared with the route
// through lib/event-attendee-export.ts, because a dialog naming a different file
// from the one in Downloads is worse than naming none.

export function ExportAttendeesDialog({
  eventId,
  slug,
  /** Every row the file will hold, cancelled bookings included — NOT the
   *  "SHOWING n" count, which is the chips' and the search box's answer. */
  rows,
  /** Of those rows, how many are cancelled bookings. Said out loud because it is
   *  the difference between this number and the one on the screen behind. */
  cancelled,
  onClose,
  returnFocusRef,
}: {
  eventId: string;
  slug: string;
  rows: number;
  cancelled: number;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  // Mounted only while open (the caller renders it conditionally), so there is
  // no stale state to reset on the way in.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      // POST, and the body is empty: the event is in the path and the file is
      // the whole list. `downloadCsv` reads the name off content-disposition,
      // so the server decides it.
      await downloadCsv(`/api/events/${eventId}/attendees/export`, {});
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t build the export.");
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="inventory"
      title="Export the attendee list"
      returnFocusRef={returnFocusRef}
      auditLine="Recorded in Activity"
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run()}>
            {busy ? "Exporting…" : "Download the export"}
          </button>
          {/* "Close", not "Cancel" — as on the other three export dialogs.
              Nothing here is in flight to abandon. */}
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Close
          </button>
        </>
      }
    >
      <h3 className="kicker mb-2">One CSV</h3>
      <ul className="m-0 list-none p-0">
        <li className="border-b border-border py-1.5 text-ui-sm">
          {attendeeExportFilename(slug)}
          <span className="block text-ui-xs text-foreground-subtle">
            {rows} {rows === 1 ? "row" : "rows"} — name, email, ticket, price, access needs, attendance
          </span>
        </li>
      </ul>

      {/* Only the lines that change what the reader does next: which rows are in
          it (so the count matching neither chip is not a mystery), and where the
          rest of a person's record is. */}
      <ul className="m-0 mt-3 list-none p-0 text-ui-xs text-foreground-subtle">
        <li className="py-0.5">Every booked place, whatever the chips above are showing{cancelled > 0 ? `, including the ${cancelled} cancelled` : ""}.</li>
        <li className="py-0.5">Nothing else about the people — tier, address and history are the People export.</li>
      </ul>

      <ExportDocsLink />

      {error && (
        <p className="mt-3 text-ui-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
