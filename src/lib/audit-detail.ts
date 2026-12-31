// An Activity entry's detail blob as one readable clause. The blob is small and
// varies by action, so a generic "label: value" line beats a component per verb;
// this only makes each value read as words, and an id as the name of what it
// names. Client-safe: AuditTrail draws it.

import { grantLines, KEY_CAPABILITIES, parseKeyGrants } from "./api-key-grants.js";
import { shortDateTime, shortDayKey } from "./format.js";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CAPS = new Set<string>(KEY_CAPABILITIES);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** What kind of record an id in a detail blob names, so the server can look
 *  its name up (services/audit.ts `auditPage`). */
export type AuditIdFamily = "campaign" | "file" | "folder" | "event" | "page" | "issue" | "article" | "author" | "member";

type IdField = {
  /** The word the line uses for it; null never shows the field, for an id
   *  that has no human name (a build, a revision, a redirect). */
  noun: string | null;
  family?: AuditIdFamily;
  /** Actions whose subject label already names this record, as it was called
   *  at the time: the id adds nothing, whatever it is called now. */
  subjectOf?: readonly string[];
  /** A field in the same blob that recorded the record's name at the time. */
  recordedAs?: string;
};

/** Every detail field that holds an id, and how the line names it instead. */
export const AUDIT_ID_FIELDS: Record<string, IdField> = {
  campaignId: { noun: "email", family: "campaign", subjectOf: ["campaign.", "export.campaign_"] },
  fileId: { noun: "file", family: "file", subjectOf: ["website.file_"] },
  folderId: { noun: "folder", family: "folder", subjectOf: ["website.folder_"] },
  parentId: { noun: "in folder", family: "folder" },
  eventId: { noun: "event", family: "event", subjectOf: ["event.", "export.event_"], recordedAs: "event" },
  pageId: { noun: "page", family: "page", subjectOf: ["website.page_"] },
  issueId: { noun: "issue", family: "issue", subjectOf: ["journal.submissions_close", "journal.call_"] },
  articleId: { noun: "article", family: "article", subjectOf: ["journal.article."] },
  authorId: { noun: "author", family: "author", subjectOf: ["journal.author_"] },
  survivorId: { noun: "merged into", family: "author", subjectOf: ["journal.author_merged"] },
  // A merged person: journal author merges record the name beside it.
  mergedId: { noun: "merged record", family: "member", recordedAs: "mergedName" },
  // A list of ids: who an event's cancellation email did not reach.
  emailsNotSentTo: { noun: "emails not sent to", family: "member" },
  buildId: { noun: null },
  revisionId: { noun: null },
  redirectId: { noun: null },
  renewalIds: { noun: null },
};

/** The names the server found for an entry's ids, by id. */
export type AuditNames = Record<string, string>;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** What an undo reads back from an entry's detail: not words for a person, so no reader of the log is given it. */
const UNDO_KEYS: ReadonlySet<string> = new Set(["before", "stamp"]);

/** An entry's detail without what only an undo reads. */
export function readableDetail(detail: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  return detail ? Object.fromEntries(Object.entries(detail).filter(([k]) => !UNDO_KEYS.has(k))) : null;
}

/** One detail value as words: a key's grants as its reach line, a timestamp or
 *  a calendar day as a date, a yes/no as yes or no. */
function valueWords(v: unknown): string {
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") {
    if (INSTANT.test(v)) return shortDateTime(new Date(v));
    if (DAY.test(v)) return shortDayKey(v);
    return v;
  }
  if (Array.isArray(v)) return v.map(valueWords).join(", ");
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    // The account page's words for a key's permissions, joined with commas so
    // they read as one value among the line's " · " separated fields.
    if (keys.every((k) => CAPS.has(k))) {
      const lines = grantLines(parseKeyGrants(v));
      return lines.length === 0 ? "No permissions" : lines.map((l) => `${l.label}: ${l.word}`).join(", ");
    }
    return keys.map((k) => `${labelOf(k)} ${valueWords(v[k])}`).join(", ");
  }
  return String(v);
}

/** An id field as the record's name, or null when the line is better without
 *  it: the row already names the record, or the id has no name to give. */
function idWords(
  id: IdField,
  v: unknown,
  detail: Record<string, unknown>,
  entry: { action?: string; subjectLabel?: string | null; names?: AuditNames },
): string | null {
  if (id.noun === null) return null;
  if (id.recordedAs && detail[id.recordedAs] != null) return null;
  if (entry.subjectLabel && entry.action && id.subjectOf?.some((p) => entry.action!.startsWith(p))) return null;
  const name = (one: unknown) => (typeof one === "string" ? entry.names?.[one] : undefined) ?? "deleted";
  return `${id.noun}: ${Array.isArray(v) ? v.map(name).join(", ") : name(v)}`;
}

const labelOf = (k: string): string => k.replace(/([A-Z])/g, " $1").toLowerCase();

/**
 * The detail line under an entry, or null when there is nothing to add.
 *
 * A write made with an API key already says so in its actor ("Jane Smith via
 * key Claude", services/audit.ts), so the key's name is not said again: the
 * stamped `viaKey` field never shows, and neither does a `key` field naming the
 * same key.
 *
 * An id field (`AUDIT_ID_FIELDS`) shows as the name the server looked up for
 * it, or "deleted" when the record is gone and the entry recorded no name.
 */
export function auditDetailLine(
  detail: Record<string, unknown> | null,
  actorLabel: string,
  entry: { action?: string; subjectLabel?: string | null; names?: AuditNames } = {},
): string | null {
  if (!detail) return null;
  const parts = Object.entries(detail)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .filter(([k]) => !UNDO_KEYS.has(k))
    .filter(([k, v]) => k !== "viaKey" && !(k === "key" && actorLabel.endsWith(` via key ${String(v)}`)))
    .map(([k, v]) => {
      const id = AUDIT_ID_FIELDS[k];
      if (!id) return `${labelOf(k)}: ${k === "request" && typeof v === "string" ? v.replace(UUID, "[id]") : valueWords(v)}`;
      return idWords(id, v, detail, entry);
    })
    .filter((p): p is string => p !== null);
  return parts.length ? parts.join(" · ") : null;
}
