import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { BarList } from "../../components/charts";

import { holdsRole, type Who } from "../../lib/capabilities";
import {
  ANONYMITY_LABELS,
  ANONYMITY_LEVELS,
  FEEDBACK_OPEN_OPTIONS,
  FEEDBACK_SEND_OPTIONS,
  type Anonymity,
  type FeedbackAdmin,
  type FeedbackResponse,
  type FeedbackResults,
  type FeedbackSession,
  type QuestionSummary,
  type RatingSummary,
} from "../../lib/event-feedback";
import { newChoiceId, QUESTION_KINDS, type BuilderForm } from "../../lib/forms";
import { longDayKey } from "../../lib/format";
import { canOpenSystemEmail, systemEmailPath } from "../../lib/system-email-templates";
import { api } from "../apiFetch";
import type { AdminEventFull } from "../data";
import { downloadCsv } from "../download";
import { inputCls } from "../field-styles";
import { FormBuilder } from "../forms/FormBuilder";
import { RecField, RecRegion } from "../record/parts";

/**
 * AN EVENT'S FEEDBACK (services/event-feedback.ts): the settings, the form,
 * and what people said. Two views on one tab, as the Proposals tab has them:
 *
 *   ?tab=feedback              the settings and the results (the default)
 *   ?tab=feedback&view=form    the questions, with "← Feedback"
 *
 * Every setting saves as it changes; there is no Save to forget. The email's
 * day and switch, and how long feedback stays open, lock once it has gone.
 */

/** A feedback form asks no files: a file question is the one kind it leaves out. */
const FEEDBACK_KINDS = QUESTION_KINDS.filter((k) => k !== "file");

export function FeedbackTab({ event, roles }: { event: AdminEventFull; roles: Who }) {
  const [params] = useSearchParams();
  const [admin, setAdmin] = useState<FeedbackAdmin | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setAdmin(await api<FeedbackAdmin>("GET", `/api/events/${event.id}/feedback`));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load the feedback settings.");
    }
  }, [event.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const ensureForm = useCallback(async () => {
    const id = (await api<{ formId: string }>("POST", `/api/events/${event.id}/feedback`)).formId;
    setAdmin((a) => (a ? { ...a, formId: id } : a));
    return id;
  }, [event.id]);

  if (params.get("view") === "form")
    return <FormView event={event} formId={admin?.formId ?? null} ensureForm={ensureForm} loaded={admin !== null} sessions={admin?.sessions ?? []} onAdmin={setAdmin} />;

  return (
    <>
      {error && <p className="mb-3 text-ui-sm text-danger">{error}</p>}
      {admin && <Settings event={event} admin={admin} onChange={setAdmin} roles={roles} />}
      <Results eventId={event.id} roles={roles} />
    </>
  );
}

