import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { audienceLabel } from "../lib/audience-label";
import { can, type Who } from "../lib/capabilities";
import { REMINDER_OFFSETS, reminderSendAt } from "../lib/event-reminders";
import { fullDateTime } from "../lib/format";
import { canOpenSystemEmail, systemEmailPath } from "../lib/system-email-templates";
import { Dialog } from "./Dialog";
import { RecField, RecSection } from "./record/parts";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import { inputRowCls } from "./field-styles";

/** What a reminder actually SAYS — the template each of these two sections
 *  sends, on that system email's own page.
 *
 *  🛑 ONE PER SECTION, NOT ONE PER ROW. Every "remind people to book" row sends
 *  `event-reminder`, whatever its audience or offset, so a link on each row
 *  would be the same address printed five times — which on a list of rows reads
 *  as five different destinations. The rows differ in who and when; the wording
 *  is a fact about the section.
 *
 *  🛑 DRAWN ONLY FOR SOMEBODY THE PAGE WILL NOT REFUSE. A template's page is
 *  superadmin's, so an Events admin or a Conference organiser following it
 *  would land on a refusal. */
function WordingLink({ templateKey, roles }: { templateKey: string; roles: Who }) {
  if (!canOpenSystemEmail(roles)) return null;
  return (
    <Link to={systemEmailPath(templateKey)} className="mono text-ui-xs text-primary no-underline underline-offset-2 hover:underline">
      Wording
    </Link>
  );
}

// Automated "remind people to book" reminders for an event: repeatable "who
// (audience) + when (offset)" rows. The what is a templated system email; the
// audience is a saved view (pick only — no creating new ones here, and
// no blanket "all"). Each row persists IMMEDIATELY against the event's id when
// added: there is no Save to wait for. A sent reminder is
// a historical fact: it's shown locked (its who/when can't change), it just
// records that it fired.
//
// 🛑 ONLY A ROLE WITH THE EMAILS SECTION CHOOSES AN AUDIENCE
// (services/event-reminders.ts). For an Events admin or a Conference
// organiser there is no Add, no picker and no audience list fetched, and the
// section is drawn only when the event already has a reminder to book: they
// see what their event will send, and may remove it.
type Reminder = {
  id: string;
  offsetDays: number;
  offsetLabel: string;
  audienceLabel: string;
  sendAt: string;
  sentAt: string | null;
  recipientCount: number;
  status: "scheduled" | "sent" | "past" | "paused";
};
type Audience = { key: string; kind: "view"; name: string; scope: string; count: number };
type Attend = { enabled: boolean; status: "off" | "scheduled" | "past" | "sent"; sendAt: string | null; sentAt: string | null; recipientCount: number; bookedCount: number; locked: boolean };

const STATUS_TAG: Record<Reminder["status"], { label: string; cls: string }> = {
  scheduled: { label: "Scheduled", cls: "" },
  sent: { label: "Sent", cls: "" },
  past: { label: "Missed", cls: "tag-warn" },
  paused: { label: "Paused — event full", cls: "tag-warn" },
};

const recip = (n: number) => `${n} recipient${n === 1 ? "" : "s"}`;

/** The mono sub-line describing a reminder's timing/outcome. */
function timingLine(r: Reminder): string {
  if (r.status === "sent") return `Fired ${fullDateTime(new Date(r.sentAt ?? r.sendAt))} · ${recip(r.recipientCount)}`;
  if (r.status === "past") return `Missed — ${fullDateTime(new Date(r.sendAt))} passed before it could send`;
  if (r.status === "paused") return "Won't send while the event is full";
  return `Sends ${fullDateTime(new Date(r.sendAt))}`;
}

/** The mono sub-line for the attend-reminder toggle. */
function attendLine(a: Attend): string {
  if (a.status === "sent") return `Sent ${fullDateTime(new Date(a.sentAt ?? a.sendAt ?? ""))} · ${recip(a.recipientCount)}`;
  // 🛑 "Off", never a sentence telling somebody the control's own consequence
  // (§113). The switch is off and the label says what it does when it is on.
  if (!a.enabled) return "Off";
  const when = a.sendAt ? fullDateTime(new Date(a.sendAt)) : "once the date is set";
  if (a.status === "past") return `${when} has already passed — it won’t send`;
  return `Will send ${when} · ${a.bookedCount} booked`;
}

