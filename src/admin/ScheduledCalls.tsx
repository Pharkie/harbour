import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { api } from "./apiFetch";
import { Dialog } from "./Dialog";
import { Trash } from "./icons";
import { LoadError } from "./useLoad";
import type { ConferenceCallHold } from "../lib/conference-calls";
import { CALL_OFFSETS, callOffsetLabel, templateOf, type CallStatus, type CallTemplate } from "../lib/scheduled-emails";
import { systemEmailPath } from "../lib/system-email-templates";
import { longDate } from "../lib/format";

// THE EMAILS A PARENT SENDS BEFORE ITS CLOSING DAY: an issue's calls for
// contributions (IssueCalls) and a conference's calls for proposals
// (event/ConferenceCalls). The same rows on both (Email 1, Email 2…, an email,
// a timing, a state, a bin) and the same Add and Edit dialogs.
//
// 🛑 THE DATE IS THE HEADLINE, the offset second. Somebody deciding whether to
// let six hundred emails go out thinks "the 8th of July"; the offset is what
// they change if the date is wrong.

type TemplateId = CallTemplate["id"];

/** A row as `listCalls` (services/scheduled-emails.ts) sends it. */
export type CallRow = {
  id: string;
  template: TemplateId;
  templateLabel: string;
  offsetDays: number;
  audienceLabel: string;
  sendAt: string;
  sendAtDate: string;
  dateSetByHand: boolean;
  sentAt: string | null;
  recipientCount: number;
  status: CallStatus;
  hold: ConferenceCallHold | null;
  willSendAt: string | null;
  scheduledByName: string;
  campaignId: string | null;
};

/** What one parent's screen says that the other's does not. */
export type CallKind = {
  templates: CallTemplate[];
  statusLabel: Partial<Record<CallStatus, string>>;
  /** Completes "12 weeks before …". */
  closes: string;
  /** "598 people", "612 members". */
  reach: (n: number) => string;
  /** The scheduled line names the audience picked, after the number. */
  namesAudience?: boolean;
  blocked: (scheduledBy: string) => string;
  /** In place of the list while there is no closing day. */
  unanchored?: string;
  /** Recessed cards, as on an event's Emails tab, rather than one bordered list. */
  cards?: boolean;
};

const LIST = { size: "text-ui-sm", box: "", ul: "overflow-hidden rounded border border-border", li: "border-b border-border last:border-0", quiet: "", add: "px-3 py-1.5 text-ui-xs" };
// The quiet tags sit on the surface colour: in the recessed fill a tag reads as loose text.
const CARDS = { size: "text-ui-xs", box: " bg-recessed", ul: "space-y-2", li: "rounded border border-border bg-recessed", quiet: "bg-surface", add: "btn-sm" };

/** Warn where somebody has to do something, and nowhere else. A skipped one
 *  needs nothing, because a later email goes in its place. */
const WARN = new Set<CallStatus>(["past", "blocked", "held", "unscheduled"]);

const fullDate = (iso: string) => longDate(new Date(iso));

/** What each hold on a conference's call waits for. */
const HOLD_LINE: Record<ConferenceCallHold, (date: string) => string> = {
  cancelled: () => "The event is cancelled, so it will not send.",
  unpublished: (date) => `Due ${date}. Sends once the event is published.`,
  "no-questions": (date) => `Due ${date}. Sends once the proposal form has a question.`,
};

/** The sub-line: what happens, and when. Every branch names a date, a size or
 *  a person.
 *
 *  🛑 THE SIZE IS PART OF THE SCHEDULED SENTENCE. A call goes to a whole
 *  audience on one date by design, and this line is where the person who
 *  scheduled it sees how many it reaches. */