function Settings({ event, admin, onChange, roles }: { event: AdminEventFull; admin: FeedbackAdmin; onChange: (a: FeedbackAdmin) => void; roles: Who }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formLink = useRef<HTMLAnchorElement>(null);
  const arrived = useLocation().state as { from?: string } | null;
  useEffect(() => {
    if (arrived?.from === "feedback-form") formLink.current?.focus();
  }, [arrived]);

  const patch = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api<FeedbackAdmin>("PATCH", `/api/events/${event.id}/feedback`, body));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save that.");
    }
    setBusy(false);
  };

  const sent = admin.emailStatus === "sent";
  const emailLine =
    admin.emailStatus === "sent"
      ? `Sent ${longDayKey(admin.sendOn)} · ${admin.recipientCount === 1 ? "1 person" : `${admin.recipientCount} people`}`
      : admin.emailStatus === "off"
        ? "Off"
        : admin.emailStatus === "cancelled"
          ? "Not sent: the event was cancelled"
          : admin.emailStatus === "missed"
            ? `Not sent: ${longDayKey(admin.sendOn)} has passed`
            : `Sends ${longDayKey(admin.sendOn)}`;

  const closeLine = admin.closed
    ? `Closed ${longDayKey(admin.closesOn)}${admin.reportSentAt ? " · report sent to the hosts" : ""}`
    : `Closes ${longDayKey(admin.closesOn)}`;

  return (
    <section className="mb-10">
      <RecRegion
        title="Feedback"
        aside={admin.ended ? `${admin.responses} of ${admin.eligible} answered` : undefined}
        action={
          <Link ref={formLink} to={{ search: "?tab=feedback&view=form" }} state={{ from: "feedback" }} className="btn btn-secondary btn-sm no-underline">
            Edit the feedback form
          </Link>
        }
      />
      <div>
        <RecField label="Who sees names">
          <select
            aria-label="Who sees names"
            className={`${inputCls} w-auto`}
            value={admin.anonymity}
            disabled={busy}
            onChange={(e) => void patch({ anonymity: e.target.value as Anonymity })}
          >
            {ANONYMITY_LEVELS.map((l) => (
              <option key={l} value={l}>
                {ANONYMITY_LABELS[l]}
              </option>
            ))}
          </select>
          {admin.anonymity !== "anonymous" && (
            <label className="flex items-center gap-2 text-ui-sm">
              <input type="checkbox" checked={admin.letChoose} disabled={busy} onChange={(e) => void patch({ letChoose: e.target.checked })} />
              Let each person choose more privacy
            </label>
          )}
        </RecField>
        <RecField
          label="Email"
          action={
            canOpenSystemEmail(roles) ? (
              <Link to={systemEmailPath("event-feedback")} className="mono text-ui-xs text-primary no-underline underline-offset-2 hover:underline">
                Wording
              </Link>
            ) : undefined
          }
        >
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={admin.emailEnabled} disabled={busy || sent} onChange={(e) => void patch({ emailEnabled: e.target.checked })} />
            Email the people who came
          </label>
          {admin.emailEnabled && !sent && (
            <select
              aria-label="When the email goes"
              className={`${inputCls} w-auto`}
              value={admin.sendAfterDays}
              disabled={busy}
              onChange={(e) => void patch({ sendAfterDays: Number(e.target.value) })}
            >
              {FEEDBACK_SEND_OPTIONS.map((o) => (
                <option key={o.days} value={o.days}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
          <span className="mono text-ui-xs text-foreground-subtle" data-feedback-email-status>
            {emailLine}
          </span>
        </RecField>
        <RecField label="Open for">
          <select
            aria-label="Open for"
            className={`${inputCls} w-auto`}
            value={admin.openDays}
            disabled={busy || sent}
            onChange={(e) => void patch({ openDays: Number(e.target.value) })}
          >
            {FEEDBACK_OPEN_OPTIONS.map((o) => (
              <option key={o.days} value={o.days}>
                {o.label}
              </option>
            ))}
          </select>
          <span className="mono text-ui-xs text-foreground-subtle" data-feedback-close-status>
            {closeLine}
          </span>
        </RecField>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-ui-sm text-danger">
          {error}
        </p>
      )}
    </section>
  );
}

function FormView({
  event,
  formId,
  ensureForm,
  loaded,
  sessions,
  onAdmin,
}: {
  event: AdminEventFull;
  formId: string | null;
  ensureForm: () => Promise<string>;
  loaded: boolean;
  sessions: FeedbackSession[];
  onAdmin: (a: FeedbackAdmin) => void;
}) {
  const back = useRef<HTMLAnchorElement>(null);
  const arrived = useLocation().state as { from?: string } | null;
  useEffect(() => {
    if (arrived?.from === "feedback") back.current?.focus();
  }, [arrived]);
  // The form exists from the first look at it: the default questions are the
  // point of having one, and the builder shows them to change.
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    if (!loaded || id) return;
    if (formId) setId(formId);
    else void ensureForm().then(setId);
  }, [loaded, formId, id, ensureForm]);
  const onChange = useCallback((_f: BuilderForm) => undefined, []);

  return (
    <div>
      <Link ref={back} to={{ search: "?tab=feedback" }} state={{ from: "feedback-form" }} className="mb-4 inline-block text-ui-sm text-primary no-underline hover:underline">
        ← Feedback
      </Link>
      {loaded && <SessionsEditor eventId={event.id} sessions={sessions} onAdmin={onAdmin} />}
      {id && (
        <FormBuilder
          key={id}
          formId={id}
          ensureForm={async () => id}
          kinds={FEEDBACK_KINDS}
          perSession
          previewTitle="How was the event?"
          submitLabel="Send feedback"
          onChange={onChange}
          optionalNote={false}
        />
      )}
    </div>
  );
}

