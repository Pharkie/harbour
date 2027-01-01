import { AsyncLocalStorage } from "node:async_hooks";

import { withSecurityHeaders } from "./middleware-responses.js";
import { streamBytes } from "./stream-bytes.js";

// How much work may be under way at once, counted where the work is done. A
// proxy can hold requests back, but it frees a visitor's place when they leave,
// and the page they asked for is still being made: visitors who all give up
// quickly would pile work up here without end. So the proxy names the group each
// request belongs to and how many of that group may be at work. Past that a
// request waits its turn for a few seconds, then is refused before anything is
// read.
//
// 🛑 THE PROXY MUST SET OR REMOVE THE HEADER ON EVERY REQUEST: one a visitor
// wrote would choose its own group. With no header (development, an
// installation whose proxy sets none) nothing is counted.

/** `<group> <most at once>`, for example `readers 5`. */
export const PLACES_HEADER = "x-harbour-places";

/** How long a request waits for a place before it is refused. */
export const WAIT_MS = 5_000;

const working = new Map<string, number>();
/** Who is waiting for a place in each group, in the order they came. */
const waiting = new Map<string, Set<() => void>>();
/** Set inside a counted request: Astro runs the middleware again for a rewrite. */
const counted = new AsyncLocalStorage<true>();

/** How many of a group are being worked on now. */
export const atWork = (group: string): number => working.get(group) ?? 0;

/** Take a place, waiting for one if need be. False: none came free in time, or the visitor left. */
async function takePlace(group: string, most: number, gone: AbortSignal): Promise<boolean> {
  if (atWork(group) < most) {
    working.set(group, atWork(group) + 1);
    return true;
  }
  const line = waiting.get(group) ?? new Set();
  waiting.set(group, line);
  return new Promise((resolve) => {
    const settle = (got: boolean) => {
      clearTimeout(timer);
      gone.removeEventListener("abort", leave);
      line.delete(turn);
      if (!line.size) waiting.delete(group);
      resolve(got);
    };
    const turn = () => settle(true);
    const leave = () => settle(false);
    const timer = setTimeout(leave, WAIT_MS);
    line.add(turn);
    if (gone.aborted) leave();
    else gone.addEventListener("abort", leave);
  });
}

/** Give a place back: to whoever has waited longest, or to nobody. */
function givePlace(group: string): void {
  const [next] = waiting.get(group) ?? [];
  if (next) return next();
  const left = atWork(group) - 1;
  if (left > 0) working.set(group, left);
  else working.delete(group);
}

/**
 * Answer a request in its group's place, or refuse it when none comes free.
 *
 * 🛑 THE PLACE IS HELD UNTIL THE WORK ENDS, whoever is still waiting for it. A
 * page's queries run while its body is read, so a page is read to its end here,
 * not handed on part made: then every way out (an answer, an error, a visitor
 * who left) is this one `finally`. Any other answer is complete, or a file on
 * its way (an HTML one too: it says its length), by the time it is returned.
 */
export async function inItsPlace(request: Request, answer: () => Promise<Response>): Promise<Response> {
  const [, group, most] = /^([a-z-]+) (\d+)$/.exec(request.headers.get(PLACES_HEADER) ?? "") ?? [];
  if (!group || counted.getStore()) return answer();
  if (!(await takePlace(group, Number(most), request.signal))) return busy();
  try {
    return await counted.run(true, async () => {
      const res = await answer();
      if (!res.body || res.headers.has("content-length") || !res.headers.get("content-type")?.startsWith("text/html")) return res;
      return new Response(streamBytes(new Uint8Array(await res.arrayBuffer())), { status: res.status, statusText: res.statusText, headers: res.headers });
    });
  } finally {
    givePlace(group);
  }
}

export const BUSY_PAGE = `<!doctype html>
<html lang="en-GB">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>This site is busy</title>
<body style="font: 1.125rem/1.5 system-ui, sans-serif; margin: 4rem auto; max-width: 30rem; padding: 0 1.5rem">
<h1 style="font-size: 1.5rem">This site is busy</h1>
<p>Please try again in a minute.</p>
</html>`;

const busy = (): Response =>
  withSecurityHeaders(new Response(BUSY_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "60" } }));
