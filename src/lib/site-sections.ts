/**
 * The three parts of the public site that are an APPLICATION rather than a page
 * — and whether each is currently serving.
 *
 * 🛑 "HIDDEN" AND "OFFLINE" ARE NOT THE SAME THING, and this is the offline one.
 *
 * The case it serves: Find a therapist is showing the wrong information, and
 * the admin must be able to take the section down until a developer can pick
 * it up. Removing the nav link would not do that. `/find-a-therapist` would go
 * on serving to anyone with the URL, stay in sitemap.xml, stay in Google's
 * index and stay linked from /about — so the thing being hidden, wrong
 * information about real people, would still be public while the admin screen
 * said it was off. A control that lies is worse than no control, and this one
 * would be reached for in a hurry.
 *
 * So taking a section offline means all of it: the routes stop serving, the nav
 * drops it, the sitemap drops it, and anything that counts its contents hides
 * too. `sectionForPath` is what every one of those surfaces asks.
 */

import { moduleOffPath } from "./modules.js";

export const APP_SECTION_KEYS = ["directory", "events", "journal"] as const;
export type AppSectionKey = (typeof APP_SECTION_KEYS)[number];

export type AppSectionInfo = {
  key: AppSectionKey;
  /** What the nav calls it. */
  label: string;
  /** The path it owns, and everything under it. */
  path: string;
  /**
   * The section's OTHER doors: feeds and API routes that serve its content
   * from outside its path prefix. Without these, "offline" would be a lie told
   * politely — /events.ics publishing the calendar, /oai serving journal
   * metadata, and the galley API handing out PDFs while the dialog promised
   * nothing was reachable.
   */
  alsoPaths?: string[];
  /** What stops working, one short factual line each. No reassurance, no
   *  explanation of the mechanism — the reader is deciding, not being sold to. */
  consequence: string[];
};

export const APP_SECTIONS_INFO: readonly AppSectionInfo[] = [
  {
    key: "directory",
    label: "Find a therapist",
    // The URL matches the product name; the key stays `directory` because it is
    // stored configuration and an API prefix, not something a visitor reads —
    // docs/conventions.md, "Renames stop at the user-facing surface".
    path: "/find-a-therapist",
    alsoPaths: ["/api/directory"],
    consequence: ["Nobody can search for a therapist.", "No member's profile is reachable.", "The therapist count goes from the homepage and /about."],
  },
  {
    key: "events",
    label: "Events",
    path: "/events",
    alsoPaths: ["/events.ics", "/api/events"],
    consequence: ["No event is listed.", "Nothing can be booked, including events already advertised by email."],
  },
  {
    key: "journal",
    label: "Journal",
    path: "/journal",
    alsoPaths: ["/oai", "/api/journal"],
    consequence: ["No issue, article or abstract is reachable.", "DOIs stop resolving to a live page."],
  },
];

const isKey = (v: string): v is AppSectionKey => (APP_SECTION_KEYS as readonly string[]).includes(v);

/**
 * Read the stored list, ignoring anything unrecognised.
 *
 * Stored as JSON text rather than a column per section so adding a fourth
 * section is not a migration — the set lives in `APP_SECTION_KEYS` above, which
 * is where a developer already has to add it.
 */
export function parseOfflineSections(stored: string | null | undefined): AppSectionKey[] {
  if (!stored?.trim()) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    // 🛑 FAIL OPEN, deliberately. Unreadable configuration must not take the
    // public site down — a section is offline only when somebody has said so.
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((v): v is string => typeof v === "string").filter(isKey))];
}

export const serialiseOfflineSections = (keys: AppSectionKey[]): string => JSON.stringify([...new Set(keys.filter(isKey))].sort());

/**
 * Which section owns this path, if any. Used by the routes, the nav, the
 * sitemap and the redirect map, so they cannot disagree about what is covered.
 */
export function sectionForPath(path: string): AppSectionKey | null {
  const p = `/${path.replace(/^\/+|\/+$/g, "").toLowerCase()}`;
  for (const s of APP_SECTIONS_INFO) {
    if (p === s.path || p.startsWith(`${s.path}/`)) return s.key;
    for (const extra of s.alsoPaths ?? []) {
      if (p === extra || p.startsWith(`${extra}/`)) return s.key;
    }
  }
  return null;
}

/** Is the path one a visitor should be refused right now? Taken offline here,
 *  or in an optional module this installation does not run (lib/modules.ts):
 *  either way the nav, the footer, the sitemap and the homepage drop it. */
export const pathIsOffline = (path: string, offline: readonly AppSectionKey[]): boolean => {
  if (moduleOffPath(`/${path.replace(/^\/+|\/+$/g, "").toLowerCase()}`)) return true;
  const key = sectionForPath(path);
  return key !== null && offline.includes(key);
};

/** The sections this installation runs: the Journal only while its module is
 *  on. The Pages screen's switches and `take_section_offline` offer these. */
export const APP_SECTIONS_HERE: readonly AppSectionInfo[] = APP_SECTIONS_INFO.filter((s) => !moduleOffPath(s.path));
export const APP_SECTION_KEYS_HERE = APP_SECTIONS_HERE.map((s) => s.key) as [AppSectionKey, ...AppSectionKey[]];

export const sectionInfo = (key: AppSectionKey): AppSectionInfo => APP_SECTIONS_INFO.find((s) => s.key === key)!;
