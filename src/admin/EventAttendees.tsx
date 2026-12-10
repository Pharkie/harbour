import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { certificateOwed, certificatePool } from "../lib/event-attendance";
import { api } from "./apiFetch";
import { Dialog } from "./Dialog";
import { inputCls, inputRowCls, lbl } from "./field-styles";
import { ExportAttendeesDialog } from "./ExportAttendeesDialog";
import { CateringPanel } from "./EventCatering";
import { PrintCaption } from "./Print";
import { usePersonHref } from "./me-context";
import { RecRegion } from "./record/parts";
import { dayMonthKey, londonDayKey, shortDateTime } from "../lib/format";
import type { TicketAudience } from "../lib/ticket-audience";

// ONE EVENT'S ATTENDEES (design §84). The events admin lists events, not
// bookings; this is where an access need recorded on a member's record surfaces
// at the moment it matters.
//
// TWO STATES FROM ONE COMPONENT, because the work either side of an event is a
// different job. Upcoming is a room to prepare and a list to add to; past is
// attendance to settle and certificates to issue. The head, the primary action,
// the chips and the Cancel link all switch on `past`, nothing else does.
//
// 🛑 THE ATTENDED BOX STAYS AFTER THE EVENT, ticked by default. Once an event
// has passed every untouched place counts as attended, EXCEPT on an online
// event with Harbour's Zoom meeting, where only Zoom's report or a tick counts
// (`ticketAttended`, lib/event-attendance.ts), so the organiser unticks the no-shows then, and the
// certificates and CPD credit follow the boxes.
//
// WHAT THIS SCREEN DELIBERATELY DOES NOT DO: edit an access need. That is the
// member's own field on their account (§82). A copy edited per event would drift
// from the record, and staff would be reading a stale answer while believing it
// current. This list reads.

type Attendee = {
  id: string;
  memberId: string | null;
  name: string;
  email: string | null;
  ticketType: string | null;
  bookedAt: string;
  pricePennies: number | null;
  accessNeeds: string | null;
  /** Given when booking a catered event that asks (lib/dietary.ts). */
  dietary: string | null;
  attended: boolean;
  /** Zoom's report saw this place join; null where Zoom is not the record. */
  zoomSeen?: boolean | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  isMember: boolean;
  isConcession: boolean;
  /** Who the place's ticket type is for; null when the type has gone. */
  audience: TicketAudience | null;
  /** When the booker confirmed they are eligible for a declared rate. */
  declaredAt: string | null;
  certificateIssued: boolean;
  /** Somebody is in this place (lib/event-attendance.ts `isOwnSeat`). */
  ownSeat: boolean;
};

/** The second line under a ticket, only for a declared rate the booker
 *  confirmed, and when. A place booked before the tick was asked has no
 *  declaration, so it says nothing; other places carry only their ticket
 *  name. */
const rateFor = (a: Attendee): string | null => {
  if (a.audience === "declared" && a.declaredAt) return `Declared ${shortDate(a.declaredAt).replace(" ", "\u00a0")}`;
  return null;
};

type AttendeeList = {
  event: { id: string; title: string; slug: string; date: string; startsAt: string; capacity: number | null; cpdHours: number | null; cancelled: boolean; catered: boolean; asksDietary: boolean; past: boolean; zoomMeeting?: boolean; zoomReadAt?: string | null };
  counts: {
    booked: number;
    cancelled: number;
    placesLeft: number | null;
    attended: number;
    noShows: number;
    members: number;
    nonMembers: number;
    concessions: number;
    withAccessNeeds: number;
    withDietary: number;
    certificatesDue: number;
  };
  rows: Attendee[];
  /** Hosts and speakers with a person record: no place, but owed a certificate. */
  programme: { memberId: string; name: string; role: string; attended: boolean; byTicket: boolean; certificateIssued: boolean }[];
};

