import { useEffect, useState } from "react";

import type { MemberNote } from "../data";
import { FoldGroup, RecRegion } from "../record/parts";
import type { useConfirm } from "../useConfirm";
import { loadJson, LoadError, loadMessage } from "../useLoad";

type Confirm = ReturnType<typeof useConfirm>["confirm"];

/** The record's staff notes: fetched where the role reads them (`canNotes`),
 *  added and deleted from the Membership tab. Held by the record, so a note
 *  half typed survives a change of tab. */
export function useStaffNotes(id: string | undefined, canNotes: boolean, confirm: Confirm) {
  const [notes, setNotes] = useState<MemberNote[]>([]);
  const [notesLoadError, setNotesLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [noteError, setNoteError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    if (canNotes) {
      // 🛑 A FAILED LOAD SETS AN ERROR, NEVER AN EMPTY FALLBACK, because an empty
      // fallback is an answer: "No notes yet." over a record that may hold a dozen
      // (so the office writes the thirteenth), no route to the latest UKCP renewal,
      // or a ledger headed "0" and "£0 IN" about money nobody has read.
      setNotesLoadError(null);
      loadJson<{ notes?: MemberNote[] }>("the staff notes", `/api/members/${id}/notes`)
        .then((d) => live && setNotes(d.notes ?? []))
        .catch((e: unknown) => live && setNotesLoadError(loadMessage(e)));
    }
    return () => {
      live = false;
    };
  }, [id, canNotes]);

  // A note that fails to land keeps its draft and says why,
  // rather than sitting in the box looking saved-or-not-saved.
  const addNote = async () => {
    if (!draft.trim()) return;
    setNoteError(null);
    try {
      const r = await fetch(`/api/members/${id}/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: draft }) });
      const d = (await r.json()) as { note?: MemberNote; error?: string };
      if (!r.ok || !d.note) throw new Error(d.error ?? `HTTP ${r.status}`);
      setNotes((n) => [d.note!, ...n]);
      setDraft("");
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : "Couldn’t add the note.");
    }
  };

  const deleteNote = async (noteId: string) => {
    if (
      !(await confirm({
        title: "Delete this note",
        facts: ["Nothing restores it."],
        confirmLabel: "Delete the note",
        cancelLabel: "Keep it",
      }))
    )
      return;
    setNoteError(null);
    try {
      const r = await fetch(`/api/members/${id}/notes/${noteId}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      setNotes((n) => n.filter((x) => x.id !== noteId));
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : "Couldn’t delete the note.");
    }
  };

  return { notes, notesLoadError, draft, setDraft, noteError, addNote, deleteNote };
}

export type StaffNotesState = ReturnType<typeof useStaffNotes>;

/**
 * STAFF NOTES, ON MEMBERSHIP AND SHOWN (§138).
 * NOT A FOLD. A fold showing "0" is a click that teaches you
 * nothing, and these are a short list you read rather than a set
 * of controls you operate. Newest first, each with its date and
 * author, and the box to add one underneath them.
 *
 * MEMBERSHIP RATHER THAN CONTACT DETAILS, because the notes this
 * office writes are about STANDING: arrears, concessions, what
 * was agreed on the telephone. What would be about the person
 * (access needs, pronouns) is already a field on Contact
 * details, and a note is what you write when there is no field.
 *
 * "Never shown to the member" is the REGION ASIDE: it states a
 * mechanism the reader cannot see, the one thing §83 leaves an
 * aside to do.
 */
export function StaffNotes({ notes: state, editable }: { notes: StaffNotesState; editable: boolean }) {
  const { notesLoadError, notes, deleteNote, noteError, draft, setDraft, addNote } = state;
  return (
    <div className="mt-8">
      <RecRegion title="Staff notes" aside="Never shown to the member" />
      {notesLoadError ? (
        // Where "No notes yet." would have gone, and in the same
        // box: what is on file is unknown, which is not the same
        // claim as nothing being on it.
        <LoadError message={notesLoadError} className="border border-dashed border-border px-3 py-4 text-ui-xs text-danger" />
      ) : notes.length === 0 ? (
        <p className="border border-dashed border-border px-3 py-4 text-ui-xs text-foreground-subtle">No notes yet.</p>
      ) : (
        <FoldGroup>
          {notes.map((n, i) => (
            <div key={n.id} className={`group px-3 py-3 ${i ? "border-t border-border" : ""}`}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="kicker">
                  {n.when} · {n.author ?? "Staff"}
                </span>
                {editable && (
                  <button
                    type="button"
                    onClick={() => deleteNote(n.id)}
                    aria-label={`Delete the note of ${n.when}`}
                    className="min-h-11 text-ui-xs text-foreground-subtle transition-opacity hover:text-primary pointer-fine:min-h-0 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100"
                  >
                    Delete
                  </button>
                )}
              </div>
              <p className="mt-1 text-ui leading-relaxed text-foreground-muted">{n.body}</p>
            </div>
          ))}
        </FoldGroup>
      )}
      {noteError && <p role="alert" className="mt-2 text-ui-xs text-danger">{noteError}</p>}
      {editable && (
        <div className="mt-2.5 grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          {/* No placeholder sentence. The region head says what
              these are and the button says what the box does. */}
          <textarea
            className="field min-h-16"
            placeholder="Add a note"
            aria-label="Add a staff note"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="button" className="btn btn-secondary btn-sm" onClick={addNote} disabled={!draft.trim()}>
            Add a note
          </button>
        </div>
      )}
    </div>
  );
}
