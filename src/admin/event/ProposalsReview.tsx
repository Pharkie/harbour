import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { SESSION_KIND_LABEL } from "../../lib/conference-proposals";
import { shortDate } from "../../lib/format";
import { DECISION_LABEL, MAX_DECISION_NOTE, type ProposalDecision, type ProposalDetail, type ProposalRow, type ProposalsList } from "../../lib/proposal-review";
import { api } from "../apiFetch";
import { BulkBar, BulkBtn } from "../BulkBar";
import { Dialog, Facts } from "../Dialog";
import { downloadCsv } from "../download";
import { inputCls } from "../field-styles";
import { usePersonHref } from "../me-context";
import { RecRegion } from "../record/parts";
import { useConfirm } from "../useConfirm";
import { ProposalPrivacyReview } from "./ProposalPrivacyReview";

/**
 * REVIEWING A CALL FOR PROPOSALS (docs/conference-proposals.md, "How reviewing
 * works"): the list on the event's Proposals tab, and one proposal opened on
 * its own address (`?tab=proposals&proposal=<id>`), the list-then-record rule
 * of docs/harbour-ia.md.
 *
 * Who may review is the service's to decide (`canReviewProposals`);
 * this only draws it.
 *
 * 🛑 THERE IS NO DELETE HERE: decline is where a proposal ends. The one way out
 * is "Mark as spam and delete", inside a proposal's own view: it sends nothing,
 * asks first, and is named for spam so that nobody reaches for it to be rid of
 * a genuine proposal. The API keeps its DELETE for a guest who asks to be
 * forgotten, and for the specs that clean up after themselves.
 */

const proposalHref = (id: string) => `?tab=proposals&proposal=${id}`;

type Filter = "all" | "undecided" | "privacy-hold" | ProposalDecision;

function DecisionTag({ decision }: { decision: ProposalDecision | null }) {
  if (!decision) return null;
  return <span className={decision === "accepted" ? "tag tag-good" : "tag"}>{DECISION_LABEL[decision]}</span>;
}

function PrivacyTag({ status }: { status: ProposalRow["privacyReview"] }) {
  if (status === "held") return <span className="tag tag-warn">Privacy hold</span>;
  if (status === "resolved") return <span className="tag">Privacy record linked</span>;
  return null;
}

// ── The decision dialog, for one proposal or several ─────────────────────────

/**
 * ACCEPT OR DECLINE, AND WHAT GOES IN THE EMAIL. One dialog for the opened
 * proposal and for the ticked rows, so the two cannot come to ask differently.
 *
 * The message is optional and the box says so in its placeholder: left empty,
 * the proposer gets the standard email and nothing more. Several at once, it
 * goes to each of them.
 */
function DecisionDialog({
  decision,
  title,
  facts,
  cancelLabel,
  busy,
  onConfirm,
  onClose,
  returnFocusRef,
  initialNote = "",
}: {
  decision: ProposalDecision | null;
  title: string;
  facts: (string | null | false)[];
  cancelLabel: string;
  busy: boolean;
  /** Resolves true once the decision is stored, which closes the dialog. */
  onConfirm: (note: string) => Promise<boolean>;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
  initialNote?: string;
}) {
  const [note, setNote] = useState(initialNote);
  const [noteError, setNoteError] = useState<string | null>(null);
  // A fresh box each time it opens: a message written for one decision is not
  // carried into the next.
  useEffect(() => {
    if (decision) {
      setNote(initialNote);
      setNoteError(null);
    }
  }, [decision, initialNote]);

  const confirm = async () => {
    if (note.length > MAX_DECISION_NOTE) {
      setNoteError(`Keep the message under ${MAX_DECISION_NOTE} characters.`);
      return;
    }
    if (await onConfirm(note)) onClose();
  };

  return (
    <Dialog
      open={decision !== null}
      onClose={onClose}
      title={title}
      returnFocusRef={returnFocusRef}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>
            {decision === "declined" ? "Decline and email" : "Accept and email"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {cancelLabel}
          </button>
        </>
      }
    >
      <Facts lines={facts} />
      <textarea
        aria-label="Message"
        placeholder="Optional message"
        className={`${inputCls} mt-4 block`}
        rows={6}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        aria-invalid={noteError ? true : undefined}
        data-decision-message
      />
      {noteError && <p className="mt-1 text-ui-xs text-danger">{noteError}</p>}
    </Dialog>
  );
}

