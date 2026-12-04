import { useEffect, useRef, useState } from "react";

import { api } from "./apiFetch";
import { useConfirm } from "./useConfirm";
import { useActiveSends } from "./useActiveSends";
import { isLive, ringFraction, ringLabel, sendControls, sendSummary, type ActiveSend } from "../lib/send-progress";

/**
 * The bulk-send progress ring, and the panel behind it: top right of every
 * admin screen, unobtrusive, and one click from pausing or cancelling.
 *
 * The office needs to watch a send and stop it from wherever they happen to be:
 * a send takes about a minute and the person who started it will have navigated
 * away from the campaign page inside ten seconds.
 */

// ── The ring ─────────────────────────────────────────────────────────────────

const R = 9;
const CIRCUMFERENCE = 2 * Math.PI * R;

/**
 * 🛑 COLOUR IS WHAT TELLS THE COUNTDOWN FROM THE SEND, because both arcs fill
 * clockwise (see `ringFraction` in lib/send-progress.ts; nothing here drains).
 * Grey while it counts down, green while it sends, amber while paused, coral if
 * it failed. Never colour ALONE: paused, sent, failed and cancelled each carry a
 * glyph in the middle, the way the tags each carry their word.
 *
 * 🛑 AND THE TONE IS A CLASS, NOT A TOKEN NAMED HERE. These live in global.css beside `.tag-warn`, for the same reason that
 * pill's amber does: the stylesheet decides what a state looks like. Everything
 * inside the SVG then paints with `currentColor`.
 */
const RING_TONE: Partial<Record<ActiveSend["status"], string>> = {
  starting: "send-ring-counting",
  sending: "send-ring-sending",
  paused: "send-ring-paused",
  failed: "text-danger",
};

/** `onChrome` picks the light end of each ladder — the header bar is near-black
 *  in BOTH themes, so the theme tokens paint their dark end onto it in light
 *  mode (measured at 2.22:1; global.css carries the numbers). */
