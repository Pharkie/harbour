import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import { callState, PROPOSAL_CORE, PROPOSAL_CORE_ROWS, type CallState } from "../../lib/conference-proposals";
import type { BuilderForm } from "../../lib/forms";
import { londonDayKey } from "../../lib/format";
import { api } from "../apiFetch";
import type { AdminEventFull } from "../data";
import { inputCls } from "../field-styles";
import { FormBuilder } from "../forms/FormBuilder";
import { RecRegion } from "../record/parts";
import { ProposalsListRegion, ProposalView } from "./ProposalsReview";

/**
 * THE EVENT'S CALL FOR PROPOSALS (docs/conference-proposals.md): three views
 * on one tab, each on its own address, the list-then-record rule of
 * docs/harbour-ia.md.
 *
 *   ?tab=proposals                the call and the proposals (the default)
 *   ?tab=proposals&view=form      the proposal form, with "← Proposals"
 *   ?tab=proposals&proposal=<id>  one proposal, with "← Proposals"
 *
 * 🛑 THE FORM IS A VIEW OF ITS OWN: setting the questions and managing
 * proposals that have come in are different stages. Not a second tab strip
 * inside this tab: Harbour has one strip, for one thing seen several ways, and
 * a proposal already opens here the same way, in place of the tab with a way back.
 *
 * 🛑 AND IT IS ONE PLACE. One button, "Edit the proposal form", says what it
 * opens: the questions, the preview of the form they make, and the link to the
 * live one.
 *
 * 🛑 THE DAY IS WHAT OPENS THE CALL. With no day the form stays off the public
 * page, so the questions can be built in peace; "Open until" is the one label
 * that says so without a sentence under it. The call's state is said in words
 * above it, open or closed, and anything short of open is closed: no day, no
 * question, or an event that is not on the site all mean nobody can propose.
 *
 * The form is made the first time a question is added, so an event nobody has
 * touched carries no empty form.
 */
export function ProposalsTab({ event }: { event: AdminEventFull }) {
  const [params] = useSearchParams();
  // Held here, above the views, so what one view changes the other reads when
  // it comes back: the day set on the call, the form made by a first question,
  // and how many questions it has (a call with none is not open).
  const [closeOn, setCloseOn] = useState<string | null>(event.proposalsCloseOn);
  const [formId, setFormId] = useState<string | null>(event.proposalsFormId);
  const [questions, setQuestions] = useState<number | null>(event.proposalsFormId ? null : 0);
  const ensureForm = useCallback(async () => {
    const id = (await api<{ formId: string }>("POST", `/api/events/${event.id}/proposal-form`)).formId;
    setFormId(id);
    return id;
  }, [event.id]);

  // The count the event arrived with, asked once. After that the builder
  // reports it as questions are added and removed, so a form made by a first
  // question is never read back half-saved.
  useEffect(() => {
    const id = event.proposalsFormId;
    if (!id) return;
    let live = true;
    api<{ form: BuilderForm }>("GET", `/api/forms/${id}`)
      .then((r) => live && setQuestions((n) => n ?? r.form.questions.length))
      .catch(() => live && setQuestions((n) => n ?? 0));
    return () => {
      live = false;
    };
  }, [event.proposalsFormId]);

  const state: CallState | null =
    questions === null ? null : callState({ closeOn, today: londonDayKey(new Date()), questions, published: event.published, cancelled: event.cancelled });
  const liveFormHref = `/events/${event.slug}/propose`;

  const open = params.get("proposal");
  if (open) return <ProposalView key={open} eventId={event.id} proposalId={open} />;
  if (params.get("view") === "form")
    return <FormView formId={formId} ensureForm={ensureForm} onQuestions={setQuestions} liveFormHref={state === "open" ? liveFormHref : null} />;
  return <CallAndProposals event={event} closeOn={closeOn} setCloseOn={setCloseOn} state={state} />;
}

/** Where focus goes when a press swaps one view for another: the control that
 *  leads back. Only after a press, never on arriving from a link or a reload
 *  (docs/keyboard.md: a control that unmounts itself drops focus to <body>). */
type Arrived = { from?: "form" | "call" } | null;

