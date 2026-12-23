import { useEffect, useRef, useState } from "react";

import type { PersonHit } from "../../lib/people-lookup";
import { Dialog } from "../Dialog";
import { inputCls, lbl } from "../field-styles";

/**
 * A speaker with no record yet: their name and email. The server answers with
 * a person made now, the person who already has that address (offered instead),
 * or neither, and then they are a guest row the event's save makes a person of
 * (services/event-new-speaker.ts).
 */
export function NewSpeakerDialog({
  eventId,
  typed,
  isSpeaker,
  onClose,
  onPerson,
  onGuest,
}: {
  eventId: string;
  /** What was typed in the search: the name, or the address. */
  typed: string;
  /** Already on this event's Speakers. */
  isSpeaker: (person: PersonHit) => boolean;
  onClose: () => void;
  onPerson: (person: PersonHit) => void;
  onGuest: (guest: { name: string; email: string }) => void;
}) {
  const [name, setName] = useState(typed.includes("@") ? "" : typed);
  const [email, setEmail] = useState(typed.includes("@") ? typed : "");
  const [existing, setExisting] = useState<PersonHit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Cancel or Esc unmounts this: an answer that arrives after is dropped, so it
   *  adds nobody and closes nothing opened since. */
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  // The fields go when somebody is offered, so focus moves to the answer's button.
  const primary = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (existing) (primary.current ?? cancel.current)?.focus();
  }, [existing]);

  const add = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/events/speakers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, email, eventId }) });
      const d = (await r.json()) as { person?: PersonHit | null; made?: boolean; error?: string };
      if (!open.current) return;
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      if (!d.person) onGuest({ name: name.trim(), email: email.trim() });
      else if (d.made) onPerson(d.person);
      else setExisting(d.person);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t add this speaker.");
    } finally {
      setBusy(false);
    }
  };

  const onEnter = (ev: React.KeyboardEvent) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    void add();
  };
  const already = existing !== null && isSpeaker(existing);
  const heading = existing ? (already ? "Already a speaker" : "Already in Harbour") : "New speaker";

  return (
    <Dialog
      open
      onClose={onClose}
      title={heading}
      actions={
        <>
          {!already && (
            <button ref={primary} type="button" className="btn btn-primary" disabled={busy} onClick={() => (existing ? onPerson(existing) : void add())}>
              {existing ? "Add as speaker" : "Add speaker"}
            </button>
          )}
          <button ref={cancel} type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </>
      }
    >
      {/* Mounted before it has words, so the change is read out. */}
      <p role="status" className="sr-only">
        {existing ? `${heading}: ${existing.name}` : ""}
      </p>
      {existing ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="truncate text-ui-sm">{existing.name}</div>
            <div className="mono truncate text-ui-xs text-foreground-subtle">{existing.email}</div>
          </div>
          {existing.member !== null && <span className="tag shrink-0">{existing.member ? "Member" : "Non-member"}</span>}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Name</span>
            <input className={inputCls} aria-label="New speaker name" value={name} maxLength={200} onKeyDown={onEnter} onChange={(ev) => setName(ev.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={lbl}>Email</span>
            <input type="email" className={inputCls} aria-label="New speaker email" value={email} onKeyDown={onEnter} onChange={(ev) => setEmail(ev.target.value)} />
          </label>
          {error && (
            <p role="alert" className="text-ui-xs text-danger">
              {error}
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}