// ── The list ────────────────────────────────────────────────────────────────

function inFilter(p: ProposalRow, f: Filter): boolean {
  if (f === "all") return true;
  if (f === "privacy-hold") return p.privacyReview === "held";
  return f === "undecided" ? p.decision === null : p.decision === f;
}

/** How many of the ticked rows a bulk dialog names before "and N more". */
const NAMED_IN_DIALOG = 8;

/**
 * The event's proposals, newest first, with the house "tick rows, then act"
 * bar (BulkBar, as People, the Journal and the renewals queue have it): tick
 * several and Accept or Decline them together.
 *
 * 🛑 EACH PROPOSER GETS WHAT THEY WOULD HAVE GOT SINGLY: their own email, with
 * the one optional message. A ticked row that already carries the decision is
 * left out of it, here in the count and in the service, so a bulk accept never
 * sends somebody a second "accepted".
 */
export function ProposalsListRegion({ eventId }: { eventId: string }) {
  const [data, setData] = useState<ProposalsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [exporting, setExporting] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  /** The bulk decision being asked about, and the proposals it covers as they
   *  were when the dialog opened: the dialog names what it will act on, so the
   *  list refreshing under it must not change the question. */
  const [bulk, setBulk] = useState<{ decision: ProposalDecision; targets: ProposalRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  /** The bar’s button that opened the dialog, for Esc and the way out. */
  const returnRef = useRef<HTMLElement | null>(null);
  /** Set by a bulk decision, cleared once focus has somewhere to go. */
  const [refocus, setRefocus] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  /** Arrived from a proposal just deleted as spam: its view, and the button
   *  pressed, have gone, so focus lands on the list once it has loaded. */
  const arrivedFromDelete = (useLocation().state as { from?: string } | null)?.from === "deleted";

  // 🛑 THE BAR GOES WITH THE SELECTION, and the button that opened the dialog
  // with it, so the dialog has nowhere to hand focus back to (docs/keyboard.md,
  // "Moving a dialog's trigger"). Once it has closed, the list's own select-all
  // takes focus, or the filter when no row is left in view.
  useEffect(() => {
    if (!refocus || bulk) return;
    setRefocus(false);
    (selectAllRef.current ?? chipsRef.current?.querySelector<HTMLElement>("[aria-pressed=true]"))?.focus();
  }, [refocus, bulk]);

  useEffect(() => {
    let live = true;
    api<ProposalsList>("GET", `/api/events/${eventId}/proposals`)
      .then((d) => live && setData(d))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load the proposals."));
    return () => {
      live = false;
    };
  }, [eventId]);

  useEffect(() => {
    if (!arrivedFromDelete || !data) return;
    (selectAllRef.current ?? sectionRef.current)?.focus();
  }, [arrivedFromDelete, data]);

  const chips = useMemo(() => {
    const all = data?.proposals ?? [];
    return (
      [
        { key: "all", label: "All" },
        { key: "undecided", label: "Not decided" },
        { key: "accepted", label: "Accepted" },
        { key: "declined", label: "Declined" },
        { key: "privacy-hold", label: "Privacy hold" },
      ] as const
    ).map((c) => ({ ...c, count: all.filter((p) => inFilter(p, c.key)).length }));
  }, [data]);

  if (error && !data) return <p role="alert" className="mb-8 text-ui-sm text-danger">{error}</p>;
  if (!data) return null;

  const rows = data.proposals.filter((p) => inFilter(p, filter));
  const selectable = rows.filter((p) => !p.privacyReview);
  const ticked = selectable.filter((p) => sel.has(p.id));
  const targets = (d: ProposalDecision) => ticked.filter((p) => p.decision !== d);
  const bulkTargets = bulk?.targets ?? [];
  const allTicked = selectable.length > 0 && ticked.length === selectable.length;

  const toggle = (id: string) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setSel(allTicked ? new Set() : new Set(selectable.map((p) => p.id)));
  // A tick the reader can no longer see is not one they meant to act on.
  const chooseFilter = (f: Filter) => {
    setFilter(f);
    setSel(new Set());
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadCsv(`/api/events/${eventId}/proposals/export`, {});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t make the CSV.");
    } finally {
      setExporting(false);
    }
  };

  const openBulk = (d: ProposalDecision) => {
    returnRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError(null);
    setBulk({ decision: d, targets: targets(d) });
  };

  const decideBulk = async (note: string): Promise<boolean> => {
    if (!bulk) return false;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ decided: number; list: ProposalsList }>("POST", `/api/events/${eventId}/proposals/decision`, {
        ids: bulkTargets.map((p) => p.id),
        decision: bulk.decision,
        note,
      });
      setData(r.list);
      setSel(new Set());
      setRefocus(true);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t work.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const named = bulkTargets.slice(0, NAMED_IN_DIALOG).map((p) => `${p.title} · ${p.proposer.name}`);
  const more = bulkTargets.length - named.length;
  const plural = (n: number) => (n === 1 ? "proposal" : "proposals");

  return (
    <section ref={sectionRef} tabIndex={-1} className="mb-10 focus:outline-none" data-proposals-list>
      <RecRegion
        title="Proposals"
        aside={String(data.proposals.length)}
        action={
          data.proposals.length > 0 ? (
            <button type="button" className="btn btn-secondary btn-sm" disabled={exporting} onClick={() => void exportCsv()}>
              Download CSV
            </button>
          ) : undefined
        }
      />
      {data.proposals.length === 0 ? (
        <p className="text-ui-sm text-foreground-muted">
          No proposals yet.
        </p>
      ) : (
        <>
          <div ref={chipsRef} className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="Filter proposals">
            {chips.map((c) => (
              <button
                key={c.key}
                type="button"
                aria-pressed={filter === c.key}
                onClick={() => chooseFilter(c.key)}
                className={`rounded-full border px-3 py-1.5 text-ui-xs ${filter === c.key ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] text-foreground-muted hover:border-foreground-subtle"}`}
              >
                {c.label} {c.count}
              </button>
            ))}
          </div>

          <div className="-mx-7">
            <BulkBar count={ticked.length} onClear={() => setSel(new Set())}>
              <BulkBtn onClick={() => openBulk("accepted")} disabled={busy || targets("accepted").length === 0}>
                Accept {targets("accepted").length}
              </BulkBtn>
              <BulkBtn onClick={() => openBulk("declined")} disabled={busy || targets("declined").length === 0}>
                Decline {targets("declined").length}
              </BulkBtn>
            </BulkBar>
          </div>
          {error && (
            <p role="alert" className="mb-3 text-ui-sm text-danger">
              {error}
            </p>
          )}

          <div className="border-t border-border">
            {selectable.length > 0 && (
              <label className="flex items-center gap-3 border-b border-border px-1 py-2 text-ui-xs text-foreground-muted">
                <input ref={selectAllRef} type="checkbox" checked={allTicked} onChange={toggleAll} data-proposals-select-all />
                Select all
              </label>
            )}
            {rows.length === 0 && <p className="py-3 text-ui-sm text-foreground-muted">No proposals match this filter.</p>}
            {rows.map((p) => (
              <ProposalListRow key={p.id} p={p} ticked={!p.privacyReview && sel.has(p.id)} onTick={() => toggle(p.id)} />
            ))}
          </div>
        </>
      )}

      <DecisionDialog
        decision={bulk?.decision ?? null}
        title={
          bulkTargets.length === 1
            ? `${bulk?.decision === "declined" ? "Decline" : "Accept"} “${bulkTargets[0]!.title}”`
            : `${bulk?.decision === "declined" ? "Decline" : "Accept"} ${bulkTargets.length} ${plural(bulkTargets.length)}`
        }
        facts={
          // One is the opened proposal's dialog: the title names it already.
          bulkTargets.length === 1
            ? [`Emails ${bulkTargets[0]!.proposer.name}, ${bulkTargets[0]!.proposer.email}`]
            : [...named, more > 0 ? `and ${more} more` : null, `Emails each of the ${bulkTargets.length} proposers`]
        }
        cancelLabel={bulkTargets.length === 1 ? "Leave it as it is" : "Leave them as they are"}
        busy={busy}
        onConfirm={decideBulk}
        onClose={() => setBulk(null)}
        returnFocusRef={returnRef}
      />
    </section>
  );
}

