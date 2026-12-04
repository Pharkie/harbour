import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";

// 🛑 A FAILED LOAD SAYS SO — the shared form of the fix PRs #447 and #448 made
// one screen at a time.
//
// The admin island fetches its own data, and the pattern it reached for was
// `r.ok ? r.json() : { items: [] }` with a `.catch(() => {})` under it. Both
// halves are silent, and the fallback is not neutral: an empty list renders as
// "there are none", which is an ANSWER. A tier picker with no tiers, a venue
// list with no venues, a rail with no saved views, an issue picker with no
// issues — each is a fact the reader will act on, and none of them was true.
// About thirty sites did it, which is why this is one loader rather than thirty
// error branches.
//
// `loadJson` is the whole mechanism: reject a non-2xx with a sentence that
// already names the thing and carries the status. `useLoad` is the hook for the
// ordinary case — one URL, one payload, a message when it fails. A site that
// seeds several pieces of state from one response calls `loadJson` directly and
// keeps its own `useState`; `loadMessage` turns the rejection into the line.
//
// It deliberately does NOT read the API's own `error` string. That belongs to a
// WRITE, where the server is refusing something the reader just did and has a
// reason worth repeating ("That name is taken"). A failed GET has no such
// reason — the status is the whole of what is known.

/**
 * Fetch JSON, or reject with the sentence the screen should show.
 *
 * `thing` completes "Couldn't load ___" and so reads as the reader's name for
 * it, lower case and with its article: "the practice locations", "the tiers".
 */
export async function loadJson<T>(thing: string, url: string, init?: RequestInit): Promise<T> {
  // A rejected fetch is the network, an abort, or CORS — no status to carry.
  const r = await fetch(url, init).catch(() => null);
  if (!r) throw new Error(`Couldn’t load ${thing}: no response`);
  if (!r.ok) throw new Error(`Couldn’t load ${thing}: HTTP ${r.status}`);
  try {
    return (await r.json()) as T;
  } catch {
    throw new Error(`Couldn’t load ${thing}: unreadable response`);
  }
}

/** A `loadJson` rejection as the line to render. */
export const loadMessage = (e: unknown): string => (e instanceof Error ? e.message : "Couldn’t load that.");

/**
 * One URL, one payload, and a message when it fails.
 *
 * `url` of `null` means there is nothing to load yet (a lazy panel, a picker
 * behind a tab): no request, no error, and `loading` false.
 *
 * `setData` is here for the caller that has just written to what it holds and
 * knows the new value — folding a PATCH's response back in beats a second GET.
 * `reload` is the other half, for a write whose response is not the whole list.
 */
export function useLoad<T>(
  thing: string,
  url: string | null,
): {
  data: T | null;
  error: string | null;
  loading: boolean;
  setData: Dispatch<SetStateAction<T | null>>;
  reload: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(url !== null);
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    if (url === null) {
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    loadJson<T>(thing, url)
      .then((d) => {
        if (!live) return;
        setData(d);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setError(loadMessage(e));
        setLoading(false);
      });
    return () => {
      live = false;
    };
    // `thing` is copy rather than a dependency — it only changes when this file
    // does, and listing it would re-fetch on every render of a caller that
    // builds the name inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, epoch]);

  const reload = useCallback(() => setEpoch((n) => n + 1), []);
  return { data, error, loading, setData, reload };
}

/**
 * Where a failed load says so. An assertive live region, because this replaces
 * or contradicts what the reader is looking at — `Status` is the polite one,
 * for "Saved." and other things that can wait for a pause.
 */
export function LoadError({ id, message, className = "text-ui-xs text-danger" }: { id?: string; message: string | null; className?: string }) {
  if (!message) return null;
  return (
    // `id` so a field can point `aria-describedby` at its own refusal — the
    // announcement `role="alert"` makes is for the moment it appears, and the
    // association is what a screen reader reads back when focus returns to the
    // box afterwards (usePrompt).
    <p id={id} role="alert" className={className}>
      {message}
    </p>
  );
}
