import { useEffect, useState } from "react";

import type { EventNoteSent } from "../lib/event-notes";
import { inputCls } from "./field-styles";

/**
 * The subject, the message and the Send button of an event note: the ONE
 * composer both notes use (to attendees, and to speakers and hosts), so the
 * two dialogs cannot drift into different forms for the same act.
 *
 * It is the member record's Send-a-message dialog in every respect that matters
 * (§139, src/admin/MemberQuickMessage.tsx): Send sits in the body beside the
 * fields it sends and beside the line that says what happened, so the dialog's
 * footer is only the way out. What gets SENT is the caller's (`send`), which
 * resolves to the line saying what happened, or throws the refusal.
 */
export function EventNoteComposer({
  open,
  bodyLabel,
  sendLabel,
  canSend,
  send,
}: {
  /** 🛑 THE OUTCOME CLEARS ON OPEN, NOT ON THE BUTTON. Two buttons open each
   *  note's dialog, and clearing on only one of them lets a reopen from the
   *  identity row show "Sent to 7 attendees." over an empty composer, which
   *  reads as a send that has just happened. */
  open: boolean;
  /** The message box's accessible name, which says who it is to. */
  bodyLabel: string;
  /** The button carries the recipient count, and the empty state too: nobody to
   *  write to is a fact about the send rather than a caption under it. */
  sendLabel: string;
  canSend: boolean;
  send: (subject: string, body: string) => Promise<string>;
}) {
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setDone(null);
  }, [open]);

  const go = async () => {
    if (!subject.trim() || !body.trim() || busy || !canSend) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const line = await send(subject, body);
      setSubject("");
      setBody("");
      setDone(line);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t send the message.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <input
        type="text"
        value={subject}
        onChange={(e) => setSubject(e.target.value)}
        placeholder="Subject"
        className={inputCls}
        aria-label="Message subject"
      />
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Your message…"
        rows={5}
        className={inputCls}
        aria-label={bodyLabel}
      />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !subject.trim() || !body.trim() || !canSend} onClick={() => void go()}>
          {busy ? "Sending…" : sendLabel}
        </button>
        {done && <span className="text-ui-xs text-foreground-subtle">{done}</span>}
        {error && (
          <span role="alert" className="text-ui-xs text-danger">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}

/** POST a note and return what the server answered, or throw its refusal. */
export async function postNote(url: string, subject: string, body: string): Promise<{ id: string } & EventNoteSent> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subject, body }) });
  const d = (await r.json()) as { id?: string; sent?: number; addressed?: number; error?: string };
  if (!r.ok || !d.id) throw new Error(d.error ?? `HTTP ${r.status}`);
  return { id: d.id, sent: d.sent ?? 0, addressed: d.addressed ?? 0 };
}
