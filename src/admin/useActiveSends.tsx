import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { api } from "./apiFetch";
import { roleCan, type Who } from "../lib/capabilities";
import { POLL_ACTIVE_MS, POLL_IDLE_MS, isLive, type ActiveSend } from "../lib/send-progress";

/**
 * The live bulk sends, polled once for the whole admin.
 *
 * 🛑 ONE POLLER, NOT ONE PER COMPONENT. The header ring and the campaign
 * editor's status area show the same send and must agree about it; two
 * independent `setInterval`s would double a request that already runs 1,800
 * times an hour during a send, and would show two different counts in the same
 * window whenever the two ticks fell either side of a message. The provider
 * sits in `Shell`, which wraps both the header and every route.
 *
 * Three rules the endpoint's own docstring asks for
 * (src/pages/api/campaigns/active.ts):
 *
 *  - **Two seconds while anything is live, thirty when nothing is.** The idle
 *    poll is not zero on purpose: a send started in another tab, or by the
 *    colleague at the next desk, should appear here without a reload. It is one
 *    grouped query, so twice a minute costs nothing.
 *  - **Nothing at all while the tab is hidden.** `visibilitychange` restarts it,
 *    and the restart fetches IMMEDIATELY rather than waiting out an interval, so
 *    coming back to the tab never shows a stale ring.
 *  - **Only roles that can see campaigns ask.** `assertSection(actor, "emails", "read")`
 *    would 403 everyone else, and a 403 every two seconds is a log full of a
 *    question we already know the answer to.
 */
type ActiveSendsValue = {
  sends: ActiveSend[];
  /** Ask again now — after an action, or after the editor fires a send, so the
   *  ring appears on the same click rather than up to two seconds later. */
  refresh: () => Promise<void>;
  /** Say that THIS client just undid a send during its countdown. See below. */
  noteUndone: (send: ActiveSend) => void;
  /** Ids currently being reported from `noteUndone` rather than from the API. */
  undoneIds: Set<string>;
  /** True until the first answer lands, so nothing renders an empty ring while
   *  the first request is still in the air. */
  loading: boolean;
};

const ActiveSendsContext = createContext<ActiveSendsValue>({
  sends: [],
  refresh: async () => {},
  noteUndone: () => {},
  undoneIds: new Set(),
  loading: true,
});

export const useActiveSends = (): ActiveSendsValue => useContext(ActiveSendsContext);

/**
 * The one send for a campaign, if it is currently listed.
 *
 * 🛑 THE UNDO NOTE IS DELIBERATELY NOT RETURNED HERE. The header ring shows
 * "Not sent — back in drafts" for a few seconds because the ring is about to
 * disappear and owes the click an answer. The campaign EDITOR has a better
 * answer than any sentence: the composer's own Send button comes straight back,
 * with the draft still in it. Holding the note here would make the person who
 * pressed "Don't send it" — usually because they have just spotted a typo —
 * wait several seconds before they could fix it.
 */
export function useSendFor(campaignId: string | null): ActiveSend | null {
  const { sends, undoneIds } = useActiveSends();
  if (!campaignId || undoneIds.has(campaignId)) return null;
  return sends.find((s) => s.id === campaignId) ?? null;
}

/** How long the ring holds "Not sent — back in drafts" before it goes: long
 *  enough to read a six-word sentence, short enough that it is gone before
 *  anyone wonders how to dismiss it. */
const UNDO_NOTE_MS = 8_000;

export function ActiveSendsProvider({ roles, children }: { roles: Who; children: ReactNode }) {
  const [fetched, setFetched] = useState<ActiveSend[]>([]);
  const [loading, setLoading] = useState(true);
  const canSee = roleCan(roles, "emails", "read");

  /**
   * 🛑 THE ONE STATE THE API CANNOT REPORT, AND WHY IT IS HELD HERE.
   *
   * Cancelling during the countdown is an UNDO: the campaign goes back
   * to being a DRAFT and its recipient rows are deleted (services/campaigns.ts).
   * `activeSends` lists sends that are running or that finished recently — and a
   * draft is neither, so the moment the undo lands the campaign vanishes from
   * the endpoint completely. There is no `cancelled` row to poll for.
   *
   * Without it the ring would answer a deliberate click by disappearing without
   * a word. The only party that knows what happened is the client that did it,
   * so it says so, briefly, from here: one synthetic entry with nothing in it,
   * which is exactly how `finishedSummary` renders "Not sent — back in drafts".
   *
   * It is NOT a cache of the server's opinion: it is this client reporting its
   * own act, and it expires on a timer rather than on a poll.
   */
  const [undone, setUndone] = useState<ActiveSend[]>([]);
  const undoTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const noteUndone = useCallback((send: ActiveSend) => {
    const note: ActiveSend = { ...send, status: "cancelled", total: 0, sent: 0, failed: 0, queued: 0, cancelled: 0, sendsAt: null, ratePerSec: null };
    setUndone((u) => [note, ...u.filter((s) => s.id !== send.id)]);
    undoTimers.current.push(setTimeout(() => setUndone((u) => u.filter((s) => s.id !== send.id)), UNDO_NOTE_MS));
  }, []);
  useEffect(() => () => undoTimers.current.forEach(clearTimeout), []);

  const undoneIds = new Set(undone.map((s) => s.id));
  // The note WINS over the poll. A tick already in flight when the undo landed
  // can still answer with the old `starting` row, and the ring flicking back to
  // a countdown for a send that has been called off is the one reading that
  // would send somebody looking for a Cancel button that is no longer there.
  const sends = [...undone, ...fetched.filter((s) => !undoneIds.has(s.id))];
  // Read inside the effect rather than listed as a dependency: the interval's
  // LENGTH depends on it, and putting `sends` in the dependency array would tear
  // the timer down and rebuild it on every poll that changed a count — which is
  // every poll during a send.
  const anyLive = sends.some(isLive);
  const liveRef = useRef(anyLive);
  liveRef.current = anyLive;

  const refresh = useCallback(async () => {
    if (!canSee) return;
    try {
      const { sends: next } = await api<{ sends: ActiveSend[] }>("GET", "/api/campaigns/active");
      setFetched(next);
    } catch {
      // 🛑 KEEP THE LAST ANSWER. A poll that fails is a network blip, and
      // blanking the ring on one would make a send look finished — the office
      // would stop watching a send that is still going. The next tick corrects
      // it; the ring's own status is the only thing that ever takes it away.
    } finally {
      setLoading(false);
    }
  }, [canSee]);

  useEffect(() => {
    if (!canSee) {
      setLoading(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      await refresh();
      if (stopped) return;
      timer = setTimeout(tick, liveRef.current ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    const onVisibility = () => {
      if (typeof document === "undefined") return;
      clearTimeout(timer);
      // Hidden: stop entirely. Visible again: ask NOW, then resume the cadence.
      if (!document.hidden) void tick();
    };
    if (typeof document === "undefined" || !document.hidden) void tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [canSee, refresh]);

  return <ActiveSendsContext.Provider value={{ sends, refresh, noteUndone, undoneIds, loading }}>{children}</ActiveSendsContext.Provider>;
}
