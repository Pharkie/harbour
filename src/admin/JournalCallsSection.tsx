import { useEffect, useState } from "react";

import { api } from "./apiFetch";
import { inputRowCls, lbl } from "./field-styles";
import { Trash } from "./icons";
import { SaveButton, useSaveFlash } from "./SaveButton";
import { JOURNAL_CALL_TEMPLATES, MAX_DEFAULT_CALLS, type JournalCallDefaults } from "../lib/journal-calls";
import { CALL_OFFSETS, SEND_AT_TIMES } from "../lib/scheduled-emails";

// WHAT A NEW ISSUE'S EMAILS START AS — Journal → Journal settings.
//
// 🛑 DEFAULTS ONLY, AND THEY ARE A LIST: an issue may want none, one or six,
// and two of them a fortnight apart may quite reasonably send the same email.
// So each row carries its own offset AND its own template. The timeline
// itself lives on each issue.
//
// 🛑 NO ON/OFF SWITCH. The list IS the setting: an empty list means a new
// issue schedules nothing. A toggle beside a list that can already be empty
// is a second way to say one thing, and the sort of control that hides the
// list when it is off and leaves somebody hunting for their dates.
//
// 🛑 AND NO CATEGORY. Which consent a send borrows is the member's decision, not
// the office's; the calls go under the journal's own email preference.
//
// 🛑 ITS OWN ENDPOINT AND ITS OWN SAVE: this is the one thing on this screen a
// JOURNAL admin may change, and the rest of the page goes through
// `/api/settings`, which is superadmin.
//
// 🛑 CHANGING ANYTHING HERE CHANGES NOTHING ALREADY SCHEDULED. An issue that has
// its emails keeps them; moving somebody's live send from a settings screen they
// were not looking at is action at a distance. The service says so too.
export function JournalCallsSection() {
  const [d, setD] = useState<JournalCallDefaults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { saved, flash } = useSaveFlash();

  useEffect(() => {
    api<{ defaults: JournalCallDefaults }>("GET", "/api/journal/call-defaults")
      .then((r) => setD(r.defaults))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load the defaults"));
  }, []);

  const save = async () => {
    if (!d) return;
    setSaving(true);
    setMsg(null);
    try {
      const r = await api<{ defaults: JournalCallDefaults }>("PUT", "/api/journal/call-defaults", { defaults: d });
      // Repaint from what was STORED: the service snaps an unknown offset back
      // to a real one, so the editor has to see the repair rather than a screen
      // still showing the value that was rejected.
      setD(r.defaults);
      setMsg("Saved.");
      flash();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  if (error) return <p className="text-ui text-danger">Couldn’t load the defaults: {error}</p>;
  if (d === null) return <p className="text-ui text-foreground-subtle">Loading…</p>;

  // 🛑 AN UPDATER, NOT A SPREAD OF `d`. Two edits in one React batch would both
  // spread the object this render closed over and the first would vanish with
  // nothing thrown (tests/unit/functional-state-updates.test.ts).
  const setCall = (i: number, patch: Partial<JournalCallDefaults["calls"][number]>) =>
    setD((c) => (c ? { ...c, calls: c.calls.map((row, j) => (j === i ? { ...row, ...patch } : row)) } : c));

  return (
    <>
      <div className="overflow-hidden rounded border border-border">
        {/* The column head IS the labelling, so it goes when the columns do —
            below sm each row stacks and grows its own words. Same rule as the
            ticket tier table. */}
        <div className="col-head hidden grid-cols-[auto_1.6fr_1.4fr_auto] gap-3 border-b border-border bg-recessed px-3 py-2 sm:grid">
          <span className="w-16">Order</span>
          <span>Email</span>
          <span>When</span>
          <span />
        </div>
        {d.calls.map((row, i) => (
          <div key={i} className="grid grid-cols-1 items-center gap-3 border-b border-border px-3 py-2 last:border-0 sm:grid-cols-[auto_1.6fr_1.4fr_auto]">
            {/* 🛑 NUMBERED. "Email 1, Email 2" is how the editor refers to them
                out loud, and it is the only stable handle on a row whose email
                and timing can both change. */}
            <span className="w-16 text-ui-sm font-medium text-foreground">Email {i + 1}</span>
            <label className="flex flex-col gap-1">
              <span className={`${lbl} sm:hidden`}>Email</span>
              {/* Named at every width: the word above is `sm:hidden`, and
                  display:none text is excluded from the accessible name. */}
              <select
                aria-label={`Which email Email ${i + 1} sends`}
                className={`${inputRowCls} w-auto text-ui-sm`}
                value={row.template}
                onChange={(e) => setCall(i, { template: e.target.value as JournalCallDefaults["calls"][number]["template"] })}
              >
                {JOURNAL_CALL_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className={`${lbl} sm:hidden`}>When</span>
              <select
                aria-label={`When Email ${i + 1} goes`}
                className={`${inputRowCls} w-auto text-ui-sm`}
                value={row.offsetDays}
                onChange={(e) => setCall(i, { offsetDays: Number(e.target.value) })}
              >
                {CALL_OFFSETS.map((o) => (
                  // 🛑 SAYS WHAT THE OFFSET IS BEFORE. "12 weeks before" on its
                  // own invites the reader to supply the wrong noun — publication
                  // is the obvious guess and it is not the answer.
                  <option key={o.days} value={o.days}>
                    {o.label} submissions close
                  </option>
                ))}
              </select>
            </label>
            {/* The site's delete control: a bin, `hover:text-bad`, named for
                what it removes. 44px on a phone (§61). */}
            <button
              type="button"
              className="inline-flex min-h-11 min-w-11 items-center justify-center text-foreground-subtle hover:text-bad pointer-fine:min-h-0 pointer-fine:min-w-0"
              onClick={() => setD((c) => (c ? { ...c, calls: c.calls.filter((_, j) => j !== i) } : c))}
              aria-label={`Delete Email ${i + 1}`}
            >
              <Trash />
            </button>
          </div>
        ))}
        {/* An empty list is a legitimate state — it is how a new issue is left to
            schedule nothing — so it says which state it is in rather than drawing
            an empty box that reads as a loading failure. */}
        {d.calls.length === 0 && <p className="px-3 py-4 text-ui-sm text-foreground-subtle">A new issue schedules no emails.</p>}
      </div>

      {d.calls.length < MAX_DEFAULT_CALLS && (
        <button
          type="button"
          className="btn btn-ghost mt-2 px-3 py-1.5 text-ui-xs"
          onClick={() => setD((c) => (c ? { ...c, calls: [...c.calls, { offsetDays: 28, template: "reminder" as const }] } : c))}
        >
          + Add an email
        </button>
      )}

      {/* 🛑 ONE SEND TIME FOR ALL OF THEM, not one per email: the Society
          sends at a time of day, and asking per row would be four answers
          to one question. The rows above show the date; this is the clock
          they all run on. */}
      <label className="mt-5 flex max-w-[16rem] flex-col gap-1.5">
        <span className={lbl}>Send at</span>
        <select
          className={`${inputRowCls} w-auto text-ui-sm`}
          value={d.sendAtTime}
          onChange={(e) => setD((c) => (c ? { ...c, sendAtTime: e.target.value } : c))}
        >
          {SEND_AT_TIMES.map((t) => (
            <option key={t} value={t}>
              {t} UK time
            </option>
          ))}
        </select>
      </label>

      <div className="mt-5 flex items-center gap-3">
        {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
        <SaveButton saving={saving} saved={saved} onClick={() => void save()}>
          Save defaults
        </SaveButton>
      </div>
    </>
  );
}
