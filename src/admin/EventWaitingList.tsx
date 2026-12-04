import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "./apiFetch";
import { usePersonHref } from "./me-context";
import { RecRegion } from "./record/parts";
import { useConfirm } from "./useConfirm";
import { dayMonthKey, londonDayKey } from "../lib/format";

// WHO ASKED TO BE EMAILED ABOUT A PLACE at this event, on the Attendees tab
// under the attendee list (services/event-waiting-list.ts has the rules). Who,
// when they asked, when they were last emailed, and a way to take somebody off.
//
// 🛑 NOT A WAITING LIST, AND NOTHING HERE SAYS ONE. Everybody
// who asked is emailed when a place comes back and whoever books first gets it,
// so there is no order and no position to show: numbering the rows would tell
// the office something untrue.
//
// DRAWN ONLY WHEN SOMEBODY HAS ASKED. Most events are never full, and an empty
// heading on every one of them would be a region about nothing.

type Entry = { id: string; memberId: string; name: string; email: string; joinedAt: string; emailedAt: string | null };

const TITLE = "Asked to be emailed about a place";
const shortDate = (iso: string) => dayMonthKey(londonDayKey(new Date(iso)), "short");
const COLS = "grid grid-cols-[1.8fr_0.7fr_0.7fr_auto] gap-4";

export function EventWaitingList({ eventId }: { eventId: string }) {
  const personHref = usePersonHref();
  const { confirm, confirmDialog } = useConfirm();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<{ entries: Entry[] }>("GET", `/api/events/${eventId}/waiting-list`);
      setEntries(d.entries);
    } catch {
      // Secondary to the attendees above it; a failed read leaves it out rather
      // than putting an error under a working screen.
      setEntries([]);
    }
  }, [eventId]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (e: Entry) => {
    const ok = await confirm({
      title: `Stop emailing ${e.name} about a place`,
      confirmLabel: "Stop emailing them",
      cancelLabel: "Keep them",
    });
    if (!ok) return;
    try {
      await api("DELETE", `/api/events/${eventId}/waiting-list/${e.id}`);
      setNotice(null);
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn’t take them off.");
    }
  };

  if (!entries || entries.length === 0) return confirmDialog;

  const name = (e: Entry) =>
    personHref(e.memberId) ? (
      <Link to={personHref(e.memberId)!} className="text-primary no-underline hover:underline">
        {e.name}
      </Link>
    ) : (
      e.name
    );

  return (
    <section className="mt-8 print:hidden" aria-label={TITLE}>
      <RecRegion title={TITLE} aside={entries.length === 1 ? "1 person" : `${entries.length} people`} />

      {/* Cards below lg, like the attendee list above (§91). */}
      <div className="lg:hidden">
        {entries.map((e) => (
          // No rule above the first card: the region's own rule is right there.
          <div key={e.id} className="border-t border-border py-3 first:border-t-0">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 text-ui">{name(e)}</span>
              <button type="button" className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2" onClick={() => void remove(e)}>
                Remove
              </button>
            </div>
            <div className="kicker mt-0.5">
              asked {shortDate(e.joinedAt)}
              {e.emailedAt && ` · emailed ${shortDate(e.emailedAt)}`}
            </div>
          </div>
        ))}
      </div>

      <div className="hidden lg:block">
        <div className={`${COLS} border-b border-border px-1 pb-1.5`}>
          {["Person", "Asked", "Emailed", ""].map((h, i) => (
            <span key={i} className="kicker">
              {h}
            </span>
          ))}
        </div>
        {entries.map((e) => (
          <div key={e.id} className={`${COLS} items-center border-b border-border px-1 py-2.5 text-ui-sm`}>
            <span className="min-w-0 truncate">
              {name(e)}
              <span className="ml-2 text-ui-xs text-foreground-subtle">{e.email}</span>
            </span>
            <span className="mono text-ui-xs text-foreground-subtle">{shortDate(e.joinedAt)}</span>
            {/* An empty cell for "not yet", as the attendee list leaves an
                empty access-needs cell: the heading says what it means. The
                date is the LAST email: somebody is emailed at most once a day. */}
            <span className="mono text-ui-xs text-foreground-subtle">{e.emailedAt ? shortDate(e.emailedAt) : ""}</span>
            <button type="button" className="justify-self-end text-ui-xs text-primary underline-offset-2 hover:underline" onClick={() => void remove(e)}>
              Remove
            </button>
          </div>
        ))}
      </div>
      {notice && (
        <p role="status" className="mt-2 text-ui-xs text-danger">
          {notice}
        </p>
      )}
      {confirmDialog}
    </section>
  );
}