// Almost every reminder should go to active members; anything broader (everyone,
// former members) is a footgun. So this is the default, pre-selected audience, and
// picking another takes a deliberate "Change".
const DEFAULT_AUDIENCE_NAME = "Active members";

export function EventReminders({ eventId, online, roles }: {
  eventId: string;
  /** Who is looking: the "Wording" links are drawn only for a role that can
   *  open them, and Add and the audience picker only for one that may choose
   *  an audience. */
  roles: Who;
  /** Whether the event is attended online. The attend reminder carries the
   *  joining link for those and the venue address for the rest, and this
   *  component has no other way to know which — the reminder API returns the
   *  schedule, not the event. Passed rather than fetched a second time. */
  online: boolean;
}) {
  const [reminders, setReminders] = useState<Reminder[] | null>(null);
  const [eventStartsAt, setEventStartsAt] = useState<string | null>(null);
  const [attend, setAttend] = useState<Attend | null>(null);
  const [audiences, setAudiences] = useState<Audience[]>([]);
  const [audienceKey, setAudienceKey] = useState("");
  const [offsetDays, setOffsetDays] = useState(REMINDER_OFFSETS[0]!.days);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The add form's own error. Separate from `error` because they surface in
  // different places: one inside the dialog beside the fields that caused it,
  // one on the tab under the list.
  const [addError, setAddError] = useState<string | null>(null);
  const [chooseAudience, setChooseAudience] = useState(false);
  const [audiencesReady, setAudiencesReady] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  // The same question `addEventReminder` asks, of the same table.
  const choosesAudience = can(roles, "emails", "edit");

  // 🛑 BOTH FALLBACKS RENDERED AS FACTS. An empty `reminders` is the tab's "None"
  // empty state, so a failure shown as empty says this event has no reminders
  // configured, which is the question the tab exists to answer; an empty
  // `audiences` leaves the Add dialog's Who select with nothing in it and Add
  // disabled, with no reason.
  const [listError, setListError] = useState<string | null>(null);
  const [audiencesError, setAudiencesError] = useState<string | null>(null);
  const loadReminders = () =>
    loadJson<{ reminders?: Reminder[]; eventStartsAt?: string | null; attend?: Attend }>("the reminders", `/api/events/${eventId}/reminders`)
      .then((d) => {
        setReminders(d.reminders ?? []);
        setEventStartsAt(d.eventStartsAt ?? null);
        if (d.attend) setAttend(d.attend);
        setListError(null);
      })
      .catch((e: unknown) => setListError(loadMessage(e)));

  useEffect(() => {
    void loadReminders();
    if (!choosesAudience) return;
    loadJson<{ audiences?: Audience[] }>("the audiences", `/api/events/reminder-audiences`)
      .then((d) => {
        const auds = d.audiences ?? [];
        setAudiences(auds);
        const active = auds.find((a) => a.kind === "view" && a.name === DEFAULT_AUDIENCE_NAME);
        if (active) setAudienceKey((k) => k || active.key); // pre-select the safe default
      })
      .catch((e: unknown) => setAudiencesError(loadMessage(e)))
      // Only decide collapsed-vs-expanded once the audiences (and thus the default)
      // have loaded — otherwise the control renders expanded then collapses under
      // the user when the default arrives.
      .finally(() => setAudiencesReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, choosesAudience]);

  const add = async () => {
    if (!audienceKey || busy) return;
    setBusy(true);
    setAddError(null);
    try {
      const r = await fetch(`/api/events/${eventId}/reminders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ audienceKey, offsetDays }) });
      const d = (await r.json()) as { id?: string; error?: string };
      if (!r.ok || !d.id) throw new Error(d.error ?? `HTTP ${r.status}`);
      // Reset to the safe default + re-collapse, ready for the next add.
      const active = audiences.find((a) => a.kind === "view" && a.name === DEFAULT_AUDIENCE_NAME);
      setAudienceKey(active?.key ?? "");
      setChooseAudience(false);
      setAddOpen(false);
      await loadReminders();
    } catch (e) {
      setAddError(e instanceof Error ? e.message : "Couldn’t add the reminder.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetch(`/api/events/${eventId}/reminders/${id}`, { method: "DELETE" });
      await loadReminders();
    } finally {
      setBusy(false);
    }
  };

  const toggleAttend = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/events/${eventId}/attend-reminder`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) });
      const d = (await r.json()) as Attend & { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setAttend(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t update the attendee reminder.");
    } finally {
      setBusy(false);
    }
  };

  // Live preview of the moment the chosen offset resolves to, so the organiser
  // sees the actual date/time (and a warning if it's already in the past).
  const previewSendAt = eventStartsAt ? reminderSendAt(new Date(eventStartsAt), offsetDays) : null;
  const previewPast = previewSendAt ? previewSendAt.getTime() < Date.now() : false;
  // Active members first in the expanded picker (the safe default sits at the top).
  const views = audiences
    .filter((a) => a.kind === "view")
    .sort((a, b) => (a.name === DEFAULT_AUDIENCE_NAME ? -1 : b.name === DEFAULT_AUDIENCE_NAME ? 1 : 0));
  const selectedAud = audiences.find((a) => a.key === audienceKey) ?? null;
  // For somebody who cannot add one, the section is the event's reminders to
  // book or nothing: an empty list they can do nothing about is not drawn.
  const showBook = choosesAudience || (reminders?.length ?? 0) > 0;

  return (
    <div>
      {/* No explainer sentences here (§113): what a reminder is, what it
          contains and when it does not send are the interface describing itself.

          🛑 THE TAB'S JOB IS THE LIST. Adding is a dialog behind `+ Add a
          reminder…`, not a form open under the list for the rarest act on the
          tab: the member record's Send-a-message pattern (§139). */}
      {showBook && (
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <div className="min-w-0 flex-1">
            <RecSection count={reminders?.length}>Reminders to book</RecSection>
          </div>
          <WordingLink templateKey="event-reminder" roles={roles} />
        </div>
      )}
      <div className="space-y-4">
        {/* Configured reminders — one card each, separated. */}
        {/* Beside the cards as well as in place of them: `loadReminders` runs
            again after every add, send-now and delete, and a silent failure
            there leaves the pre-write cards standing as the result. Drawn
            whether or not the section is: the attendee reminder below comes
            from the same request. */}
        <LoadError message={listError} />
        {!showBook ? null : reminders === null ? (
          listError ? null : (
            <p className="text-ui-xs text-foreground-subtle">Loading…</p>
          )
        ) : reminders.length === 0 ? (
          // §113: every empty state says None, not directions to a control
          // already on the screen.
          <p className="rounded border border-dashed border-border bg-recessed px-3 py-4 text-ui-xs text-foreground-subtle">None</p>
        ) : (
          <ul className="space-y-2">
            {reminders.map((r) => {
              const tag = STATUS_TAG[r.status];
              const locked = r.status === "sent";
              return (
                <li key={r.id} className="flex items-start gap-3 rounded border border-border bg-recessed px-3 py-2.5 text-ui-sm">
                  <span className="flex-1">
                    <span className="font-medium text-foreground">{r.audienceLabel}</span>
                    <span className="text-foreground-muted"> · {r.offsetLabel}</span>
                    <span className="mono mt-0.5 block text-ui-xs text-foreground-subtle">{timingLine(r)}</span>
                  </span>
                  <span className={`tag ${tag.cls}`}>{tag.label}</span>
                  {locked ? (
                    <span className="kicker">
                      Locked
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="text-foreground-subtle hover:text-primary disabled:opacity-50"
                      disabled={busy}
                      onClick={() => void remove(r.id)}
                      aria-label={`Remove the ${r.offsetLabel} reminder to ${r.audienceLabel}`}
                    >
                      ×
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {choosesAudience && (
          <button
            ref={addBtnRef}
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setAddError(null);
              setAddOpen(true);
            }}
          >
            + Add a reminder…
          </button>
        )}

        {/* Remind ATTENDEES — a separate, transactional toggle (not a book row).
            Named as the pair to the section above it: "reminders to book" and
            "reminders for attendees" are the two things this event sends, and a
            name like "Reminder to attend" reads as a third kind. */}
        {attend && (
          <div className={showBook ? "border-t border-border pt-4" : undefined}>
            <div className="flex items-baseline justify-between gap-3">
              <div className="min-w-0 flex-1">
                <RecSection>Reminders for attendees</RecSection>
              </div>
              <WordingLink templateKey="event-attend-reminder" roles={roles} />
            </div>
            <label className="mt-2 flex items-start gap-2.5 rounded border border-border bg-recessed p-3">
              <input type="checkbox" className="mt-0.5" checked={attend.enabled} disabled={busy || attend.locked} onChange={(e) => void toggleAttend(e.target.checked)} aria-label="Remind booked attendees 24 hours before" />
              <span className="flex-1 text-ui-sm">
                <span className="font-medium text-foreground">Email everyone who’s booked, 24 hours before</span>
                <span className="mono mt-0.5 block text-ui-xs text-foreground-subtle">{attendLine(attend)}</span>
              </span>
              {attend.locked && <span className="tag">Sent</span>}
            </label>
            {/* WHAT IT CARRIES IS A FIELD, NOT A SENTENCE UNDER THE SWITCH:
                "Carries · The venue address" (or the joining link). What an email
                CONTAINS is a mechanism the screen cannot show (§113), so it is
                stated, as a fact about the reminder rather than as a caption
                explaining the control above it. */}
            <RecField label="Carries">{online ? "The joining link" : "The venue address"}</RecField>
          </div>
        )}
        {error && <p className="text-ui-xs text-danger">{error}</p>}
      </div>

      <Dialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add a reminder"
        /* 🛑 One of the five sentences §113 keeps project-wide: it states the
           mechanism no screen can show, that the audience that sends is
           silently smaller than the one chosen. */
        consequence="People who have booked are skipped."
        returnFocusRef={addBtnRef}
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !audienceKey} onClick={() => void add()}>
              {busy ? "Adding…" : "Add reminder"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAddOpen(false)}>
              Don’t add it
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {audiencesError ? (
            <div className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Who
              <LoadError message={audiencesError} className="py-1.5 text-ui-sm text-danger" />
            </div>
          ) : !audiencesReady ? (
            <div className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Who
              <span className="py-1.5 text-ui-sm text-foreground-subtle">Loading…</span>
            </div>
          ) : !chooseAudience && selectedAud ? (
            <div className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Who
              <span className="flex items-center gap-2 py-1.5 text-ui-sm">
                <span className="font-medium text-foreground">
                  {audienceLabel(selectedAud)}
                </span>
                <button type="button" className="text-ui-xs text-foreground-subtle underline hover:text-primary" onClick={() => setChooseAudience(true)} aria-label="Change audience">
                  Change
                </button>
              </span>
            </div>
          ) : (
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Who
              <select className={`${inputRowCls} w-auto text-ui-sm`} value={audienceKey} onChange={(e) => setAudienceKey(e.target.value)} aria-label="Reminder audience">
                <option value="" disabled>
                  Choose an audience…
                </option>
                {views.length > 0 && (
                  <optgroup label="Saved views">
                    {views.map((a) => (
                      <option key={a.key} value={a.key}>
                        {audienceLabel(a)}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
          )}
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            When
            <select className={`${inputRowCls} w-auto text-ui-sm`} value={offsetDays} onChange={(e) => setOffsetDays(Number(e.target.value))} aria-label="Reminder timing">
              {REMINDER_OFFSETS.map((o) => (
                <option key={o.days} value={o.days}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {/* 🛑 THE PAST-DATE WARNING STAYS. An offset that resolves to a moment
              already gone produces a reminder that never sends, and this line is
              the only place anybody finds out before adding it. */}
          {previewSendAt && (
            <p className={`mono text-ui-xs ${previewPast ? "text-primary" : "text-foreground-subtle"}`}>
              {previewPast ? `⚠ ${fullDateTime(previewSendAt)} has already passed — this reminder won’t send.` : `→ will send ${fullDateTime(previewSendAt)}`}
            </p>
          )}
          {addError && <p role="alert" className="text-ui-xs text-danger">{addError}</p>}
        </div>
      </Dialog>
    </div>
  );
}
