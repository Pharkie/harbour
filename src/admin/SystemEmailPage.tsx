import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import type { Me } from "./data";
import { inputDenseCls as inputCls, inputRowCls, lbl } from "./field-styles";
import { SendTestTo } from "./SendTestTo";
import { StateBand } from "../components/ActionRequired";
import { fullDate } from "../lib/format";
import { EmailStatusLine, type SystemEmail } from "./SystemEmails";
import { SENT_BY_LABEL, testersLabel } from "../lib/system-email-status";
import { TypeAhead } from "./TypeAhead";
import { LoadError, loadJson, loadMessage } from "./useLoad";

// One system email, on its own page: its wording, its preview, a test send and
// Reset to default. The catalogue that lists them is SystemEmails.tsx — see the
// note there for why this is a record rather than a right-hand column.
//
// The fixed-copy templates can be reworded here (superadmin only) —
// subject/heading/body/button label — with placeholders like {first_name}
// filled at send time; the button's link stays code-controlled.

type Placeholder = { token: string; label: string };
type EditableView = {
  def: { key: string; name: string; when: string; kind: "action" | "notice"; placeholders: Placeholder[] };
  defaults: { subject: string; heading: string; body: string; ctaLabel?: string; footerNote?: string };
  override: { subject: string | null; heading: string | null; body: string | null; ctaLabel: string | null; footerNote: string | null } | null;
  effective: { subject: string; heading: string; body: string; ctaLabel: string | null; footerNote: string | null };
  previewHtml: string;
};
type Form = { subject: string; heading: string; body: string; ctaLabel: string; footerNote: string };
type EventItem = { id: string; title: string; date: string; ts: string; status: string };

const formFromOverride = (o: EditableView["override"]): Form => ({
  subject: o?.subject ?? "",
  heading: o?.heading ?? "",
  body: o?.body ?? "",
  ctaLabel: o?.ctaLabel ?? "",
  footerNote: o?.footerNote ?? "",
});

// The two templates whose preview is built from a real event (title, date,
// joining link), so the preview shows an actual event rather than a stand-in.
const EVENT_KEYS = ["event-reminder", "event-attend-reminder"];
const isEventTemplate = (k: string | undefined): boolean => k != null && EVENT_KEYS.includes(k);

/** Which event to preview by default: the soonest upcoming one, else the most
 *  recent past one (the admin list is newest-first). Null only if there are none. */
function defaultEventId(events: EventItem[]): string | null {
  if (!events.length) return null;
  const upcoming = events.filter((e) => e.status === "Upcoming");
  if (upcoming.length) return upcoming.reduce((a, b) => (a.ts < b.ts ? a : b)).id;
  return events[0]!.id;
}

/** Back to the index, on the tab this template lives on. */
const INDEX = "/emails?tab=system";