function ProposalListRow({ p, ticked, onTick }: { p: ProposalRow; ticked: boolean; onTick: () => void }) {
  return (
    <div data-row className={`grid grid-cols-[1rem_minmax(0,1fr)] items-center gap-x-3 border-b border-border px-1 ${ticked ? "bg-accent" : "hover:bg-hover"}`}>
      {/* The tick is its own control, beside the link rather than inside it:
          ticking never opens the proposal (docs/keyboard.md, List rows). */}
      {!p.privacyReview && (
        <input type="checkbox" aria-label={`Select ${p.title}`} checked={ticked} onChange={onTick} data-proposal-select={p.id} />
      )}
      <Link
        to={{ search: proposalHref(p.id) }}
        data-proposal-row={p.id}
        className="group col-start-2 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 py-3 pr-1 text-ui-sm text-foreground no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary lg:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_6rem]"
      >
        <span className="min-w-0">
          <span className="block truncate font-medium group-hover:text-primary">{p.title}</span>
          <span className="block truncate text-ui-xs text-foreground-muted">
            {p.proposer.name}
            {!p.proposer.memberId && <span className="tag ml-2 align-middle">Guest</span>}
            {p.inSpeakers && <span className="tag tag-good ml-2 align-middle">Speaker</span>}
          </span>
          {p.privacyReview && <span className="mt-1 block"><PrivacyTag status={p.privacyReview} /></span>}
        </span>
        <span className="justify-self-end lg:order-last">
          <DecisionTag decision={p.decision} />
        </span>
        <span className="col-span-2 text-ui-xs text-foreground-muted lg:col-span-1">
          {SESSION_KIND_LABEL[p.sessionKind]}
          <span className="lg:hidden"> · {shortDate(new Date(p.sentAt))}</span>
        </span>
        <span className="hidden text-ui-xs text-foreground-muted lg:block">{shortDate(new Date(p.sentAt))}</span>
      </Link>
    </div>
  );
}