function timingLine(c: CallRow, kind: CallKind): string {
  const reach = kind.reach(c.recipientCount);
  const sends = (iso: string) => `Sends ${fullDate(iso)} to ${kind.namesAudience ? `${reach} (${c.audienceLabel})` : reach}, in ${c.scheduledByName.replaceAll(" ", "\u00a0")}’s name`;
  switch (c.status) {
    case "sent":
      return `Sent ${fullDate(c.sentAt ?? c.sendAt)} to ${reach}`;
    case "past":
      return `${fullDate(c.sendAt)} passed before it could send`;
    case "blocked":
      return kind.blocked(c.scheduledByName);
    case "held":
      return HOLD_LINE[c.hold ?? "unpublished"](fullDate(c.sendAt));
    case "unscheduled":
      return "Its schedule was cancelled in Emails, so it will not send. Delete it and add it again to send it.";
    case "skipped":
      return `Due ${fullDate(c.sendAt)}. A later email goes in its place.`;
    case "late":
      // Its day passed unsent, and the next morning's run sends it.
      return `Due ${fullDate(c.sendAt)}. ${sends(c.willSendAt ?? c.sendAt)}`;
    default:
      return sends(c.sendAt);
  }
}

/** The list and whatever travels with it, from one GET. */
export function useCallsView<V extends { calls: CallRow[] }>(url: string, failed: string) {
  const [view, setView] = useState<V | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setView(await api<V>("GET", url));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : failed);
    }
  }, [url, failed]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { view, error, reload };
}

