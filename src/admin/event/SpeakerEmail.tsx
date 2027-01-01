import { useEffect, useState } from "react";

import { Dialog } from "../Dialog";
import { inputCls, lbl } from "../field-styles";

/**
 * A speaker's address, on the card of the person who added them, while it may
 * still be corrected (services/event-speaker-email.ts); otherwise nothing.
 * Saved at once: the address is the person's, not a field of the event.
 */
/** `onRecord`: the saved event holds them, so ask again once a save adds them. */
export function SpeakerEmail({ eventId, memberId, onRecord }: { eventId: string; memberId: string; onRecord: boolean }) {
  const [email, setEmail] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch(`/api/events/speakers?${new URLSearchParams({ eventId, memberId })}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ email?: string | null }>) : null))
      .then((d) => live && setEmail(d?.email ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [eventId, memberId, onRecord]);

  if (email === null) return null;

  const close = () => {
    setTyped(null);
    setError(null);
  };
  const save = async () => {
    if (busy || typed === null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/events/speakers", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ eventId, memberId, email: typed }) });
      const d = (await r.json()) as { email?: string; error?: string };
      if (!r.ok || !d.email) throw new Error(d.error ?? `HTTP ${r.status}`);
      setEmail(d.email);
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the address.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3">
      <span className="mono break-all text-ui-xs text-foreground-subtle">{email}</span>
      <button type="button" className="min-h-11 text-ui-sm text-primary hover:underline pointer-fine:min-h-0" onClick={() => setTyped(email)}>
        Correct email
      </button>
      <Dialog
        open={typed !== null}
        onClose={close}
        title="Correct email"
        actions={
          <>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
              Save email
            </button>
            <button type="button" className="btn btn-ghost" onClick={close}>
              Cancel
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Email</span>
            <input
              type="email"
              className={inputCls}
              aria-label="Speaker email"
              value={typed ?? ""}
              onChange={(ev) => setTyped(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key !== "Enter") return;
                ev.preventDefault();
                void save();
              }}
            />
          </label>
          {error && (
            <p role="alert" className="text-ui-xs text-danger">
              {error}
            </p>
          )}
        </div>
      </Dialog>
    </div>
  );
}
