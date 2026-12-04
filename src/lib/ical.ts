// Minimal, correct iCalendar (RFC 5545) generation for the public events feed.
// Pure (no DB/env) so it's unit-testable: UTC timestamps, text escaping, and
// 75-octet line folding — the three things calendar clients are strict about.

export type IcalEvent = {
  /** Stable unique id (we use the event UUID) — clients dedupe/update on it. */
  uid: string;
  start: Date;
  end?: Date | null;
  title: string;
  location?: string | null;
  url?: string | null;
  description?: string | null;
};

const pad = (n: number): string => String(n).padStart(2, "0");

/** A UTC instant as an iCalendar date-time: YYYYMMDDTHHMMSSZ. */
export function icalUtc(d: Date): string {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** Escape a TEXT value (backslash, semicolon, comma, line break). A bare CR is
 *  a line break too: left in, a calendar client may read what follows it as a
 *  property of its own. */
export function icalEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

/** Fold a content line to ≤75 octets, continuation lines starting with a space
 *  (RFC 5545 §3.1). Byte-aware so multi-byte characters aren't split. */
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  let first = true;
  for (const ch of line) {
    const w = Buffer.byteLength(ch, "utf8");
    const limit = first ? 75 : 74; // continuation lines lose one octet to the leading space
    if (chunkBytes + w > limit) {
      out.push(first ? chunk : ` ${chunk}`);
      first = false;
      chunk = "";
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += w;
  }
  if (chunk) out.push(first ? chunk : ` ${chunk}`);
  return out.join("\r\n");
}

/** Build a VCALENDAR document from events. `now` stamps DTSTAMP (pass it in for
 *  deterministic tests). Lines are CRLF-joined per the spec. */
export function buildIcs(events: IcalEvent[], opts: { prodId: string; calName: string; now: Date }): string {
  const stamp = icalUtc(opts.now);
  const lines: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:${opts.prodId}`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${icalEscape(opts.calName)}`];
  for (const e of events) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${e.uid}`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART:${icalUtc(e.start)}`);
    if (e.end) lines.push(`DTEND:${icalUtc(e.end)}`);
    lines.push(`SUMMARY:${icalEscape(e.title)}`);
    if (e.location) lines.push(`LOCATION:${icalEscape(e.location)}`);
    if (e.url) lines.push(`URL:${icalEscape(e.url)}`);
    if (e.description) lines.push(`DESCRIPTION:${icalEscape(e.description)}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