function CallAndProposals({
  event,
  closeOn,
  setCloseOn,
  state,
}: {
  event: AdminEventFull;
  closeOn: string | null;
  setCloseOn: (d: string | null) => void;
  /** Null while the question count is still on its way. */
  state: CallState | null;
}) {
  const [draft, setDraft] = useState<string>(closeOn ?? "");
  const [error, setError] = useState<string | null>(null);
  const formLink = useRef<HTMLAnchorElement>(null);
  const arrived = useLocation().state as Arrived;

  useEffect(() => {
    if (arrived?.from === "form") formLink.current?.focus();
  }, [arrived]);

  // Saved on leaving the field (or Enter), never on each keystroke: a date
  // typed digit by digit passes through days like 0002-03-01 on the way to
  // 2027-03-01, and each of those would close the call for a moment.
  const save = async (value: string) => {
    const next = value || null;
    if (next === closeOn) return;
    setError(null);
    try {
      const r = await api<{ closeOn: string | null }>("PATCH", `/api/events/${event.id}/proposal-form`, { closeOn: next });
      setCloseOn(r.closeOn);
      setDraft(r.closeOn ?? "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the date.");
      setDraft(closeOn ?? "");
    }
  };

  const isOpen = state === "open";

  return (
    <>
      <RecRegion
        title="Call for proposals"
        action={
          <Link ref={formLink} to={{ search: "?tab=proposals&view=form" }} state={{ from: "call" }} className="btn btn-secondary btn-sm no-underline">
            Edit the proposal form
          </Link>
        }
      />
      {state !== null && (
        <p className="mb-3 flex items-center gap-2 text-ui-sm font-medium text-foreground">
          <span aria-hidden className={`inline-block size-2 rounded-full ${isOpen ? "bg-good" : "bg-foreground-subtle"}`} />
          {isOpen ? "The call for proposals is open" : "The call for proposals is closed"}
        </p>
      )}
      <div className="mb-8 flex flex-wrap items-center gap-x-3 gap-y-2">
        <label htmlFor="proposals-close-on" className="text-ui-sm text-foreground">
          Open until
        </label>
        <input
          id="proposals-close-on"
          type="date"
          className={`${inputCls} w-auto`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => void save(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save(e.currentTarget.value);
          }}
        />
        {error && (
          <p role="alert" className="basis-full text-ui-sm text-danger">
            {error}
          </p>
        )}
      </div>

      <ProposalsListRegion eventId={event.id} />
    </>
  );
}

function FormView({
  formId,
  ensureForm,
  onQuestions,
  liveFormHref,
}: {
  formId: string | null;
  ensureForm: () => Promise<string>;
  onQuestions: (n: number) => void;
  /** The public form, while the call is open; null while nobody can reach it. */
  liveFormHref: string | null;
}) {
  // 🛑 THE BUILDER'S FORM ID IS FIXED FOR THIS VISIT. The builder keeps the id
  // `ensureForm` hands it, and a new `formId` prop makes it reload, which would
  // race the first question's own save. The tab above learns the id as well,
  // for the call's state; this view reads it once, when it opens.
  const [initialFormId] = useState(formId);
  const back = useRef<HTMLAnchorElement>(null);
  const arrived = useLocation().state as Arrived;
  useEffect(() => {
    if (arrived?.from === "call") back.current?.focus();
  }, [arrived]);
  const onChange = useCallback((f: BuilderForm) => onQuestions(f.questions.length), [onQuestions]);

  return (
    <div>
      <Link ref={back} to={{ search: "?tab=proposals" }} state={{ from: "form" }} className="mb-4 inline-block text-ui-sm text-primary no-underline hover:underline">
        ← Proposals
      </Link>
      <FormBuilder
        formId={initialFormId}
        ensureForm={ensureForm}
        fixedRows={PROPOSAL_CORE_ROWS}
        fixedQuestions={PROPOSAL_CORE}
        previewTitle="Propose a session"
        previewAction={
          liveFormHref ? (
            <a href={liveFormHref} target="_blank" rel="noopener" className="text-ui-xs text-primary no-underline hover:underline">
              Open the live form ↗
            </a>
          ) : undefined
        }
        submitLabel="Send proposal"
        onChange={onChange}
      />
    </div>
  );
}