export function ScheduledCalls({
  kind,
  url,
  load,
  closeOn,
  canWrite,
  canAdd,
  seesWording,
  seesCampaign,
  who,
  addBody,
}: {
  kind: CallKind;
  /** The list's URL; a row is `${url}/${id}`. */
  url: string;
  load: ReturnType<typeof useCallsView>;
  /** "YYYY-MM-DD": the latest day an email can be moved to. */
  closeOn: string | null;
  canWrite: boolean;
  canAdd: boolean;
  seesWording: boolean;
  seesCampaign?: boolean;
  /** The Add dialog's Who. */
  who: ReactNode;
  /** What Add sends besides the timing and the email, or null while it cannot. */
  addBody: Record<string, string> | null;
}) {
  const look = kind.cards ? CARDS : LIST;
  const calls = load.view?.calls ?? null;
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<CallRow | null>(null);
  const [offsetDays, setOffsetDays] = useState(CALL_OFFSETS[2]!.days);
  // Edit works in DATES; Add in offsets, because a new row is placed relative
  // to the closing day and has no date of its own yet.
  const [sendAtDate, setSendAtDate] = useState("");
  const [template, setTemplate] = useState<TemplateId>("reminder");
  const [formError, setFormError] = useState<string | null>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);

  /** A write from an open dialog: it closes on success, and a refusal lands in it. */
  const write = async (method: "POST" | "PATCH", path: string, body: object, close: () => void, failed: string) => {
    setBusy(true);
    setFormError(null);
    try {
      await api(method, path, body);
      close();
      await load.reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : failed);
    } finally {
      setBusy(false);
    }
  };

  const add = () => write("POST", url, { offsetDays, ...addBody, template }, () => setAdding(false), "Couldn’t add that email.");
  const saveEdit = async () => {
    if (editing) await write("PATCH", `${url}/${editing.id}`, { sendAtDate, template }, () => setEditing(null), "Couldn’t save that change.");
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await api("DELETE", `${url}/${id}`);
      await load.reload();
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (c: CallRow) => {
    // It opens on the day the row already claims, computed or hand-set, so
    // "change 9 January to 12 January" is one edit and not a translation.
    setSendAtDate(c.sendAtDate);
    setTemplate(c.template);
    setFormError(null);
    setEditing(c);
  };

  const templateField = (
    <label className="flex flex-col gap-1.5">
      <span className="kicker">Email</span>
      <select className="field text-ui-sm" aria-label="Which email to send" value={template} onChange={(e) => setTemplate(e.target.value as TemplateId)}>
        {kind.templates.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
    </label>
  );
  const errorLine = formError && (
    <p role="alert" className="mt-2 text-ui-xs text-danger">
      {formError}
    </p>
  );

  return (
    <>
      <LoadError message={load.error} />
      {calls === null ? (
        load.error ? null : <p className={`${look.size} text-foreground-subtle`}>Loading…</p>
      ) : !closeOn || calls.length === 0 ? (
        // 🛑 NO CLOSING DAY, NO EMAILS, AND IT SAYS WHERE THE DAY IS SET. Drawn
        // rather than hidden: a section that appears only after a date is set
        // is a section nobody knows exists.
        <p className={`rounded border border-dashed border-border px-3 py-4 text-foreground-subtle ${look.size}${look.box}`}>{closeOn ? "None" : kind.unanchored}</p>
      ) : (
        <ul className={look.ul}>
          {calls.map((c, i) => (
            <li key={c.id} className={`flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between ${look.li}`}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm">
                  <span className="font-medium text-foreground">Email {i + 1}</span>
                  <span className="text-foreground">{c.templateLabel}</span>
                  {/* Gone once somebody has named the day: the row is not "12
                      weeks before" any more, and the date below is the truth. */}
                  {!c.dateSetByHand && <span className="text-foreground-subtle">· {callOffsetLabel(c.offsetDays)}{` ${kind.closes}`}</span>}
                  <span className={`tag ${WARN.has(c.status) ? "tag-warn" : look.quiet}`}>{kind.statusLabel[c.status]}</span>
                </div>
                <div className="mono mt-0.5 text-ui-xs text-foreground-subtle">{timingLine(c, kind)}</div>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {/* "Edit" opens the timing and which email. The words are the
                    template's, behind "Wording", and not the composer's: they
                    are poured from the template again when the email sends. */}
                {c.status === "sent" ? (
                  <>
                    {seesCampaign && c.campaignId && (
                      <a href={`/admin/emails/${c.campaignId}/edit`} className="text-ui-xs text-primary underline-offset-2 hover:underline">
                        View
                      </a>
                    )}
                    <span className="kicker">Locked</span>
                  </>
                ) : (
                  <>
                    {seesWording && (
                      <Link to={systemEmailPath(templateOf(kind.templates, c.template).systemEmailKey)} className="text-ui-xs text-primary no-underline underline-offset-2 hover:underline">
                        Wording
                      </Link>
                    )}
                    {canWrite && (
                      <>
                        {/* Not on a cancelled one: moving it would not bring it
                            back, and its line says what does. */}
                        {c.status !== "unscheduled" && (
                          <button type="button" className="text-ui-xs text-primary underline-offset-2 hover:underline" onClick={() => openEdit(c)}>
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          className="inline-flex min-h-11 min-w-11 items-center justify-center text-foreground-subtle hover:text-bad pointer-fine:min-h-0 pointer-fine:min-w-0"
                          disabled={busy}
                          onClick={() => void remove(c.id)}
                          aria-label={`Delete Email ${i + 1}`}
                        >
                          <Trash />
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {closeOn && canAdd && (
        <button
          ref={addBtnRef}
          type="button"
          className={`btn btn-ghost mt-2 ${look.add}`}
          onClick={() => {
            setFormError(null);
            setAdding(true);
          }}
        >
          + Add an email
        </button>
      )}

      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add an email"
        // What no screen can show: it sends itself, and in the reader's name.
        consequence="It sends on its own, in your name."
        returnFocusRef={addBtnRef}
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !addBody} onClick={() => void add()}>
              {busy ? "Scheduling…" : "Schedule it"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>
              Don’t schedule it
            </button>
          </>
        }
      >
        {templateField}
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="kicker">When</span>
          <select className="field text-ui-sm" aria-label={`How far before ${kind.closes}`} value={offsetDays} onChange={(e) => setOffsetDays(Number(e.target.value))}>
            {CALL_OFFSETS.map((o) => (
              <option key={o.days} value={o.days}>
                {`${o.label} ${kind.closes}`}
              </option>
            ))}
          </select>
        </label>
        {who}
        {errorLine}
      </Dialog>

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="Edit this email"
        consequence="Changing the date moves the send."
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !sendAtDate} onClick={() => void saveEdit()}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(null)}>
              Leave it as it is
            </button>
          </>
        }
      >
        {templateField}
        {/* 🛑 A DATE, NOT AN OFFSET. The offset is how the default was arrived
            at, not what is being chosen. Leaving the date as it opens keeps the
            row following the closing day; changing it pins the row to that day. */}
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="kicker">Date</span>
          <input
            type="date"
            className="field text-ui-sm"
            aria-label="The day this email goes"
            value={sendAtDate}
            max={closeOn ?? undefined}
            onChange={(e) => setSendAtDate(e.target.value)}
          />
        </label>
        {errorLine}
      </Dialog>
    </>
  );
}