/**
 * What `GET /api/events/:id/cpd-certificates` returns per person — the
 * certificate service's own view, not this screen's.
 *
 * §76: a CPD certificate prints the UKCP-REGISTERED name, because it is evidence
 * at re-registration and has to match what the regulator holds.
 * `certificateName` is what will actually be printed; `printsLegalName` is true
 * where that differs from the name the member goes by.
 *
 * 🛑 THE TWO NAMES ARE NOT INTERCHANGEABLE, and this is the whole point of the
 * split. `name` is what staff see in the attendee row. `certificateName` appears
 * ONLY in the issue dialog, beside the flag — a former name shown to staff who
 * have no need of it is the harm the two fields exist to prevent.
 *
 * Both optional in this type: absent, the flag is falsy and the dialog says
 * nothing extra.
 */
type CertRecipient = { memberId: string; name: string; certificateName?: string; attended: boolean; printsLegalName?: boolean; programme?: string | null; issued?: boolean };

/** The chips. Each is a predicate over one row plus the count that goes on its
 *  face — one definition, so a chip reading "3" can never show four rows. */
type ChipKey = "all" | "members" | "nonMembers" | "concessions" | "access" | "dietary" | "cancelled" | "attended" | "noShows" | "certificatesDue";

const shortDate = (iso: string) => dayMonthKey(londonDayKey(new Date(iso)), "short");
const money = (p: number | null) => (p == null ? "" : p === 0 ? "Free" : p % 100 === 0 ? `£${p / 100}` : `£${(p / 100).toFixed(2)}`);

// Six columns, and they only render from `lg` up — below that this screen draws
// its own cards (§91). The horizontal scroller stays for the 1024-1279px band,
// where six columns are tight but the row is whole.
//
// ONE grid for the whole table: the header and every row are subgrids of it
// (ROW), so the `auto` last column is sized once, by its widest cell. A grid
// per row sizes it per row, and the headings drift off their columns.
const COLS = "grid grid-cols-[1.6fr_0.8fr_0.5fr_0.6fr_1.7fr_auto] gap-x-4";
const ROW = "col-span-full grid grid-cols-subgrid";

/** 🛑 ONE DEFINITION, TWO RENDERINGS. The confirm line appears in the desktop row
 *  and in the phone card, and below lg both are in the DOM — one is hidden by
 *  breakpoint, not unmounted (§91). Two copies drift, and the same act then
 *  describes itself differently depending on the width of the window. */
const CANCEL_CONSEQUENCE = "Cancelling frees the place, refunds what they paid, revokes their joining link and emails them.";