function Ring({ send, nowMs, onChrome = false }: { send: ActiveSend; nowMs: number; onChrome?: boolean }) {
  const fraction = ringFraction(send, nowMs);
  const dash = Math.max(0, Math.min(CIRCUMFERENCE, fraction * CIRCUMFERENCE));
  const tone = RING_TONE[send.status] ?? "";
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" className={`shrink-0 ${onChrome ? "send-ring-on-chrome " : ""}${tone}`}>
      {/* The track. Faint, so the ring reads as a ring even at nothing-done. */}
      <circle cx="12" cy="12" r={R} fill="none" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
      <circle
        cx="12"
        cy="12"
        r={R}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${dash} ${CIRCUMFERENCE}`}
        // From 12 o'clock, clockwise — where every progress dial starts.
        transform="rotate(-90 12 12)"
        // Eases between polls so the arc moves rather than jumping every two
        // seconds. It only ever eases TOWARDS a real measurement; nothing here
        // invents progress between answers.
        style={{ transition: "stroke-dasharray 400ms linear" }}
      />
      {send.status === "paused" && <path d="M10 9v6M14 9v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />}
      {send.status === "sent" && <path d="m8.5 12 2.5 2.5 4.5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />}
      {send.status === "failed" && <path d="M12 8v4.5M12 15.5v.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />}
      {send.status === "cancelled" && <path d="M9 12h6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />}
    </svg>
  );
}

// ── Now, ticking, but only when something is counting down ───────────────────

/**
 * A clock for the countdown, and NOTHING ELSE RE-RENDERS ON IT. "Sending in
 * 23 s" and the draining arc are the only things on this widget derived from
 * the current time rather than from the last poll, so the ticker runs only while
 * a send is `starting` — otherwise an idle admin tab would re-render four times
 * a second for ever.
 */
function useCountdownClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

// ── The actions ──────────────────────────────────────────────────────────────

/**
 * Pause, resume, send now and the two cancels — with the confirmations the
 * irreversible halves need, and none on the halves that undo themselves.
 *
 * Pause and Resume ask nothing: each is undone by the other, and a confirmation
 * on a reversible act teaches people to click through the ones that matter.
 */
function useSendActions() {
  const { refresh, noteUndone } = useActiveSends();
  const { confirm, confirmDialog } = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const post = async (send: ActiveSend, action: string): Promise<{ status?: string } | null> => {
    setBusy(`${send.id}:${action}`);
    setError(null);
    try {
      const result = await api<{ status?: string }>("POST", `/api/campaigns/${send.id}/${action}`, {});
      await refresh();
      return result;
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "That didn't work.");
      return null;
    } finally {
      setBusy(null);
    }
  };

  const sendNow = (s: ActiveSend) => post(s, "start-now");
  const pause = (s: ActiveSend) => post(s, "pause");
  const resume = (s: ActiveSend) => post(s, "resume");

  /** During the countdown. An UNDO: nothing has gone, and the campaign is a
   *  draft again — which is the fact the office needs before they dare press it. */
  const cancelBeforeSending = async (s: ActiveSend) => {
    const ok = await confirm({
      title: `Don't send "${s.subject}"`,
      facts: ["Nothing has been sent.", "The campaign goes back to your drafts."],
      confirmLabel: "Don't send it",
      cancelLabel: "Let it send",
    });
    if (!ok) return;
    const result = await post(s, "cancel");
    // 🛑 THE UNDO ANSWERS FROM HERE, BECAUSE THE ENDPOINT CANNOT. The campaign
    // is a DRAFT again, and `activeSends` lists neither drafts nor anything
    // else about it — so without this the ring would answer a deliberate click
    // by silently disappearing. `{ status: "draft" }` is the service telling us
    // it was the undo rather than a cancellation; see useActiveSends.tsx.
    if (result?.status === "draft") noteUndone(s);
  };

  /** Mid-send. Names the number, because that is what is being given up — and
   *  says what happens to those people, because "cancelled" on a member's
   *  record is a different claim from "failed". */
  const cancelRest = async (s: ActiveSend) => {
    const remaining = s.queued.toLocaleString("en-GB");
    const ok = await confirm({
      title: `Stop sending to the remaining ${remaining}`,
      facts: [
        "They will be marked not sent.",
        s.sent > 0 ? `${s.sent.toLocaleString("en-GB")} have already been sent. Nothing recalls those.` : null,
        "A stopped send cannot be started again.",
      ],
      confirmLabel: `Stop the remaining ${remaining}`,
      cancelLabel: "Keep sending",
    });
    if (ok) await post(s, "cancel");
  };

  return { sendNow, pause, resume, cancelBeforeSending, cancelRest, busy, error, confirmDialog };
}

// ── One send, rendered ───────────────────────────────────────────────────────

const ACTION_BTN = "btn btn-sm px-2.5 text-ui-xs";

/**
 * The subject, the one-line state, and whichever controls the state offers.
 *
 * Shared by the header popover and the campaign editor's own status area, so
 * the person who pressed Send and the person watching from the People list are
 * looking at the same words and the same buttons.
 */
