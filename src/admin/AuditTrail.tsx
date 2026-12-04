import { auditDetailLine, type AuditNames } from "../lib/audit-detail";
import { dayHeading, londonDayKey, londonTime } from "../lib/format";

// The staff-action trail's rows. Fetching, filtering and paging belong to the
// screen that mounts this (AuditPage); this renders one page of entries as a
// diary: a date heading, then that day's rows under it.
//
// Writes and exports only: an admin opening a record is ordinary work and isn't
// recorded. A member's history ledger queries the audit table itself rather
// than mounting this (services/members-history.ts, getMemberHistory).

export type AuditEntry = {
  id: string;
  actorLabel: string;
  action: string;
  actionLabel: string;
  subjectId: string | null;
  subjectLabel: string | null;
  detail: Record<string, unknown> | null;
  names?: AuditNames;
  createdAt: string;
};

/** Consecutive entries sharing a London calendar day. The rows arrive newest
 *  first and a day is contiguous in that order, so this is a fold, not a sort —
 *  and a day that straddles a page boundary simply gets its heading again at the
 *  top of the next page, which is what a diary does too. */
function byDay(entries: AuditEntry[]): { key: string; date: Date; entries: AuditEntry[] }[] {
  const days: { key: string; date: Date; entries: AuditEntry[] }[] = [];
  for (const e of entries) {
    const date = new Date(e.createdAt);
    const key = londonDayKey(date);
    const last = days[days.length - 1];
    if (last?.key === key) last.entries.push(e);
    else days.push({ key, date, entries: [e] });
  }
  return days;
}

export function AuditTrail({ entries }: { entries: AuditEntry[] }) {
  return (
    <div className="flex flex-col">
      {byDay(entries).map((day) => (
        <section key={day.key}>
          {/* The day is stated once, at the top of its own rows, so the reader
              scans dates instead of re-reading one on every line.
              🛑 NOT `sticky`: a sticky band inside this column paints OVER a row
              in a full-page capture, which is how this interface gets reviewed
              (CLAUDE.md, "hand back SCREENSHOTS"). A heading that can obscure the
              log is a worse trade than one you scroll past. */}
          <h2 className="kicker border-y border-border bg-recessed px-4 py-1.5 lg:px-7">{dayHeading(day.date)}</h2>
          {day.entries.map((e) => {
            const detail = auditDetailLine(e.detail, e.actorLabel, e);
            return (
              // 🛑 `min-w-0` on the text column and no fixed second track: a
              // 390px board has to wrap a long detail line, not squeeze it into
              // an unreadable ribbon beside the time (§91).
              <div key={e.id} className="flex gap-3 border-b border-border px-4 py-2.5 last:border-b-0 lg:px-7">
                <span className="mono shrink-0 pt-px text-ui-xs text-foreground-subtle">{londonTime(new Date(e.createdAt))}</span>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-ui-sm">
                    <span className="text-foreground">{e.actionLabel}</span>
                    {e.subjectLabel && <span className="text-foreground-muted">· {e.subjectLabel}</span>}
                  </div>
                  <div className="break-words text-ui-xs text-foreground-subtle">
                    by {e.actorLabel}
                    {detail ? ` — ${detail}` : ""}
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