export function AttendeesPanel({ id, takenLabel }: { id: string; takenLabel?: string }) {
  const personHref = usePersonHref();
  const [data, setData] = useState<AttendeeList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chip, setChip] = useState<ChipKey>("all");
  const [q, setQ] = useState("");
  // The tick a staff member has just made, before the server has answered.
  // Without it the checkbox is controlled by `data` alone, so React paints it
  // back to its old state the instant the click lands and it only settles when
  // the re-read returns — a tick that visibly bounces, and one Playwright
  // fights with rather than reads.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [certOpen, setCertOpen] = useState(false);
  const certBtn = useRef<HTMLButtonElement>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportBtn = useRef<HTMLButtonElement>(null);
  // CANCELLING ONE BOOKING (§102).
  // 🛑 IT NEVER FIRES ON A SINGLE CLICK: it refunds what they paid and emails
  // them, so the row opens a confirm line first. A failed refund is surfaced
  // loudly rather than swallowed — the booking IS cancelled but the money did
  // not move, and that is the case that needs a person.
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [zoomBusy, setZoomBusy] = useState(false);
  // What the last read of Zoom's record said, beside its button.
  const [zoomNotice, setZoomNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/events/${id}/attendees`);
      if (!r.ok) throw new Error((((await r.json()) as { error?: string }).error) ?? `HTTP ${r.status}`);
      setData((await r.json()) as AttendeeList);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load the attendees.");
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Ticking attendance writes at once and re-reads: the counts in the head and
  // on every chip are derived from the same list, so a local flip would leave
  // "38 attended" disagreeing with the ticks under it.
  const mark = async (ticketId: string, attended: boolean) => {
    setPending((p) => ({ ...p, [ticketId]: attended }));
    try {
      await fetch(`/api/events/${id}/attendees`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticketId, attended }) });
      await load();
    } finally {
      // Cleared AFTER the re-read, so the row never flickers through the old
      // value on the way to the new one. A failed write reverts, which is right:
      // the tick did not happen.
      setPending((p) => {
        const next = { ...p };
        delete next[ticketId];
        return next;
      });
    }
  };

  const cancelBooking = async (ticketId: string) => {
    setCancelBusy(true);
    try {
      const r = await api<{ refunded?: boolean; refundFailed?: boolean }>("POST", `/api/bookings/${ticketId}/cancel`, {
        reason: cancelReason.trim() || undefined,
      });
      setConfirmId(null);
      setCancelReason("");
      setNotice(
        r.refundFailed
          ? "Cancelled, but the REFUND FAILED — refund this in Stripe."
          : r.refunded
            ? "Cancelled and refunded."
            : "Cancelled. (Nothing to refund.)",
      );
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Couldn’t cancel that booking.");
    } finally {
      setCancelBusy(false);
    }
  };

  // Zoom's record of who joined, read again on request: the queue reads it after
  // the meeting and retries for hours, and this is for a report later than that.
  const readZoom = async () => {
    setZoomBusy(true);
    try {
      const r = await api<{ ok: boolean; seen?: number; reason?: "not_ready" | "error" }>("POST", `/api/events/${id}/attendees/zoom-record`);
      setZoomNotice(r.ok ? `Read Zoom’s record: ${r.seen ?? 0} seen on Zoom.` : r.reason === "not_ready" ? "Zoom has no record for this meeting yet." : "Couldn’t read Zoom’s record.");
      await load();
    } catch (e) {
      setZoomNotice(e instanceof Error ? e.message : "Couldn’t read Zoom’s record.");
    } finally {
      setZoomBusy(false);
    }
  };

  const chips: { key: ChipKey; label: string; count: number; test: (a: Attendee) => boolean }[] = useMemo(() => {
    if (!data) return [];
    const c = data.counts;
    const live = (a: Attendee) => !a.cancelledAt;
    const common = [
      { key: "all" as const, label: "All", count: c.booked, test: live },
      ...(data.event.past
        ? [
            { key: "attended" as const, label: "Attended", count: c.attended, test: (a: Attendee) => live(a) && a.attended },
            { key: "noShows" as const, label: "No-shows", count: c.noShows, test: (a: Attendee) => live(a) && !a.attended },
          ]
        : [
            { key: "members" as const, label: "Members", count: c.members, test: (a: Attendee) => live(a) && a.isMember },
            { key: "nonMembers" as const, label: "Non-members", count: c.nonMembers, test: (a: Attendee) => live(a) && !a.isMember },
            // "Concession", not "Students": the Society's reduced rate is
            // "Student / unwaged" on some events, and a chip named for one half
            // of that would quietly leave people out of its own count. It reads
            // the tier's concession flag, not the label.
            { key: "concessions" as const, label: "Concession", count: c.concessions, test: (a: Attendee) => live(a) && a.isConcession },
          ]),
      { key: "access" as const, label: "Access needs", count: c.withAccessNeeds, test: (a: Attendee) => live(a) && !!a.accessNeeds },
      ...(data.event.catered ? [{ key: "dietary" as const, label: "Dietary notes", count: c.withDietary, test: (a: Attendee) => live(a) && !!a.dietary }] : []),
      ...(data.event.past
        ? [{ key: "certificatesDue" as const, label: "Certificates due", count: c.certificatesDue, test: certificateOwed }]
        : [{ key: "cancelled" as const, label: "Cancelled", count: c.cancelled, test: (a: Attendee) => !!a.cancelledAt }]),
    ];
    return common;
  }, [data]);

  const rows = useMemo(() => {
    if (!data) return [];
    const test = chips.find((c) => c.key === chip)?.test ?? (() => true);
    const needle = q.trim().toLowerCase();
    return data.rows.filter((a) => test(a) && (needle === "" || `${a.name} ${a.email ?? ""}`.toLowerCase().includes(needle)));
  }, [data, chips, chip, q]);

  if (error) return <><RecRegion title="Attendees" /><p className="text-ui-sm text-danger">{error}</p></>;
  if (!data) return <><RecRegion title="Attendees" /><p className="text-ui-sm text-foreground-subtle">Loading…</p></>;

  const { event: ev, counts: c } = data;
  // The head STATES the room. Upcoming: how full it is. Past: who turned up.
  const headline = ev.past ? `${c.attended} attended` : `${c.booked} booked`;
  const sub = ev.past
    ? `${c.booked} booked · ${c.noShows} no-show${c.noShows === 1 ? "" : "s"}`
    : ev.capacity != null
      ? `${ev.capacity} places, ${c.placesLeft} left`
      : `${ev.date}`;

  return (
    // Prints alone — the [data-print-isolate] rule in styles/global.css.
    <div data-print-isolate>
      <PrintCaption
        title={`${ev.title} — attendees`}
        lines={[`${ev.date}`, `${c.booked} booked${c.cancelled > 0 ? `, ${c.cancelled} cancelled (not shown)` : ""}`, chip === "all" ? "Everyone booked" : `Filtered to: ${chips.find((x) => x.key === chip)?.label}`]}
      />

      {/* The region head carries the count; the event's title is the h1 (§101).
          It states the room: how full it is beforehand, who turned up afterwards. */}
      <RecRegion
        title="Attendees"
        aside={[headline, takenLabel].filter(Boolean).join(" · ")}
        action={
          ev.past ? (
            <button
              type="button"
              ref={certBtn}
              className="btn btn-secondary btn-sm"
              disabled={c.certificatesDue === 0 && !data.programme.some((p) => !p.certificateIssued)}
              onClick={() => setCertOpen(true)}
              title={c.certificatesDue === 0 && !data.programme.some((p) => !p.certificateIssued) ? "No certificates are due" : undefined}
            >
              Issue CPD certificates…
            </button>
          ) : undefined
        }
      />

      {/* No print button up here: the one under the rows, beside Export CSV, is the only one. */}
      <p className="text-ui-sm text-foreground-muted print:hidden">
        {ev.date} · {sub}
      </p>

      {/* Zoom's record decides attendance once read (lib/event-attendance.ts
          `zoomRecordDecides`); until then the default applies. */}
      {ev.past && ev.zoomMeeting && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-xs text-foreground-muted print:hidden">
          <span>{ev.zoomReadAt ? `Zoom’s record read ${shortDateTime(new Date(ev.zoomReadAt))}` : "Zoom’s record not read yet"}</span>
          <button type="button" className="btn btn-secondary btn-sm" disabled={zoomBusy} onClick={() => void readZoom()}>
            {zoomBusy ? "Reading…" : ev.zoomReadAt ? "Read Zoom’s record again" : "Read Zoom’s record"}
          </button>
          {zoomNotice && <span role="status">{zoomNotice}</span>}
        </div>
      )}

      {/* 🛑 No access-needs band above the list. The Access needs chip counts
          them, the print button beside Export CSV prints the access list while
          that chip is on, and the needs themselves are in the rows, verbatim (§94). */}
      <div className="mt-4 print:hidden">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Name or email"
          aria-label="Find an attendee"
          className={`${inputCls} max-w-sm`}
        />
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5 print:hidden" role="group" aria-label="Filter attendees">
        {chips.map((ch) => (
          <button
            key={ch.key}
            type="button"
            aria-pressed={chip === ch.key}
            onClick={() => setChip(ch.key)}
            className={`rounded-full border px-3 py-1.5 text-ui-xs ${chip === ch.key ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] text-foreground-muted hover:border-foreground-subtle"}`}
          >
            {ch.label} {ch.count}
          </button>
        ))}
      </div>

      {/* ── The phone list (§84, §91) ───────────────────────────────────────
          A card per person, not the table scrolled sideways. The need sits
          UNDER the name with the same marine edge it has in the table row, because
          on a phone a truncated need in a column somebody has to scroll to is a
          need nobody reads. Attended becomes a labelled 44px row: the whole row
          is the target, which is the only thing on this screen small enough to
          need saying (§61). */}
      <div className="mt-4 lg:hidden print:hidden">
        {rows.length === 0 ? (
          <p className="py-6 text-ui-sm text-foreground-subtle">Nobody here.</p>
        ) : (
          rows.map((a) => (
            <div key={a.id} className="border-t border-border py-3">
              <div className="flex items-baseline justify-between gap-3">
                <span className={`min-w-0 text-ui ${a.cancelledAt ? "text-foreground-subtle line-through" : ""}`}>
                  {personHref(a.memberId) ? (
                    <Link to={personHref(a.memberId)!} className="text-primary no-underline">
                      {a.name}
                    </Link>
                  ) : (
                    a.name
                  )}
                </span>
                <span className="mono shrink-0 text-ui-xs">{money(a.pricePennies)}</span>
              </div>
              <div className="kicker mt-0.5">
                {a.ticketType ?? "—"} · booked {shortDate(a.bookedAt)}
              </div>
              {rateFor(a) && <div className="mt-0.5 text-ui-xs text-foreground-subtle">{rateFor(a)}</div>}
              {a.accessNeeds && <div className="mt-2 border-l-2 border-primary pl-2.5 text-ui-sm leading-[1.45]">{a.accessNeeds}</div>}
              {a.dietary && <div className="mt-2 border-l-2 border-border pl-2.5 text-ui-sm leading-[1.45]">Dietary: {a.dietary}</div>}
              {a.cancelledAt ? (
                <div className="mt-2">
                  <span className="tag">Cancelled</span>
                </div>
              ) : (
                <>
                  <label className="mt-1 flex min-h-11 items-center gap-2.5 text-ui-sm text-foreground-muted">
                    <input type="checkbox" checked={pending[a.id] ?? a.attended} onChange={(e) => void mark(a.id, e.target.checked)} aria-label={`${a.name} attended`} />
                    Attended
                    {a.zoomSeen && <span className="tag">Seen on Zoom</span>}
                  </label>
                  {!ev.past && !ev.cancelled && confirmId !== a.id && (
                    <button
                      type="button"
                      className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2"
                      onClick={() => {
                        setConfirmId(a.id);
                        setCancelReason("");
                      }}
                    >
                      Cancel this booking
                    </button>
                  )}
                  {confirmId === a.id && (
                    <div className="mt-1 rounded border border-border bg-recessed p-2.5">
                      <p className="text-ui-xs text-foreground-muted">{CANCEL_CONSEQUENCE}</p>
                      <input
                        className={`${inputRowCls} mt-2 text-ui-xs`}
                        placeholder="Reason"
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                        aria-label="Cancellation reason"
                      />
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button type="button" className="btn btn-primary min-h-11 px-3 text-ui-xs" disabled={cancelBusy} onClick={() => void cancelBooking(a.id)}>
                          {cancelBusy ? "Cancelling…" : "Cancel, refund + email"}
                        </button>
                        <button type="button" className="btn btn-ghost min-h-11 px-3 text-ui-xs" onClick={() => setConfirmId(null)}>
                          Keep it
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          ))
        )}
      </div>

      {/* The table, from `lg` up — and on paper at every width, which is what
          the print list is.

          🛑 `lg`, NOT `sm`: the rule (§91, standing rule 12) is cards BELOW LG,
          and a table between 640 and 1023px is a 720px table in a sideways
          scroller, the one thing the rule exists to stop. */}
      <div className="mt-4 hidden overflow-x-auto lg:block print:block">
        <div className={`${COLS} min-w-[720px] print:min-w-0`}>
          <div className={`${ROW} border-b border-border px-1 pb-1.5 print:hidden`}>
            {["Person", "Ticket", "Paid", "Booked", ev.catered ? "Access and dietary" : "Access needs", "Attended"].map((h, i) => (
              <span key={h + i} className={`col-head ${i === 2 ? "text-right" : ""}`}>
                {h}
              </span>
            ))}
          </div>
          {rows.length === 0 ? (
            <p className="col-span-full py-6 text-ui-sm text-foreground-subtle">Nobody here.</p>
          ) : (
            rows.map((a) => (
              <div key={a.id} className={`${ROW} border-b border-border`}>
              <div className={`${ROW} items-center px-1 py-2.5 text-ui-sm`}>
                <span className={`min-w-0 truncate ${a.cancelledAt ? "text-foreground-subtle line-through" : ""}`}>
                  {personHref(a.memberId) ? (
                    <Link to={personHref(a.memberId)!} className="text-primary no-underline hover:underline">
                      {a.name}
                    </Link>
                  ) : (
                    a.name
                  )}
                  {a.email && <span className="ml-2 text-ui-xs text-foreground-subtle">{a.email}</span>}
                </span>
                <span className="min-w-0 text-ui-xs text-foreground-muted">
                  <span className="block break-words">{a.ticketType ?? "—"}</span>
                  {rateFor(a) && <span className="block text-foreground-subtle">{rateFor(a)}</span>}
                </span>
                <span className="mono text-right text-ui-xs">{money(a.pricePennies)}</span>
                <span className="mono text-ui-xs text-foreground-subtle">{shortDate(a.bookedAt)}</span>
                {/* THE NEED ITSELF, in the row — never a flag reading "has
                    access needs", which sends staff back to the record to find
                    out what they are, and is how a need gets skipped.

                    🛑 IT WRAPS, it does not truncate (§94). A half-shown need is
                    the same failure as a summarised one, and a `title` is not a
                    fix: it is invisible to a touch screen and to anybody reading
                    the printed list. An attendee with nothing recorded gets an
                    EMPTY CELL rather than a dash — the column heading is what
                    makes an empty cell mean "none recorded", and a dash reads
                    like a value somebody entered. */}
                <span className="min-w-0 text-ui-xs">
                  {a.accessNeeds && <span className="block border-l-2 border-primary pl-2 leading-[1.35]">{a.accessNeeds}</span>}
                  {/* Dietary under the need, with a plain edge: a meal is not
                      an access need, and the two must not read as one. */}
                  {a.dietary && <span className={`block border-l-2 border-border pl-2 leading-[1.35] ${a.accessNeeds ? "mt-1" : ""}`}>Dietary: {a.dietary}</span>}
                </span>
                <span className="justify-self-end whitespace-nowrap">
                  {a.cancelledAt ? (
                    <span className="tag" title={a.cancellationReason ?? undefined}>Cancelled</span>
                  ) : (
                    <span className="flex items-center gap-3">
                      <label className="flex items-center gap-2 text-ui-xs text-foreground-muted">
                        <input type="checkbox" checked={pending[a.id] ?? a.attended} onChange={(e) => void mark(a.id, e.target.checked)} aria-label={`${a.name} attended`} />
                        <span>Attended</span>
                        {a.zoomSeen && <span className="tag">Seen on Zoom</span>}
                      </label>
                      {!ev.past && !ev.cancelled && (
                        <button
                          type="button"
                          className="text-ui-xs text-primary underline-offset-2 hover:underline print:hidden"
                          onClick={() => {
                            setConfirmId(a.id);
                            setCancelReason("");
                          }}
                        >
                          Cancel
                        </button>
                      )}
                    </span>
                  )}
                </span>
              </div>
              {/* THE CONFIRM LINE, under the row it acts on. Cancelling refunds
                  what they paid, revokes their personal joining link and emails
                  them, so it is two steps and the reason travels with it. */}
              {confirmId === a.id && (
                <div className="col-span-full flex flex-wrap items-center gap-2 bg-recessed px-3 py-2.5 print:hidden">
                  <span className="basis-full text-ui-xs text-foreground-muted">{CANCEL_CONSEQUENCE}</span>
                  <input
                    className={`${inputRowCls} min-w-0 flex-1 text-ui-xs`}
                    placeholder="Reason"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    aria-label="Cancellation reason"
                  />
                  <button type="button" className="btn btn-primary px-3 py-1 text-ui-xs" disabled={cancelBusy} onClick={() => void cancelBooking(a.id)}>
                    {cancelBusy ? "Cancelling…" : "Cancel, refund + email them"}
                  </button>
                  <button type="button" className="btn btn-ghost px-3 py-1 text-ui-xs" onClick={() => setConfirmId(null)}>
                    Keep it
                  </button>
                </div>
              )}
              </div>
            ))
          )}
        </div>
      </div>
      {notice && (
        <p role="status" className={`mt-2 text-ui-xs ${notice.includes("FAILED") ? "font-medium text-danger" : "text-foreground-muted"}`}>
          {notice}
        </p>
      )}

      {/* UNDER THE ROWS, AND IT IS THE ONLY ROUTE (§147): where two routes do one
          job, keep the one that leaves nothing behind (§144).

          🛑 IT OPENS A DIALOG, NEVER A BARE LINK (§125). The file is fourteen
          people's names, emails and access needs, and the Activity line naming
          who took them is written by the same request that builds the bytes —
          see src/admin/download.ts. The phone gets it too: this row is not
          breakpoint-gated, which is what §147 asked for. */}
      <div className="mt-3 flex flex-wrap items-center gap-2 print:hidden">
        <span className="mono text-ui-xs text-foreground-subtle">
          SHOWING {rows.length} OF {c.booked}
        </span>
        {/* The two acts travel together, so at 390px they wrap as a pair at the
            right edge. Staff cannot put somebody in a place from here: a
            booking is made on the event's own page. */}
        <span className="ml-auto flex items-center gap-2">
          {/* 🛑 ONE PRINT BUTTON. It prints the list on screen: the chip has
              already filtered the rows and the print caption names the filter.
              With Access needs on it is the access list for whoever sets out the
              room (a caretaker, a venue, somebody putting out chairs), so it says
              so. 🛑 No "Email the venue" beside it (§95): there is no venue contact
              in the data model and a send leaves no record of what went where. The
              reasoning is in services/event-attendees.ts. */}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => window.print()}>
            {chip === "access" ? "Print the access list" : "Print list"}
          </button>
          <button ref={exportBtn} type="button" className="btn btn-ghost btn-sm" onClick={() => setExportOpen(true)}>
            Export CSV…
          </button>
        </span>
      </div>

      {ev.catered && <CateringPanel eventId={id} slug={ev.slug} asksDietary={ev.asksDietary} past={ev.past} />}

      {certOpen && <IssueCertificates eventId={id} list={data} onClose={() => setCertOpen(false)} onDone={() => void load()} returnFocusRef={certBtn} />}
      {exportOpen && (
        <ExportAttendeesDialog
          eventId={id}
          slug={ev.slug}
          // The FILE's row count, not the screen's: every booked place including
          // the cancelled ones, which is what the export holds.
          rows={data.rows.length}
          cancelled={c.cancelled}
          onClose={() => setExportOpen(false)}
          returnFocusRef={exportBtn}
        />
      )}
    </div>
  );
}

/**
 * ISSUE THE CERTIFICATES (§17, §21). It belongs here because its inputs are
 * the event and who attended it, which is exactly what this list holds.
 *
 * Everyone marked attended, minus everyone who already has one. A certificate is
 * per person, not per seat, and each place is its own person's; somebody who
 * cannot sign in is sent a link to theirs (services/cpd-certificates.ts). A
 * place with nobody on it certificates nobody (`certificatePool`,
 * lib/event-attendance.ts).
 */
function IssueCertificates({
  eventId,
  list,
  onClose,
  onDone,
  returnFocusRef,
}: {
  eventId: string;
  list: AttendeeList;
  onClose: () => void;
  onDone: () => void;
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const [hours, setHours] = useState(String(list.event.cpdHours ?? ""));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const hoursRef = useRef<HTMLInputElement>(null);
  // §76: which of these people will get a certificate in a DIFFERENT name from
  // the one on screen. Read from the certificate service rather than derived
  // here — it owns what the document prints, and two places deciding that is
  // how the answer drifts.
  const [certNames, setCertNames] = useState<Record<string, string>>({});
  // Held until the certificate service has said what each name prints as.
  const [ctx, setCtx] = useState<"loading" | "ready" | "error">("loading");
  // A programme person's tick, as just changed here (saved as it is made).
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  useEffect(() => {
    let live = true;
    fetch(`/api/events/${eventId}/cpd-certificates`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { recipients?: CertRecipient[] } | null) => {
        if (!live) return;
        if (!d?.recipients) {
          setCtx("error");
          return;
        }
        setCtx("ready");
        // Only where the two DIFFER. Printing "prints as Joan Bardwell" beside
        // Joan Bardwell is noise on every row, and noise on every row is how the
        // one row that matters stops being read.
        setCertNames(
          Object.fromEntries(
            d.recipients.filter((r) => r.printsLegalName === true && r.certificateName).map((r) => [r.memberId, r.certificateName!]),
          ),
        );
      })
      .catch(() => {
        if (live) setCtx("error");
      });
    return () => {
      live = false;
    };
  }, [eventId]);

  // Dedupe by person: a member holding two seats gets one certificate.
  const { due, uncertifiable: guestsAttended } = useMemo(() => certificatePool(list.rows), [list.rows]);

  const dueIds = new Set(due.map((d) => d.memberId));
  const roleOf = new Map(list.programme.map((p) => [p.memberId, p.role]));
  // Hosts and speakers with no place of their own to be ticked on.
  const extra = list.programme.filter((p) => !p.certificateIssued && !dueIds.has(p.memberId));
  const ticked = (p: { memberId: string; attended: boolean }) => ticks[p.memberId] ?? p.attended;
  const chosen = [...due.map((d) => d.memberId as string), ...extra.filter(ticked).map((p) => p.memberId)];

  const tick = async (memberId: string, attended: boolean) => {
    setTicks((t) => ({ ...t, [memberId]: attended }));
    const r = await fetch(`/api/events/${eventId}/attendees`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ memberId, attended }) }).catch(() => null);
    if (!r?.ok) {
      setTicks((t) => ({ ...t, [memberId]: !attended }));
      setMsg("Couldn’t save that.");
    }
  };

  const issue = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/events/${eventId}/cpd-certificates`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ memberIds: chosen, hours: Number(hours) }),
      });
      const d = (await r.json()) as { error?: string; sent?: number };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setMsg(`Issued ${d.sent ?? 0}.`);
      onDone();
      setTicks({});
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Couldn’t issue those.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Issue CPD certificates"
      consequence={`${chosen.length} attended and don’t have one yet.`}
      size="inventory"
      initialFocusRef={hoursRef}
      returnFocusRef={returnFocusRef}
      actions={
        <>
          <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" disabled={busy || ctx !== "ready" || chosen.length === 0 || !(Number(hours) > 0)} onClick={() => void issue()}>
            {busy ? "Issuing…" : `Issue ${chosen.length}`}
          </button>
          <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={onClose}>
            Not yet
          </button>
        </>
      }
    >
      <label className={`${lbl} block`} htmlFor="cert-hours">
        CPD hours
      </label>
      <input
        id="cert-hours"
        ref={hoursRef}
        type="number"
        min={0}
        step={0.5}
        value={hours}
        onChange={(e) => setHours(e.target.value)}
        className={`${inputCls} mt-1 w-24`}
      />
      <ul className="mt-4 max-h-64 divide-y divide-border overflow-y-auto">
        {due.map((a) => (
          <li key={a.id} className="py-1.5 text-ui-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked disabled aria-label={`${a.name} attended`} />
              <span>
            {a.name}
            {a.memberId && roleOf.has(a.memberId) && <span className="ml-2 text-ui-xs text-foreground-muted">{roleOf.get(a.memberId)}</span>}
            {/* BEFORE issuing, not after (§76). A member discovering an old name
                on a PDF that has already been sent is exactly the harm the two
                name fields exist to prevent, and a warning after the fact is
                worth nothing. */}
            {a.memberId && certNames[a.memberId] && (
              <span className="ml-2 text-ui-xs text-foreground-muted">prints as {certNames[a.memberId]}</span>
            )}
              </span>
            </label>
          </li>
        ))}
        {extra.map((p) => (
          <li key={p.memberId} className="py-1.5 text-ui-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={ticked(p)} disabled={p.byTicket} onChange={(e) => void tick(p.memberId, e.target.checked)} aria-label={`${p.name} attended`} />
              <span>
                {p.name}
                <span className="ml-2 text-ui-xs text-foreground-muted">{p.role}</span>
                {certNames[p.memberId] && <span className="ml-2 text-ui-xs text-foreground-muted">prints as {certNames[p.memberId]}</span>}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {/* The exclusions that change what the reader does next, and nothing else. */}
      {guestsAttended > 0 && (
        <p className="mt-3 text-ui-xs text-foreground-subtle">
          {guestsAttended} attended without a record and can’t be certificated.
        </p>
      )}
      {ctx === "error" && <p className="mt-3 text-ui-xs text-foreground-muted">Couldn’t load the certificate names. Close this and try again.</p>}
      {msg && <p className="mt-3 text-ui-xs text-foreground-muted">{msg}</p>}
    </Dialog>
  );
}
