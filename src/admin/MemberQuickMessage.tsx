import { useEffect, useState } from "react";

import { EMAIL_SENDERS } from "../lib/email-senders";
import { inputCls, lbl } from "./field-styles";
import { loadJson, loadMessage } from "./useLoad";
import { ORG_SHORT_NAME } from "../lib/org";

// "Send a message" on the person record: one staff member writing to one member
// without leaving Harbour, or opening Outlook, or copying an address out.
//
// Deliberately NOT a campaign. Campaigns own bulk (audience, consent gate,
// tracking, unsubscribe); this is correspondence — one recipient, transactional,
// signed by the sender, logged in Communications above.
const DEFAULT_SUBJECT = `Quick note from the ${ORG_SHORT_NAME}`;

type Target = { email: string; name: string; suppressed: { reason: string; detail: string | null } | null };
type Result = { id: string; delivered: boolean; reason?: string };

export function MemberQuickMessage({
  memberId,
  onSent,
  chromeless = false,
}: {
  memberId: string;
  onSent?: () => void;
  /**
   * Drop the section wrapper and the kicker. A dialog already carries its own
   * heading and border, so without this the composer repeats the dialog's title
   * inside a border the dialog has drawn again.
   */
  chromeless?: boolean;
}) {
  const [target, setTarget] = useState<Target | null>(null);
  const [from, setFrom] = useState(EMAIL_SENDERS[0]!.address);
  // Prefilled and overwritable. An empty subject box asks the sender to compose a
  // headline before they have written anything, which is the step that stops a
  // one-line note being one line, and a subject is the one field an email cannot
  // go without.
  const [subject, setSubject] = useState(DEFAULT_SUBJECT);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  // 🛑 A FAILED LOAD SAYS SO. A null `target` renders the recipient as "…",
  // which reads as still loading, and Send is disabled on `!target`: a load
  // that failed silently would leave the dialog unusable and saying nothing.
  useEffect(() => {
    let live = true;
    loadJson<{ target?: Target }>("the recipient", `/api/members/${memberId}/message`)
      .then((d) => {
        if (!live) return;
        if (d.target) setTarget(d.target);
        else setError("Couldn’t load the recipient: the response carried no address.");
      })
      .catch((e: unknown) => live && setError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [memberId]);

  const send = async () => {
    if (busy || !subject.trim() || !body.trim()) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await fetch(`/api/members/${memberId}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from, subject, body }),
      });
      const d = (await r.json()) as { result?: Result; error?: string };
      if (!r.ok || !d.result) throw new Error(d.error ?? `HTTP ${r.status}`);
      setSubject(DEFAULT_SUBJECT);
      setBody("");
      // A message that did not go (email off included) comes back as an error
      // above, with the words left in the box; a result is a sent message.
      setDone(`Sent to ${target?.email ?? "them"}.`);
      onSent?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t send the message.");
    } finally {
      setBusy(false);
    }
  };

  const blocked = target?.suppressed ?? null;

  return (
    <section className={chromeless ? "" : "border-b border-border px-7 py-6"}>
      {!chromeless && <div className="kicker mb-3">Send a message</div>}
      {blocked ? (
        <p className="text-ui-sm text-danger">
          {blocked.reason === "complaint"
            ? `${target?.email} reported ${ORG_SHORT_NAME} mail as spam, so nothing can be sent to it.`
            : `${target?.email} is bouncing, so nothing can be sent to it.`}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-ui-sm">
            <label htmlFor="qm-from" className={lbl}>From</label>
            <select
              id="qm-from"
              className={`${inputCls} w-auto`}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            >
              {EMAIL_SENDERS.map((s) => (
                <option key={s.address} value={s.address}>{s.address}</option>
              ))}
            </select>
            {/* One unit, so the label and the address wrap TOGETHER: as two flex
                siblings in the ~520px dialog (§139), "To" stays on the first line
                with the address alone underneath it. */}
            <span className="flex min-w-0 items-center gap-2">
              <span className={lbl}>To</span>
              {/* "…" is the loading state and nothing else: a failed fetch empties
                  it and speaks in the alert below. */}
              <span className="mono min-w-0 truncate text-ui-xs text-foreground-muted">{target ? target.email : error ? "" : "…"}</span>
            </span>
          </div>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Subject"
            aria-label="Subject"
            className={inputCls}
          />
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Your message…"
            rows={4}
            aria-label="Message"
            className={inputCls}
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn btn-ghost px-3.5 py-1.5 text-ui-xs"
              disabled={busy || !subject.trim() || !body.trim() || !target}
              onClick={() => void send()}
            >
              {busy ? "Sending…" : "Send"}
            </button>
            {done && <span className="text-ui-xs text-foreground-subtle">{done}</span>}
            {error && <span role="alert" className="text-ui-xs text-danger">{error}</span>}
          </div>
        </div>
      )}
    </section>
  );
}