export function SendRow({
  send,
  nowMs,
  actions,
  showSubject = true,
}: {
  send: ActiveSend;
  nowMs: number;
  actions: ReturnType<typeof useSendActions>;
  showSubject?: boolean;
}) {
  const c = sendControls(send.status);
  const pending = (a: string) => actions.busy === `${send.id}:${a}`;
  const anyPending = actions.busy?.startsWith(`${send.id}:`) ?? false;
  return (
    <div className="flex flex-col gap-2">
      {showSubject && <div className="text-ui-sm font-medium text-foreground">{send.subject}</div>}
      {/* `tabular-nums` so the counts don't jitter sideways as they climb —
          the figure changes twice a second and a proportional 1 is narrower
          than a 0, which makes the whole line twitch. */}
      <div className="text-ui-xs tabular-nums text-foreground-muted" data-send-summary>
        {sendSummary(send, nowMs)}
      </div>
      {(c.sendNow || c.cancelBeforeSending || c.pause || c.resume || c.cancelRest) && (
        <div className="flex flex-wrap items-center gap-2">
          {c.sendNow && (
            <button type="button" className={`${ACTION_BTN} btn-primary`} disabled={anyPending} onClick={() => void actions.sendNow(send)}>
              {pending("start-now") ? "Starting…" : "Send now"}
            </button>
          )}
          {c.cancelBeforeSending && (
            <button type="button" className={`${ACTION_BTN} btn-ghost`} disabled={anyPending} onClick={() => void actions.cancelBeforeSending(send)}>
              Cancel
            </button>
          )}
          {c.pause && (
            <button type="button" className={`${ACTION_BTN} btn-ghost`} disabled={anyPending} onClick={() => void actions.pause(send)}>
              {pending("pause") ? "Pausing…" : "Pause"}
            </button>
          )}
          {c.resume && (
            <button type="button" className={`${ACTION_BTN} btn-primary`} disabled={anyPending} onClick={() => void actions.resume(send)}>
              {pending("resume") ? "Resuming…" : "Resume"}
            </button>
          )}
          {c.cancelRest && (
            <button type="button" className={`${ACTION_BTN} btn-ghost`} disabled={anyPending} onClick={() => void actions.cancelRest(send)}>
              Cancel the rest
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── The header widget ────────────────────────────────────────────────────────

/**
 * Top right of every admin screen, beside the account control.
 *
 * 🛑 IT IS NOT IN THE DOM WHEN NOTHING IS SENDING. Not hidden, not zero-width —
 * absent. The office sees a send about once a month, and a permanent dead dial
 * in the chrome is a thing everybody learns to stop looking at, which is the
 * opposite of what it is for. The API keeps a finished send listed for sixty
 * seconds so the tick and its result are seen before it goes.
 */
export function SendRing() {
  const { sends } = useActiveSends();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const actions = useSendActions();
  const counting = sends.some((s) => s.status === "starting");
  const nowMs = useCountdownClock(counting);

  /**
   * 🛑 WHAT THE PANEL SHOWS WHILE IT IS OPEN IS FROZEN THE MOMENT THE LAST SEND
   * DROPS OFF, and that is a focus rule as much as a reading one.
   *
   * `activeSends` stops listing a send sixty seconds after it finishes. If the
   * ring simply unmounted at that moment it would take an OPEN panel — and the
   * reader's focus, which is inside it — with it, and focus would land on
   * `<body>` with no trigger left to return to. That is the bug class
   * docs/keyboard.md calls out: "Any control that unmounts ITSELF has the same
   * hole with no ref to follow."
   *
   * So while the panel is open it keeps showing the last answer, result lines
   * and all, and the ring goes when the reader closes it. It also stops the
   * panel vanishing out from under someone mid-read, which is the same fix
   * wearing its user-facing hat.
   */
  const lastShown = useRef<ActiveSend[]>([]);
  if (sends.length > 0) lastShown.current = sends;
  const shown = sends.length > 0 ? sends : open ? lastShown.current : [];

  // Esc closes and returns focus to the trigger — the contract every disclosure
  // in this header keeps (docs/keyboard.md), so a keyboard user is never
  // stranded inside an open panel. ONE Esc: this panel was opened by the reader,
  // so nothing above it gets to eat the first press.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (shown.length === 0) return null;

  // The ring follows the FIRST send — `activeSends` orders by start time,
  // newest first, so with two at once the ring shows the one that was just
  // started. That is the one somebody may need to stop; the popover lists both.
  const lead = shown.find(isLive) ?? shown[0]!;
  const live = shown.filter(isLive).length;

  return (
    <div
      // 🛑 NOT `relative`, AND THAT IS THE PHONE FIX. Anchored to this 28px
      // trigger with `right-0`, the 320px panel opens off the LEFT of a 390px
      // screen, because the trigger has the account control to its right. The
      // panel is positioned against the `<header>` instead (which carries
      // `relative` for this), so it hangs from the header's own right gutter at
      // every width and needs no breakpoint, no measurement and no guess about
      // what else is in the bar.
      ref={wrapRef}
      // Tab out closes it. Focus is NOT trapped in a disclosure (docs/keyboard.md:
      // "Tab leaves the menu, so the menu goes with it") — the panel following
      // the focus out is what makes that true rather than leaving a stray panel
      // open behind the reader.
      onBlur={(e) => {
        if (open && !wrapRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={btnRef}
        type="button"
        data-send-ring
        data-send-status={lead.status}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        // 🛑 OMITTED, NOT GUESSED, WHILE CLOSED — the panel is not in the DOM,
        // and `aria-controls` pointing at nothing is a broken relationship
        // rather than an empty one (HarbourTabs.tsx states the same rule).
        aria-controls={open ? "send-progress-panel" : undefined}
        // The whole state in words, because the arc is drawn, not written.
        aria-label={ringLabel(shown, nowMs)}
        // 🛑 NO `title=`. docs/copy-style.md bans tooltips outright — "a `title=`
        // on a button is undiscoverable, keyboard-invisible, and still a
        // sentence explaining a control". The accessible name above carries the
        // same words to everyone, and the panel is one click or one Enter away.
        //
        // The theme button's shape exactly: a transparent 44px target below
        // `lg` with a 28px chip inside it, so the ring joins the row of chrome
        // controls rather than adding a new size to it.
        className="flex min-h-11 min-w-11 items-center justify-center text-[var(--chrome-dim)] transition-colors hover:text-chrome-fg pointer-fine:min-h-0 pointer-fine:min-w-0"
      >
        <span className="relative flex h-7 w-7 items-center justify-center rounded bg-[var(--chrome-field)]">
          <Ring send={lead} nowMs={nowMs} onChrome />
          {live > 1 && (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-ui-xs font-medium leading-none text-onfill">
              {live}
            </span>
          )}
        </span>
      </button>
      {open && (
        <>
          <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-10 cursor-default" onClick={() => setOpen(false)} />
          {/* A labelled group, not a menu and not a dialog: nothing in it is a
              `menuitem`, and it neither traps focus nor blocks the page, so
              claiming either role would promise behaviour it does not have.
              `right-7` is the header's own `px-7` gutter, and `max-w` keeps it
              inside a 390px screen whatever the gutter becomes. */}
          <div
            id="send-progress-panel"
            role="group"
            aria-label="Email sending"
            className="absolute right-7 top-full z-20 mt-2 w-80 max-w-[calc(100vw-3.5rem)] rounded-(--radius-lg) border border-border bg-surface p-3 text-foreground shadow-(--shadow-e2)"
          >
            {/* A hairline between sends. With space alone, the second campaign's
                subject sits directly under the first one's buttons and the two run
                together, at the moment the office is about to press Pause on one of
                two things. `divide-y` rather than a border per row, so the panel
                never opens with a rule under its last item. */}
            <div className="flex flex-col divide-y divide-border">
              {shown.map((s) => (
                <div key={s.id} className="py-3 first:pt-0 last:pb-0">
                  <SendRow send={s} nowMs={nowMs} actions={actions} />
                </div>
              ))}
            </div>
            {actions.error && <p className="mt-2 text-ui-xs text-danger">{actions.error}</p>}
            {/* 🛑 AND NOTHING UNDER THE LIST: the summary line already says the rate
                and the time left, so the wait explains itself (docs/copy-style.md). */}
          </div>
        </>
      )}
      {actions.confirmDialog}
    </div>
  );
}

// ── The campaign editor's own status area ────────────────────────────────────

/**
 * What the person who pressed Send sees, where they pressed it.
 *
 * The same row, the same controls and the same words as the header popover —
 * feedback in place as well as in the chrome, so the click has an answer without
 * making them find a 28px dial in the corner.
 */
export function SendStatusArea({ send }: { send: ActiveSend }) {
  const actions = useSendActions();
  const nowMs = useCountdownClock(send.status === "starting");
  return (
    <div className="rounded border border-border bg-accent/40 p-3" data-send-status-area>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded text-foreground-muted">
          <Ring send={send} nowMs={nowMs} />
        </span>
        <div className="min-w-0 flex-1">
          <SendRow send={send} nowMs={nowMs} actions={actions} showSubject={false} />
          {actions.error && <p className="mt-2 text-ui-xs text-danger">{actions.error}</p>}
          {/* 🛑 NOTHING ELSE. `SendRow` above carries the whole state in one line,
              which is all this area needs to say. */}
        </div>
      </div>
      {actions.confirmDialog}
    </div>
  );
}