export function SystemEmailPage({ me }: { me: Me }) {
  const { key } = useParams();
  const navigate = useNavigate();
  const [def, setDef] = useState<SystemEmail | null | "missing">(null);
  const [preview, setPreview] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Edit state (only for the editable-copy subset).
  const [editable, setEditable] = useState<EditableView | null>(null);
  const [form, setForm] = useState<Form>({ subject: "", heading: "", body: "", ctaLabel: "", footerNote: "" });
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  // Send-a-test state. Recipients default to you and are picked with the shared
  // SendTestTo control — the same one the campaign editor uses.
  const [testTo, setTestTo] = useState<string[]>([me.email]);
  const [eventBasisId, setEventBasisId] = useState<string | null>(null);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [testMsg, setTestMsg] = useState<string | null>(null);

  const onEvent = isEventTemplate(key);

  // The catalogue says what this template is CALLED — the copy endpoint knows
  // only the editable ones, and a generated template would otherwise have a
  // page with no name on it.
  useEffect(() => {
    fetch("/api/system-emails", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { emails: SystemEmail[] }) => setDef(d.emails.find((e) => e.key === key) ?? "missing"))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load system emails"));
  }, [key]);

  useEffect(() => {
    if (!onEvent) return;
    // An empty list reads as "(no events yet)" beside the preview, and hides the
    // event picker — so a failure told the reader the Society has never run an
    // event, on a screen whose whole point is previewing against a real one.
    loadJson<{ events?: EventItem[] }>("the events", "/api/events")
      .then((d) => setEvents(d.events ?? []))
      .catch((e: unknown) => setEventsError(loadMessage(e)));
  }, [onEvent]);

  // Editable templates load their copy + form; event ones are handled by the
  // event-preview effect below (it defaults to a real event); everything else
  // loads its read-only sample preview.
  useEffect(() => {
    if (!key || onEvent) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/system-emails/${key}/copy?t=${Date.now()}`, { cache: "no-store" });
        if (r.status === 404) {
          const pr = await fetch(`/api/system-emails/${key}?t=${Date.now()}`, { cache: "no-store" });
          if (!pr.ok) throw new Error(`HTTP ${pr.status}`);
          const d = (await pr.json()) as { html?: string };
          if (!cancelled) setPreview(d.html ?? "");
          return;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const view = (await r.json()) as EditableView;
        if (cancelled) return;
        setEditable(view);
        setForm(formFromOverride(view.override));
        setPreview(view.previewHtml);
      } catch (e) {
        if (!cancelled) setPreviewError(e instanceof Error ? e.message : "Couldn’t load the preview");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key, onEvent]);

  // Event templates: preview a REAL event, defaulting to the next (or most
  // recent) one; re-render when the admin picks a different event. Resolves the
  // default back into the picker so it shows which event is being previewed.
  useEffect(() => {
    if (!onEvent) return;
    let cancelled = false;
    const id = eventBasisId ?? defaultEventId(events);
    if (id && id !== eventBasisId) {
      setEventBasisId(id); // reflect the default; this effect re-runs with it set
      return;
    }
    setPreviewError(null);
    const q = id ? `&eventId=${id}` : "";
    fetch(`/api/system-emails/${key}?t=${Date.now()}${q}`, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as { html?: string };
      })
      .then((d) => {
        if (!cancelled) setPreview(d.html ?? "");
      })
      .catch((e: unknown) => {
        if (!cancelled) setPreviewError(e instanceof Error ? e.message : "Couldn’t load the preview");
      });
    return () => {
      cancelled = true;
    };
  }, [key, onEvent, eventBasisId, events]);

  // 🛑 Esc GOES BACK — the index's own contract (docs/keyboard.md: ↓ to browse,
  // ↵ to open, Esc back), and the reason it is guarded rather than global: this
  // page carries a combobox (the event picker) and the send-a-test picker, both
  // of which own Esc while the reader is in them. Their Esc is handled on the
  // field, so skipping any focused field leaves each one intact.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || el?.isContentEditable) return;
      navigate(INDEX);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate]);

  const reloadEditable = async () => {
    const r = await fetch(`/api/system-emails/${key}/copy?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return;
    const view = (await r.json()) as EditableView;
    setEditable(view);
    setForm(formFromOverride(view.override));
    setPreview(view.previewHtml);
  };

  const save = async () => {
    if (!key || saving) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const r = await fetch(`/api/system-emails/${key}/copy`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(form) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await reloadEditable();
      setSaveMsg("Saved. Blank fields use the built-in default.");
    } catch (e) {
      setSaveMsg(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setSaving(false);
    }
  };

  const resetToDefault = async () => {
    if (!key || saving) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const r = await fetch(`/api/system-emails/${key}/copy`, { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await reloadEditable();
      setSaveMsg("Reverted to the built-in default.");
    } catch (e) {
      setSaveMsg(e instanceof Error ? e.message : "Couldn’t reset.");
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    if (!key || sending) return;
    setSending(true);
    setTestMsg(null);
    try {
      const r = await fetch(`/api/system-emails/${key}/test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ toEmails: testTo, eventId: eventBasisId ?? undefined }) });
      const d = (await r.json()) as { ok?: boolean; to?: string; reason?: string; error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      if (d.ok) setTestMsg(`Test sent to ${d.to}.`);
      else if (d.reason === "not_configured") setTestMsg("Couldn’t send the test.");
      else setTestMsg(d.reason === "bad_email" ? "That doesn’t look like a valid email address." : `Couldn’t send the test (${d.reason}).`);
    } catch (e) {
      setTestMsg(e instanceof Error ? e.message : "Couldn’t send the test.");
    } finally {
      setSending(false);
    }
  };

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load system emails: {error}</div>;
  if (def === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (def === "missing") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        Template not found.{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate(INDEX)}>
          Back to system emails
        </button>
      </div>
    );
  }

  const overridden = editable?.override != null;
  // The card under the editor, in the list's own words: the status with its
  // reason, the trigger, the opt-out, then the sending record in full.
  const u = def.usage;
  const record = u.last
    ? `${u.month} in the last 30 days, ${u.year} in the last year, last on ${fullDate(new Date(u.last))}${u.held > 0 ? `. ${u.held} held back by the beta's sending limit` : ""}`
    : "None";
  const factsCard = (
    <div className="rounded border border-border bg-recessed p-3 text-ui-sm">
      <div className="kicker mb-2">About this email</div>
      <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-5 gap-y-1.5">
        <dt className="text-foreground-subtle">Sending status</dt>
        <dd>
          <EmailStatusLine e={def} withCount={false} />
        </dd>
        <dt className="text-foreground-subtle">Trigger</dt>
        <dd>{SENT_BY_LABEL[def.sentBy]}</dd>
        <dt className="text-foreground-subtle">Opt-out</dt>
        <dd>{def.preference ? def.preference.label : "None: sent regardless of email preferences"}</dd>
        <dt className="text-foreground-subtle">Sending record</dt>
        <dd>{record}</dd>
      </dl>
    </div>
  );
  const selectedEvent = events.find((e) => e.id === eventBasisId);
  // Editable previews fill placeholders with sample values, so flag it — the
  // real name/date/amount are substituted when the email actually sends.
  const previewCaption = !onEvent && editable && editable.def.placeholders.length > 0 ? "using demo content" : null;

  return (
    // 🛑 A FLEX COLUMN, SO THE GRID BELOW CAN HAVE A HEIGHT AT ALL. `.admin-shell`
    // is `min-h-screen flex flex-col` and `<main>` is `flex flex-1 flex-col`, so
    // this chain — page → content → grid, each `flex-1 min-h-0` — hands the grid
    // exactly the viewport space left under the header, the breadcrumb and the
    // title. Measured rather than subtracted: a `calc(100vh - 242px)` would be
    // right for one template and wrong for the next, because the `when` line
    // wraps and two of the notes under it are conditional.
    <div className="flex flex-1 flex-col">
      {/* The same breadcrumb every record in this section carries. */}
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Emails /{" "}
          {/* 🛑 `min-h-11` BELOW sm, and it is §61 rather than taste. The §13
              exemption for a link inside running text covers an `<a>`, not a
              `<button>` — "a button is a control wherever it sits". IssueDetail's
              own back button is the precedent. */}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate(INDEX)}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{def.name}</span>
        </span>
      </div>

      {/* Not sending: one line across the page, under the breadcrumb, in the
          amber of the list's Not sending pill. Horizontal, not a card, so the
          editor keeps its height. */}
      {!def.status.sends && (
        <StateBand label="Not sending">
          <span className="font-medium">Not sending.</span>
          <span>{def.status.why}.</span>
          <span>
            Switch it on in{" "}
            <a href={def.status.where.href} className="text-primary underline underline-offset-2">
              {def.status.where.label}
            </a>
            .
          </span>
        </StateBand>
      )}

      {def.status.sends && def.status.testers && (
        <StateBand label="Testers only">
          <span className="font-medium">{testersLabel(def.status.testers.count)}.</span>
          <span>
            Switch it on for everyone in{" "}
            <a href={def.status.testers.where.href} className="text-primary underline underline-offset-2">
              {def.status.testers.where.label}
            </a>
            .
          </span>
        </StateBand>
      )}

      <div className="px-7 py-6 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col">
        <h1 className="font-serif text-ui-page">{def.name}</h1>
        {/* Facts about THIS email, which is why they are stated rather than
            captioned — when it sends, whether a member can turn it off, and
            whether there is any wording to edit. */}
        <p className="mt-1 max-w-[70ch] text-ui-sm leading-[1.5] text-foreground-subtle">{def.when}</p>
        {!def.editable && <p className="mt-1 text-ui-xs text-foreground-subtle">{def.fixedWording ? "Its wording is fixed." : "Built from the event's own details when sent, so there's no set wording to edit."}</p>}

        {/* 🛑 `lg:flex-1 lg:min-h-0` — the row is as tall as the window allows,
            and the two columns are a GRID, so they end together by construction
            rather than by two numbers kept in step: the body box and the preview
            both take the window's height, with no dead space under them.
            Below `lg` this is one column and none of it applies. */}
        <div className="mt-5 grid gap-6 lg:min-h-0 lg:flex-1 lg:grid-cols-2">
          <div className="flex flex-col gap-4 lg:min-h-0">
            {/* Editor — only for the fixed-copy templates. It takes the slack;
                Send a test keeps its own height under it. */}
            {editable && (
              <div className="rounded border border-border p-4">
                <div className="flex items-center justify-between">
                  <div className="kicker">Edit copy{overridden ? " · customised" : " · default"}</div>
                  <button type="button" className="btn btn-ghost px-2.5 py-1 text-ui-xs" disabled={saving || !overridden} onClick={() => void resetToDefault()}>
                    Reset to default
                  </button>
                </div>

                {editable.def.placeholders.length > 0 && (
                  <p className="mt-2 text-ui-xs leading-[1.5] text-foreground-subtle">
                    Placeholders:{" "}
                    {editable.def.placeholders.map((p, i) => (
                      <span key={p.token}>
                        {i > 0 && ", "}
                        <code className="rounded bg-recessed px-1 py-0.5 text-ui-xs">{`{${p.token}}`}</code> {p.label}
                      </span>
                    ))}
                  </p>
                )}

                <div className="mt-3 flex flex-col gap-3">
                  <label className="flex flex-col gap-1">
                    <span className={lbl}>Subject</span>
                    <input className={inputCls} value={form.subject} placeholder={editable.defaults.subject} onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))} />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className={lbl}>Heading</span>
                    <input className={inputCls} value={form.heading} placeholder={editable.defaults.heading} onChange={(e) => setForm((f) => ({ ...f, heading: e.target.value }))} />
                  </label>
                  {/* 🛑 SIZED TO ITS CONTENT, OVER A MEASURED FLOOR — not
                      stretched to the window. At 1280 the box is 557px wide, and
                      the longest default body on the catalogue, "Welcome to the
                      new platform", wraps to 352px of content in a 120px box; so
                      all thirty-five had to be scrolled to be read. `26rem`
                      (416px) clears that longest one with about three lines to
                      spare.

                      🛑 AND IT IS A FLOOR RATHER THAN `flex-1`. Handing the field all the
                      column's slack gives a short template a huge box on a tall window,
                      which reads as a mistake rather than as room. The window's spare
                      height goes to the PREVIEW, which can always use it.

                      `field-sizing: content` is the whole of the growth, and its
                      fallback is the point — where a browser has not got it the
                      box is exactly the floor, which still shows every default
                      body. Below `lg` the 120px start is unchanged: a phone has
                      no spare height to give away. */}
                  <label className="flex flex-col gap-1">
                    <span className={lbl}>Body</span>
                    <textarea className={`${inputCls} min-h-[120px] leading-[1.5] lg:min-h-[26rem] lg:[field-sizing:content]`} value={form.body} placeholder={editable.defaults.body} onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))} />
                  </label>
                  {/* The field is the button's LABEL and nothing else — its href is
                      code-controlled and there is no control here that could change
                      it. The field is called "Button label", which says so
                      (docs/copy-style.md: if a control needs a sentence under it, fix
                      the control). */}
                  {editable.defaults.ctaLabel != null && (
                    <label className="flex flex-col gap-1">
                      <span className={lbl}>Button label</span>
                      <input className={inputCls} value={form.ctaLabel} placeholder={editable.defaults.ctaLabel} onChange={(e) => setForm((f) => ({ ...f, ctaLabel: e.target.value }))} />
                    </label>
                  )}
                  {editable.defaults.footerNote != null && (
                    <label className="flex flex-col gap-1">
                      <span className={lbl}>Footer note</span>
                      <input className={inputCls} value={form.footerNote} placeholder={editable.defaults.footerNote} onChange={(e) => setForm((f) => ({ ...f, footerNote: e.target.value }))} />
                    </label>
                  )}
                </div>

                <div className="mt-3 flex items-center gap-3">
                  <button type="button" className="btn btn-primary px-3.5 py-1.5 text-ui-sm" disabled={saving} onClick={() => void save()}>
                    {saving ? "Saving…" : "Save copy"}
                  </button>
                </div>
                {saveMsg && <p className="mt-2 text-ui-xs text-foreground-muted">{saveMsg}</p>}
              </div>
            )}

            {/* Send a test — the SHARED picker (SendTestTo), not a second control
                that happens to do the same job: you by default, people from the
                person search, anyone else typed in. The action is this screen's own,
                because what gets sent is a rendered system email. */}
            <div className="rounded border border-border p-3">
              <SendTestTo
                recipients={testTo}
                onChange={setTestTo}
                meEmail={me.email}
                onSend={sendTest}
                sending={sending}
                // 🛑 NO NOTE ABOUT WHETHER SENDING IS ON. A standing claim about the
                // environment goes stale, and a note under a control is what
                // docs/copy-style.md bans. `sendTest` answers "Email sending is off,
                // so nothing was sent" when the service says so, which is the truth
                // at the moment it matters.
                hint={onEvent ? "Built from the event chosen above." : undefined}
              />
              {testMsg && <p className="mt-2 text-ui-xs text-foreground-muted">{testMsg}</p>}
            </div>
            {factsCard}
          </div>

          <div className="lg:flex lg:min-h-0 lg:flex-col">
            <div className="kicker mb-1.5">Preview{previewCaption ? <span className="ml-2 font-normal normal-case tracking-normal text-foreground-subtle">· {previewCaption}</span> : ""}</div>

            {/* Event templates preview a real event — pick which one (defaults to
                the next, or most recent, event). Changing it re-renders above. */}
            {onEvent && (
              <div className="mb-2 rounded border border-border bg-recessed p-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-ui-xs text-foreground-subtle">
                  <span>Previewing event:</span>
                  <strong className="text-ui-sm text-foreground">{selectedEvent?.title ?? (eventsError ? "—" : "a sample (no events yet)")}</strong>
                </div>
                <LoadError message={eventsError} className="mt-1 block text-ui-xs text-danger" />
                {events.length > 0 && (
                  <div className="mt-1.5">
                    <TypeAhead
                      items={events.map((e) => ({ id: e.id, label: e.title, sub: e.date }))}
                      onPick={(it) => setEventBasisId(it.id)}
                      onClear={() => setEventBasisId(defaultEventId(events))}
                      placeholder="Change event…"
                      ariaLabel="Event to preview"
                      suggestOnEmpty={3}
                      inputClassName={`${inputRowCls} text-ui-sm`}
                    />
                  </div>
                )}
              </div>
            )}

            {previewError ? (
              <div className="flex h-[620px] w-full flex-col items-start justify-center gap-2 rounded border border-border bg-recessed px-6 text-ui-sm lg:h-auto lg:min-h-[620px] lg:flex-1">
                <p className="text-danger">Couldn’t load this preview ({previewError}).</p>
                <p className="text-foreground-subtle">If you use a tracker/ad blocker (e.g. Brave Shields), try allowing this site, then reload. The email itself is unaffected — this only blocks the preview from loading.</p>
              </div>
            ) : (
              /* 🛑 allow-same-origin, NOT sandbox="": a fully-sandboxed iframe has an
                 opaque origin, and Brave's shields treat its subresource fetches as
                 third-party: the logo img is blocked and, on srcDoc, the whole pane
                 can render blank. No allow-scripts: the email HTML is our own
                 renderer's output and runs nothing. (Comment inside the ternary arm,
                 not a JSX-brace comment: the JSX-comment trap.) */
              /* `lg:flex-1` over a `lg:min-h-[620px]` floor: the frame takes the
                 rest of the column and never less than 620px, which the emails
                 outgrow. */
              <iframe title="System email preview" srcDoc={preview} sandbox="allow-same-origin" className="h-[620px] w-full rounded border border-border bg-white lg:h-auto lg:min-h-[620px] lg:flex-1" />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