// ── One proposal ────────────────────────────────────────────────────────────

const kb = (bytes: number): string => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export function ProposalView({ eventId, proposalId }: { eventId: string; proposalId: string }) {
  const personHref = usePersonHref();
  const navigate = useNavigate();
  const { confirm, confirmDialog } = useConfirm();
  const [p, setP] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deciding, setDeciding] = useState<ProposalDecision | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  /** The decision just made, until focus has moved off the button it removed. */
  const [decided, setDecided] = useState<ProposalDecision | null>(null);
  const base = `/api/events/${eventId}/proposals/${proposalId}`;

  // The button pressed goes once the decision is made (a declined proposal
  // offers Accept, not Decline), so the dialog has no opener to return to:
  // focus goes to the button that replaced it, once the dialog has closed.
  useEffect(() => {
    if (!decided || deciding) return;
    setDecided(null);
    (decided === "declined" ? acceptRef : declineRef).current?.focus();
  }, [decided, deciding]);

  const load = useCallback(() => {
    api<ProposalDetail>("GET", base)
      .then(setP)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn’t load the proposal."));
  }, [base]);
  useEffect(load, [load]);

  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      setP(await api<ProposalDetail>("POST", `${base}/${path}`, body));
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t work.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const decide = async (note: string): Promise<boolean> => {
    if (!deciding) return false;
    const ok = await act("decision", { decision: deciding, note });
    if (ok) setDecided(deciding);
    return ok;
  };

  const markSpam = async () => {
    if (!p) return;
    const files = p.answers.reduce((n, a) => n + a.files.length, 0);
    const ok = await confirm({
      title: `Mark “${p.title}” as spam and delete it`,
      facts: [
        `From ${p.proposer.name}, ${p.proposer.email}`,
        "Sends no email",
        files > 0 ? `Deletes its answers and ${files === 1 ? "1 file" : `${files} files`}` : "Deletes its answers",
      ],
      confirmLabel: "Mark as spam and delete",
      cancelLabel: "Keep it",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api("POST", `${base}/spam`);
      // A replace: Back must not return to an address that no longer opens.
      navigate({ search: "?tab=proposals" }, { replace: true, state: { from: "deleted" } });
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t work.");
      setBusy(false);
    }
  };

  const back = (
    <Link to={{ search: "?tab=proposals" }} className="mb-4 inline-block text-ui-sm text-primary no-underline hover:underline">
      ← Proposals
    </Link>
  );
  if (!p) return <div>{back}{error && <p role="alert" className="text-ui-sm text-danger">{error}</p>}</div>;

  const other: ProposalDecision | null = p.decision === "accepted" ? "declined" : p.decision === "declined" ? "accepted" : null;
  const canActOnProposal = !p.privacyReview;

  return (
    <div data-proposal-view>
      {back}
      <h2 ref={headingRef} tabIndex={-1} className="font-serif text-[22px] font-semibold leading-tight tracking-[-0.01em] text-foreground">{p.title}</h2>
      <p className="mt-1 flex flex-wrap items-center gap-2 text-ui-sm text-foreground-muted">
        <span>
          {SESSION_KIND_LABEL[p.sessionKind]} · {shortDate(new Date(p.sentAt))}
        </span>
        <DecisionTag decision={p.decision} />
        {p.inSpeakers && <span className="tag tag-good">Speaker</span>}
        <PrivacyTag status={p.privacyReview} />
      </p>

      <dl className="mt-5 grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2 border-y border-border py-3 text-ui-sm max-sm:grid-cols-1 max-sm:gap-y-0.5">
        <dt className="text-foreground-muted">Proposed by</dt>
        <dd className="min-w-0 max-sm:mb-2" data-proposer>
          {personHref(p.proposer.memberId) ? (
            <Link to={personHref(p.proposer.memberId)!} className="text-primary no-underline hover:underline">
              {p.proposer.name}
            </Link>
          ) : p.proposer.memberId ? (
            p.proposer.name
          ) : (
            <>
              {p.proposer.name} <span className="tag ml-1 align-middle">Guest</span>
            </>
          )}
          <span className="block break-all text-foreground-muted">{p.proposer.email}</span>
          {/* 🛑 SAY WHAT THE BUTTON JOINS. "Link to Dana Whitfield" beside a
              guest called Dana Whitfield reads as linking her to herself: the
              line names the MEMBER the address belongs to, and the button what
              becomes of the proposal. */}
          {canActOnProposal && p.match && (
            <span className="mt-3 block rounded border border-border bg-recessed px-3 py-2.5" data-member-match>
              <span className="block text-foreground">
                {personHref(p.match.memberId) ? (
                  <Link to={personHref(p.match.memberId)!} className="text-primary no-underline hover:underline">
                    {p.match.name}
                  </Link>
                ) : (
                  p.match.name
                )}{" "}
                is a member with this email address.
              </span>
              <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={busy} onClick={() => void act("link")}>
                Link this proposal to their record
              </button>
            </span>
          )}
        </dd>
        {p.decision && (
          <>
            <dt className="text-foreground-muted">{DECISION_LABEL[p.decision]}</dt>
            <dd className="min-w-0" data-decision>
              {p.decidedAt ? shortDate(new Date(p.decidedAt)) : ""}
              {p.decidedBy ? ` by ${p.decidedBy}` : ""}
              {p.decisionNote && <span className="mt-1 block whitespace-pre-line text-foreground">{p.decisionNote}</span>}
            </dd>
          </>
        )}
      </dl>

      {p.privacyReview === "held" && p.canResolvePrivacy && (
        <ProposalPrivacyReview
          busy={busy}
          onResolve={async (body) => {
            if (await act("privacy", body)) headingRef.current?.focus();
          }}
        />
      )}
      <div role="status">
        {p.privacyReview === "resolved" && (
          <p className="mt-4 text-ui-sm text-foreground-muted">Linked to a record for personal data export and erasure only.</p>
        )}
      </div>
      {canActOnProposal && (
        <div className="mt-4 flex flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
          {p.decision === null && (
            <>
              <button ref={acceptRef} type="button" className="btn btn-primary" disabled={busy} onClick={() => setDeciding("accepted")}>
                Accept
              </button>
              <button ref={declineRef} type="button" className="btn btn-secondary" disabled={busy} onClick={() => setDeciding("declined")}>
                Decline
              </button>
            </>
          )}
          {p.decision === "accepted" && !p.inSpeakers && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act("speakers")}>
              Add to speakers
            </button>
          )}
          {other && (
            <button
              ref={other === "accepted" ? acceptRef : declineRef}
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => setDeciding(other)}
            >
              {other === "accepted" ? "Accept" : "Decline"}
            </button>
          )}
          <button type="button" className="btn btn-destructive btn-sm sm:ml-auto" disabled={busy} onClick={() => void markSpam()}>
            Mark as spam and delete
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 text-ui-sm text-danger">
          {error}
        </p>
      )}

      <section className="mt-8">
        <RecRegion title="Answers" />
        <dl className="text-ui-sm">
          <ProposalAnswerRow label="Summary">
            <span className="whitespace-pre-line">{p.summary}</span>
          </ProposalAnswerRow>
          {p.answers.map((a, i) => (
            <ProposalAnswerRow key={`${a.label}-${i}`} label={a.label}>
              {a.files.length > 0 ? (
                <ul className="m-0 list-none p-0">
                  {a.files.map((f) => (
                    <li key={f.key}>
                      <a href={`${base}/file?key=${encodeURIComponent(f.key)}`} download={f.name} className="text-primary">
                        {f.name}
                      </a>
                      <span className="text-foreground-subtle"> · {kb(f.bytes)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="whitespace-pre-line">{a.text}</span>
              )}
            </ProposalAnswerRow>
          ))}
        </dl>
      </section>

      <DecisionDialog
        decision={deciding}
        title={`${deciding === "declined" ? "Decline" : "Accept"} “${p.title}”`}
        facts={[`Emails ${p.proposer.name}, ${p.proposer.email}`, p.decision && p.decidedAt ? `${DECISION_LABEL[p.decision]} on ${shortDate(new Date(p.decidedAt))}` : null]}
        cancelLabel={p.decision ? `Keep it ${DECISION_LABEL[p.decision].toLowerCase()}` : "Leave it undecided"}
        busy={busy}
        onConfirm={decide}
        onClose={() => setDeciding(null)}
        returnFocusRef={deciding === "declined" ? declineRef : acceptRef}
      />
      {confirmDialog}
    </div>
  );
}

function ProposalAnswerRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-border py-3 last:border-0">
      <dt className="text-ui-xs text-foreground-muted">{label}</dt>
      <dd className="mt-1 min-w-0 text-foreground">{children}</dd>
    </div>
  );
}
