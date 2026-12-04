import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { downloadCsv } from "./download";
import { EventSpeakerNote } from "./EventSpeakerNote";
import { loadJson, loadMessage } from "./useLoad";
import { RecRegion } from "./record/parts";
import { CATERING_KIND_LABEL, type CateringRow } from "../lib/dietary";
import { cateringExportFilename } from "../lib/event-attendee-export";

// THE CATERING LIST (lib/dietary.ts), under a catered event's attendees:
// everybody the Society feeds, the booked places and the speakers and hosts on
// the programme, with names and dietary notes only. It is what goes to
// the caterer, so it carries nothing else about anybody.
//
// Speakers rarely hold a place, so they are asked through the note to speakers
// and hosts: on an event that asks, each copy carries that person's own link
// (services/event-messages.ts). The button here opens that same note.
//
// Off paper: the attendee list above is the panel that prints. This one leaves
// as a CSV, through the export dialog every export has (§125).

export function CateringPanel({ eventId, slug, asksDietary, past }: { eventId: string; slug: string; asksDietary: boolean; past: boolean }) {
  const [rows, setRows] = useState<CateringRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const noteBtn = useRef<HTMLButtonElement>(null);
  const exportBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    loadJson<{ rows: CateringRow[] }>("the catering list", `/api/events/${eventId}/catering`)
      .then((d) => live && setRows(d.rows))
      .catch((e: unknown) => live && setError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [eventId]);

  const answered = rows?.filter((r) => r.dietary).length ?? 0;

  return (
    <div className="mt-10 print:hidden" data-catering-list>
      <RecRegion title="Catering" aside={rows ? `${rows.length} ${rows.length === 1 ? "person" : "people"} · ${answered} with dietary notes` : undefined} />
      {error ? (
        <p className="text-ui-sm text-danger">{error}</p>
      ) : !rows ? (
        <p className="text-ui-sm text-foreground-subtle">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="py-3 text-ui-sm text-foreground-subtle">Nobody booked or on the programme yet.</p>
      ) : (
        <div>
          <div className="hidden border-b border-border px-1 pb-1.5 sm:grid sm:grid-cols-[minmax(0,1fr)_88px_minmax(0,1.4fr)] sm:gap-x-4">
            {["Name", "Attending as", "Dietary notes"].map((h) => (
              <span key={h} className="col-head">
                {h}
              </span>
            ))}
          </div>
          {rows.map((r, i) => (
            <div key={`${r.kind}-${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-b border-border px-1 py-2 text-ui-sm sm:grid-cols-[minmax(0,1fr)_88px_minmax(0,1.4fr)]">
              <span className="min-w-0">{r.name}</span>
              <span className="text-ui-xs text-foreground-muted">{CATERING_KIND_LABEL[r.kind]}</span>
              <span className="col-span-2 min-w-0 text-ui-xs sm:col-span-1">{r.dietary}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {asksDietary && !past && (
          <button ref={noteBtn} type="button" className="btn btn-ghost btn-sm" onClick={() => setNoteOpen(true)}>
            Ask speakers and hosts…
          </button>
        )}
        <button ref={exportBtn} type="button" className="btn btn-ghost btn-sm" disabled={!rows || rows.length === 0} onClick={() => setExportOpen(true)}>
          Export catering list…
        </button>
      </div>

      {asksDietary && <EventSpeakerNote eventId={eventId} open={noteOpen} onClose={() => setNoteOpen(false)} openerRef={noteBtn} onSent={() => setNoteOpen(false)} />}
      {exportOpen && rows && <ExportCateringDialog eventId={eventId} slug={slug} rows={rows.length} onClose={() => setExportOpen(false)} returnFocusRef={exportBtn} />}
    </div>
  );
}

function ExportCateringDialog({ eventId, slug, rows, onClose, returnFocusRef }: { eventId: string; slug: string; rows: number; onClose: () => void; returnFocusRef?: React.RefObject<HTMLElement | null> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await downloadCsv(`/api/events/${eventId}/catering/export`, {});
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
      title="Export the catering list"
      returnFocusRef={returnFocusRef}
      auditLine="Recorded in Activity"
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run()}>
            {busy ? "Exporting…" : "Download the export"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Close
          </button>
        </>
      }
    >
      <h3 className="kicker mb-2">One CSV</h3>
      <ul className="m-0 list-none p-0">
        <li className="border-b border-border py-1.5 text-ui-sm">
          {cateringExportFilename(slug)}
          <span className="block text-ui-xs text-foreground-subtle">
            {rows} {rows === 1 ? "row" : "rows"}: name, attending as, dietary notes
          </span>
        </li>
      </ul>
      {error && (
        <p className="mt-3 text-ui-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