// ── Results ──────────────────────────────────────────────────────────────────

function Results({ eventId, roles }: { eventId: string; roles: Who }) {
  const [r, setR] = useState<FeedbackResults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<FeedbackResults>("GET", `/api/events/${eventId}/feedback/results`)
      .then((x) => live && setR(x))
      .catch((e) => live && setError(e instanceof Error ? e.message : "Couldn’t load the results."));
    return () => {
      live = false;
    };
  }, [eventId]);

  const exportCsv = async () => {
    setExportError(null);
    try {
      await downloadCsv(`/api/events/${eventId}/feedback/export`, {});
    } catch (e) {
      setExportError(e instanceof Error ? e.message : "Couldn’t export.");
    }
  };

  const superadmin = holdsRole(roles, "superadmin");
  return (
    <section>
      <RecRegion
        title="Results"
        aside={r ? (r.total === 1 ? "1 response" : `${r.total} responses`) : undefined}
        action={
          r && r.total > 0 ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void exportCsv()}>
              Export CSV
            </button>
          ) : undefined
        }
      />
      {error && <p className="text-ui-sm text-danger">{error}</p>}
      {exportError && <p className="mb-2 text-ui-sm text-danger">{exportError}</p>}
      {r && r.total === 0 && <p className="text-ui-sm text-foreground-subtle">No feedback yet.</p>}
      {r && r.total > 0 && (
        <div className="flex flex-col gap-6">
          {r.questions.map((q, i) => (
            <QuestionResult key={i} q={q} responses={r.responses} eventId={eventId} canFind={r.canFindWriter && superadmin} />
          ))}
        </div>
      )}
      {r && r.sessions.length > 0 && (
        <div className="mt-10 flex flex-col gap-8" data-feedback-session-results>
          {r.sessions.map((s) => (
            <section key={s.id}>
              <RecRegion title={s.label} aside={s.answered === 1 ? "1 person went" : `${s.answered} people went`} />
              <div className="flex flex-col gap-6">
                {s.questions.map((q, i) => (
                  <QuestionResult key={i} q={q} responses={r.responses} eventId={eventId} canFind={r.canFindWriter && superadmin} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

function QuestionResult({ q, responses, eventId, canFind }: { q: QuestionSummary; responses: FeedbackResponse[]; eventId: string; canFind: boolean }) {
  return (
    <div className="rounded border border-border bg-surface p-4" data-feedback-question>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="font-sans text-ui-sm font-medium text-foreground">{q.label}</h3>
        <span className="mono text-ui-xs text-foreground-subtle">{q.answered === 1 ? "1 answer" : `${q.answered} answers`}</span>
      </div>
      {q.kind === "rating" && <RatingResult q={q} />}
      {q.kind === "choice" && (
        <BarList scale={q.answered} items={q.counts.map((c) => ({ label: c.label, value: c.n }))} />
      )}
      {q.kind === "text" && <Comments q={q} responses={responses} eventId={eventId} canFind={canFind} />}
    </div>
  );
}

function RatingResult({ q }: { q: RatingSummary }) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-8">
      <dl className="flex shrink-0 gap-8">
        <div>
          <dt className="text-ui-xs text-foreground-subtle">Average</dt>
          <dd className="font-serif text-[28px] leading-tight text-foreground" data-feedback-average>
            {q.average ?? "–"}
            <span className="text-ui-sm text-foreground-subtle"> / {q.max}</span>
          </dd>
        </div>
        {q.recommendScore !== null && (
          <div>
            <dt className="text-ui-xs text-foreground-subtle">Recommend score</dt>
            <dd className="font-serif text-[28px] leading-tight text-foreground" data-feedback-recommend>
              {q.recommendScore > 0 ? `+${q.recommendScore}` : q.recommendScore}
            </dd>
          </div>
        )}
      </dl>
      <div className="min-w-0 flex-1">
        <BarList scale={q.answered} labelWidth="narrow" items={[...q.counts].reverse().map((c) => ({ label: String(c.mark), value: c.n }))} />
      </div>
    </div>
  );
}

function Comments({ q, responses, eventId, canFind }: { q: Extract<QuestionSummary, { kind: "text" }>; responses: FeedbackResponse[]; eventId: string; canFind: boolean }) {
  const settingOf = new Map(responses.map((r) => [r.id, r.anonymity]));
  return (
    <ul className="flex flex-col divide-y divide-border">
      {q.comments.map((c) => {
        const setting = settingOf.get(c.responseId) ?? "hidden";
        return (
          <li key={c.responseId} className="py-2.5 first:pt-0 last:pb-0">
            <p className="whitespace-pre-line text-ui-sm text-foreground">{c.text}</p>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
              <span className="mono text-ui-xs text-foreground-subtle">{c.name ?? (setting === "anonymous" ? "Anonymous" : "Name hidden")}</span>
              {canFind && setting === "hidden" && <FindWriter eventId={eventId} responseId={c.responseId} />}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** A superadmin's look-up of who wrote a hidden answer, for an abusive one. */
function FindWriter({ eventId, responseId }: { eventId: string; responseId: string }) {
  const [who, setWho] = useState<{ name: string; email: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (who) return <span className="text-ui-xs text-foreground">{who.email ? `${who.name}, ${who.email}` : who.name}</span>;
  return (
    <>
      <button
        type="button"
        className="mono text-ui-xs text-primary hover:underline"
        onClick={() =>
          void api<{ name: string; email: string | null }>("POST", `/api/events/${eventId}/feedback/writer`, { responseId })
            .then(setWho)
            .catch((e) => setError(e instanceof Error ? e.message : "Couldn’t find who wrote it."))
        }
      >
        Find who wrote this
      </button>
      {error && <span className="text-ui-xs text-danger">{error}</span>}
    </>
  );
}


/**
 * The sessions the per-session questions ask about: the organiser's own list,
 * on the feedback and nowhere else (Harbour keeps no programme). The whole list
 * saves on leaving a field, on Enter, and on each add or removal.
 */
function SessionsEditor({ eventId, sessions, onAdmin }: { eventId: string; sessions: FeedbackSession[]; onAdmin: (a: FeedbackAdmin) => void }) {
  const [rows, setRows] = useState<FeedbackSession[]>(sessions);
  const [error, setError] = useState<string | null>(null);
  const focusId = useRef<string | null>(null);
  useEffect(() => {
    const id = focusId.current;
    if (!id) return;
    focusId.current = null;
    document.getElementById(`session-${id}`)?.focus();
  });

  const save = async (next: FeedbackSession[]) => {
    setError(null);
    try {
      const a = await api<FeedbackAdmin>("PUT", `/api/events/${eventId}/feedback/sessions`, { sessions: next.filter((s) => s.label.trim()) });
      onAdmin(a);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the sessions.");
    }
  };
  const add = () => {
    const id = newChoiceId();
    focusId.current = id;
    setRows((r) => [...r, { id, label: "" }]);
  };

  return (
    <section className="mb-10" data-feedback-sessions-editor>
      <RecRegion title="Sessions" aside={rows.length ? undefined : "None"} />
      {rows.length > 0 && (
        <ul className="mb-2 flex flex-col gap-1.5">
          {rows.map((s, i) => (
            <li key={s.id} className="flex items-center gap-1.5">
              <input
                id={`session-${s.id}`}
                aria-label={`Session ${i + 1}`}
                value={s.label}
                onChange={(e) => setRows((r) => r.map((x) => (x.id === s.id ? { ...x, label: e.target.value } : x)))}
                onBlur={() => void save(rows)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void save(rows);
                    add();
                  }
                }}
                className={`${inputCls} min-w-0 flex-1`}
              />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={`Remove session ${i + 1}${s.label ? `, ${s.label}` : ""}`}
                onClick={() => {
                  const next = rows.filter((x) => x.id !== s.id);
                  setRows(next);
                  void save(next);
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="btn btn-ghost btn-sm" onClick={add}>
        + Add a session
      </button>
      {error && (
        <p role="alert" className="mt-2 text-ui-sm text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
