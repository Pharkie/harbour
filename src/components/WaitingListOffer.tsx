import { useEffect, useRef, useState } from "react";

// The booking panel's offer where there is no place for the reader: "Email me
// if a place comes up" (services/event-waiting-list.ts has the rules). NOT a
// waiting list, and nothing here says one: no place is kept for anybody, and
// the line after the press says so.
//
// Its own file rather than more of EventBooking.tsx: the panel renders it under
// "No places available." and hands it what it already knows, and nothing else
// in the panel changes.
//
// A signed-in reader joins in one press. A guest gives a name and an email, as
// the booking form asks. With JavaScript off it is a real form: the endpoint
// answers a form POST with a 303 back to the event page carrying `?notify=`,
// which the page hands in as `outcome`, the same round trip /book makes.

const REASONS: Record<string, string> = {
  need_contact: "Add your email.",
  bad_email: "Check your email address.",
  // The one refusal with something to do: the panel was loaded full and a place
  // came back before the press.
  not_full: "A place has come up. Reload the page to book it.",
  rate_limited: "Too many tries. Please try again later.",
};
/** A reason code → what a person reads. An unknown code never renders as itself. */
const reasonText = (code: string | null | undefined): string | null =>
  code && code !== "1" ? (REASONS[code] ?? "We couldn’t set that up. Please try again.") : null;

export function WaitingListOffer({
  eventId,
  slug,
  signedIn,
  onList,
  outcome,
}: {
  eventId: string;
  slug: string;
  /** Has an account: joins as themselves, with nothing to type. */
  signedIn: boolean;
  /** This signed-in reader is on the list already (the page asks). */
  onList: boolean;
  /** The no-JS round trip's answer, off `?notify=`: "1", or a reason code. */
  outcome: string | null;
}) {
  const [joined, setJoined] = useState(onList || outcome === "1");
  const [error, setError] = useState<string | null>(reasonText(outcome));
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  // The press replaces the form, button and all, so focus would fall to the
  // top of the page with nothing said. It moves to the line that replaced it
  // instead, which a screen reader then reads. Only after a press: arriving on
  // the page already on the list moves nobody's focus.
  const doneRef = useRef<HTMLParagraphElement>(null);
  const focusDone = useRef(false);
  useEffect(() => {
    if (!joined || !focusDone.current) return;
    focusDone.current = false;
    doneRef.current?.focus();
  }, [joined]);

  if (joined) {
    // The place is NOT held for them, and the line says so where they act, not
    // only in the email.
    return (
      <p ref={doneRef} tabIndex={-1} role="status" className="mt-3 text-caption leading-relaxed text-foreground outline-none">
        Done. If a place comes up, we’ll email you. It won’t be held for you: whoever books first gets it.
      </p>
    );
  }

  const join = async () => {
    setError(null);
    if (!signedIn && !email.trim()) {
      setError(REASONS.need_contact!);
      return;
    }
    setBusy(true);
    try {
      const r = await fetch(`/api/events/${eventId}/waiting-list`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signedIn ? {} : { name: name.trim() || undefined, email: email.trim() }),
      });
      const d = (await r.json().catch(() => ({ ok: false }))) as { ok: boolean; reason?: string };
      if (d.ok) {
        focusDone.current = true;
        setJoined(true);
      }
      else setError(reasonText(d.reason ?? "error"));
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      id="event-waiting-list"
      action={`/api/events/${eventId}/waiting-list`}
      method="POST"
      className="mt-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void join();
      }}
    >
      <input type="hidden" name="slug" value={slug} />
      {!signedIn && (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1.5">
            <span className="field-label">Name</span>
            <input name="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className="field w-full py-2 text-caption" />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="field-label">Email</span>
            <input name="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} type="email" className="field w-full py-2 text-caption" />
          </label>
        </div>
      )}
      <button type="submit" className="btn btn-primary mt-3 w-full" disabled={busy}>
        {busy ? "Saving…" : "Email me if a place comes up"}
      </button>
      {/* An alert, so a refusal is heard as well as seen: the button keeps the
          focus, ready to press again. */}
      {error && <p role="alert" className="mt-2 text-caption text-danger">{error}</p>}
    </form>
  );
}
