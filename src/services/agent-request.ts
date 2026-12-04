import { AsyncLocalStorage } from "node:async_hooks";

// THE PERSON'S ASK, IN THEIR OWN WORDS: what an agent sends with a write
// tool's `request` (services/mcp-shared.ts), held for the length of that one
// call so the audit rows it writes carry it (services/audit.ts, as
// `keyRequest`) beside "via key". A leaf: it imports nothing, so audit.ts
// reads it without a cycle.
// 🛑 THE KEY'S WORDS, NEVER HARBOUR'S: whoever shows it quotes it as the key's.

export const agentRequest = new AsyncLocalStorage<string>();

/** Most characters a request keeps. */
export const REQUEST_MAX = 500;

/** Control, format, private-use and unassigned characters, line and paragraph
 *  separators, variation selectors and the Hangul fillers: nothing a person's
 *  ask needs, and the usual ways to hide words in one. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;

/** A request as stored: one line, no hidden characters, at most
 *  `REQUEST_MAX` characters (never half of one); null when nothing is left. */
export function requestLine(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const line = [...text.replace(HIDDEN, " ").replace(/\s+/g, " ").trim()].slice(0, REQUEST_MAX).join("").trim();
  return line || null;
}
