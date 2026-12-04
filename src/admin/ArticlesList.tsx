import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { JOURNAL_TITLE } from "../lib/org";
import type { AdminArticle, AdminIssue, AdminSection } from "./data";
import { issueName } from "../lib/issue-name";
import { BulkBar, BulkBtn } from "./BulkBar";
import { FacetGroup, FacetHeader, ListLayout, ListPager, toggleIn } from "./ListLayout";
import { HarbourTabs } from "./HarbourTabs";
import { ListSearchBar } from "./ListSearchBar";
import { JournalSidebar } from "./SectionRails";
import { StackedCard, StackedCards } from "./StackedCard";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import { useConfirm } from "./useConfirm";
import { ACCESS_LABEL_ADMIN } from "../lib/journal-access";
import { fileDropRef } from "../lib/file-drop";
import { shortDayKey } from "../lib/format";
import { inputCls } from "./field-styles";

// Journal admin, two tabs:
//  • ARTICLES — the hub for finding any of the ~1400 articles: a full-width
//    search plus facets (Access, Issue, and QA state). The Archive Checker is
//    folded in here as the QA dimension — filter to "Has query" to work the
//    problem queue; each reported row shows the reviewer's note and the staff
//    actions (Recheck / Defer) inline, and the side-by-side checker is one
//    click away per article.
//  • ISSUES — issue-level work: create/edit issues; each issue's DOI shows
//    inside it (click in), not on the list rows.
// Same scaffold as every admin list (ListLayout / ListSearchBar / FacetGroup).
//
// 🛑 BOTH TABS STACK (§91). A FRACTIONAL grid squeezes instead of
// overflowing, so "never scrolls sideways" passes on a screen whose first
// column is too narrow to read: check the width, not the scroll.
//
// Seven columns, rendered only from `lg` up (§91); below that the rows are
// StackedCards. Never a sideways-scrolling table: it hides the column that
// decides the row, which here is the QA state the queue is worked by.
const ACOLS = "grid grid-cols-[20px_1.7fr_0.7fr_0.6fr_0.7fr_0.7fr_0.9fr] gap-4";
const PAGE_SIZE = 25;
// Compact control styling for the (dark) bulk-action bar.
// 🛑 `min-h-11` unless the pointer is a mouse, as on `BulkBtn`: the phone
// cards select, so this bar renders at 390px, and a 25px <select> is under the
// §61 floor. The bar is
// dark in both themes, so its fields are dark-scheme controls: the date
// field's calendar glyph and a select's arrow draw light. Its colours are the
// chrome tokens, as BulkBtn's are (ds/patterns.html, Bulk actions): a field on
// chrome is --chrome-field under a --chrome-line outline.
const BULK_SEL = "rounded border border-[var(--chrome-line)] bg-[var(--chrome-field)] px-2 py-1 text-ui-xs text-chrome-fg [color-scheme:dark] disabled:opacity-50 min-h-11 pointer-fine:min-h-auto";

// Archive Checker types (see src/services/archive-checker.ts).
type QaStatus = "approved" | "reported" | "unchecked";
type CheckerArticle = { id: string; status: QaStatus; lastReviewer: string | null; lastReviewedAt: string | null };
type ProblemReport = {
  articleId: string;
  decision: "approved" | "needs_fix" | "recheck" | "deferred";
  comment: string | null;
  reviewerName: string;
  reportedAt: string;
};
type Qa = { status: QaStatus; comment: string | null; reviewer: string | null; reportedAt: string | null; deferred: boolean };

// Access is a CATEGORY, not a state, so it gets a brand/neutral tint: an
// amber "Paywall" beside an amber "Has query" would make a settled editorial
// decision look like a problem. Only the QA column below may use the
// semantic tints.
//
// Labels come from lib/journal-access.ts, which the public journal reads too,
// so staff and members describe the same article in the same words.
const ACCESS_TAG: Record<AdminArticle["access"], { label: string; cls: string }> = {
  open: { label: ACCESS_LABEL_ADMIN.open!, cls: "tag-primary" },
  paywall: { label: ACCESS_LABEL_ADMIN.paywall!, cls: "" },
};
const QA_META: Record<QaStatus, { label: string; cls: string; mark: string }> = {
  approved: { label: "Approved", cls: "tag-good", mark: "✓" },
  reported: { label: "Has query", cls: "tag-warn", mark: "⚠" },
  unchecked: { label: "Unchecked", cls: "", mark: "·" },
};

/** The reviewer's query and the two staff actions on it.
 *
 *  🛑 A SIBLING OF THE ROW, NEVER A CHILD OF IT. On the phone the row is a
 *  card, and the card is one `<a>`; buttons and a second link cannot live
 *  inside it. So both layouts render this underneath their row instead, which
 *  is also how the journal artboard draws it. One copy, because two would
 *  drift — the desktop panel and the phone panel are the same object. */
function QueryPanel({ articleId, info, busy, onAction }: { articleId: string; info: Qa | undefined; busy: boolean; onAction: (decision: "recheck" | "deferred") => void }) {
  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-recessed px-3 py-2 sm:flex-row sm:items-start sm:justify-between">
      <p className="min-w-0 whitespace-pre-wrap text-ui-xs text-foreground-muted">
        <span className="kicker">Query{info?.reviewer ? ` · ${info.reviewer}` : ""}: </span>
        {info?.comment ?? "—"}
      </p>
      <span className="flex shrink-0 flex-wrap items-center gap-1.5">
        <a className="btn btn-ghost px-2 py-0.5 text-ui-xs" href={`/journal/archive-checker?id=${articleId}`} target="_blank" rel="noreferrer">
          Checker ↗
        </a>
        <button type="button" className="btn btn-ghost px-2 py-0.5 text-ui-xs" disabled={busy} onClick={() => onAction("recheck")}>
          Recheck
        </button>
        {!info?.deferred && (
          <button type="button" className="btn btn-ghost px-2 py-0.5 text-ui-xs" disabled={busy} onClick={() => onAction("deferred")}>
            Defer
          </button>
        )}
      </span>
    </div>
  );
}

export function ArticlesList() {
  const navigate = useNavigate();
  // Issues first, and selected by default: the journal is published in
  // issues, and an article is something inside one (§87 is about order). The
  // search bar renders only on the Articles tab, so landing on Issues strands
  // no search box.
  const [view, setView] = useState<"articles" | "issues">("issues");
  const { confirm, confirmDialog } = useConfirm();
  const [articles, setArticles] = useState<AdminArticle[] | null>(null);
  const [issues, setIssues] = useState<AdminIssue[] | null>(null);
  const [sections, setSections] = useState<AdminSection[]>([]);
  const [qa, setQa] = useState<Map<string, Qa> | null>(null); // null = still loading the QA dimension
  const [error, setError] = useState<string | null>(null);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [q, setQ] = useState("");
  const [access, setAccess] = useState<AdminArticle["access"][]>([]);
  const [issueRefs, setIssueRefs] = useState<string[]>([]);
  const [qaStates, setQaStates] = useState<QaStatus[]>([]);
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const [page, setPage] = useState(0);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkDate, setBulkDate] = useState("");

  // Adding an article: which issue, which section, and the PDF itself.
  const [addOpen, setAddOpen] = useState(false);
  const [addIssueId, setAddIssueId] = useState("");
  const [addSectionId, setAddSectionId] = useState("");
  const [addFileName, setAddFileName] = useState<string | null>(null);
  const addPdfRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // The two are separate failures. The articles are the page — a failure
    // there takes the whole screen. The issues are the Issues TAB, the Issue
    // facet and the Add-an-article picker; a failure shown as `{ issues: [] }`
    // would render all three as "No issues yet.", a claim about the journal's
    // whole back catalogue.
    fetch("/api/journal")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((a: { articles: AdminArticle[] }) => setArticles(a.articles))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load the journal"));
    loadJson<{ issues?: AdminIssue[]; sections?: AdminSection[] }>("the issues", "/api/journal/issues")
      .then((iss) => {
        setIssues(iss.issues ?? []);
        setSections(iss.sections ?? []);
      })
      .catch((e: unknown) => setIssuesError(loadMessage(e)));
  }, []);

  // The QA dimension (archive-wide aggregate) loads in parallel and folds in
  // when it lands — the article rows never wait on it.
  useEffect(() => {
    Promise.all([
      fetch("/api/archive-checker/articles").then((r) => (r.ok ? r.json() : { articles: [] })),
      fetch("/api/archive-checker/queue").then((r) => (r.ok ? r.json() : { queue: [] })),
    ])
      .then(([a, qd]: [{ articles: CheckerArticle[] }, { queue: ProblemReport[] }]) => {
        const m = new Map<string, Qa>();
        for (const c of a.articles ?? []) m.set(c.id, { status: c.status, comment: null, reviewer: c.lastReviewer, reportedAt: c.lastReviewedAt, deferred: false });
        for (const p of qd.queue ?? []) m.set(p.articleId, { status: "reported", comment: p.comment, reviewer: p.reviewerName, reportedAt: p.reportedAt, deferred: p.decision === "deferred" });
        setQa(m);
      })
      .catch(() => setQa(new Map())); // QA is best-effort; the rest of the page still works
  }, []);

  /**
   * Add an article from its PDF.
   *
   * It asks for the three things a PDF cannot supply — which issue, which
   * section, and the file — and hands them to the same endpoint the issue page
   * uses. 🛑 Never a one-click "Untitled article" with no issue:
   * `startArticleRebuild`, the only path that can give an article its text,
   * refuses an article outside an issue, so such a row could never become an
   * article. The issue is required because the pipeline lays its work out under
   * the volume and number, and because which issue a paper belongs in is an
   * editorial fact, not something to read off a file.
   */
  const createFromPdf = async () => {
    const file = addPdfRef.current?.files?.[0];
    if (!file || !addIssueId) return;
    setBusy(true);
    setActionError(null);
    try {
      const form = new FormData();
      form.append("pdf", file);
      form.append("issueId", addIssueId);
      if (addSectionId) form.append("sectionId", addSectionId);
      const r = await fetch("/api/journal/from-pdf", { method: "POST", body: form });
      const d = (await r.json()) as { articleId?: string; error?: string };
      if (!r.ok || !d.articleId) throw new Error(d.error ?? "Could not add the article.");
      navigate(`/journal/${d.articleId}`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };


  // Staff queue actions, inline on a reported row: recheck = fixed, back in the
  // volunteers' unchecked pool (clears the query); defer = parked (stays a query,
  // tagged deferred).
  const action = async (articleId: string, comment: string | null, decision: "recheck" | "deferred") => {
    setBusy(true);
    setActionError(null);
    try {
      const r = await fetch("/api/archive-checker/reviews", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ articleId, decision, comment }),
      });
      const d: { review?: { reviewerName: string; createdAt: string; comment: string | null }; error?: string } = await r.json().catch(() => ({}));
      if (!r.ok || !d.review) {
        setActionError(d.error ?? `Couldn't save (HTTP ${r.status})`);
        return;
      }
      setQa((prev) => {
        const m = new Map(prev ?? []);
        if (decision === "recheck") {
          m.set(articleId, { status: "unchecked", comment: null, reviewer: d.review!.reviewerName, reportedAt: d.review!.createdAt, deferred: false });
        } else {
          m.set(articleId, { status: "reported", comment: d.review!.comment, reviewer: d.review!.reviewerName, reportedAt: d.review!.createdAt, deferred: true });
        }
        return m;
      });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  };

  const qaOf = (id: string): Qa | undefined => qa?.get(id);
  const qaStatus = (id: string): QaStatus => qaOf(id)?.status ?? "unchecked";

  const needle = q.trim().toLowerCase();
  // One predicate for the rows AND the facet counts; `over` clears a dimension so
  // a facet's own options still show what adding each would yield (eBay-style).
  const matchArticle = (a: AdminArticle, over: { access?: AdminArticle["access"][]; issueRefs?: string[]; qaStates?: QaStatus[] } = {}): boolean => {
    const ac = over.access ?? access;
    const ir = over.issueRefs ?? issueRefs;
    const qs = over.qaStates ?? qaStates;
    return (
      (ac.length === 0 || ac.includes(a.access)) &&
      (ir.length === 0 || ir.includes(a.issueRef)) &&
      (qs.length === 0 || qs.includes(qaStatus(a.id))) &&
      (needle === "" ||
        a.title.toLowerCase().includes(needle) ||
        a.byline.toLowerCase().includes(needle) ||
        a.issueRef.toLowerCase().includes(needle) ||
        (a.doi ?? "").toLowerCase().includes(needle))
    );
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- matchArticle closes over the deps listed
  const rows = useMemo(() => (articles ?? []).filter((a) => matchArticle(a)), [articles, access, issueRefs, qaStates, q, qa]);
  // Contextual facet counts (eBay-style): each dimension counted with its OWN
  // filter cleared. Built in a single pass and memoised, rather than
  // options × articles predicate calls in render on every keystroke.
  const facetCounts = useMemo(() => {
    const accessBy: Partial<Record<AdminArticle["access"], number>> = {};
    const issueBy: Record<string, number> = {};
    const qaBy: Partial<Record<QaStatus, number>> = {};
    for (const a of articles ?? []) {
      if (matchArticle(a, { access: [] })) accessBy[a.access] = (accessBy[a.access] ?? 0) + 1;
      if (matchArticle(a, { issueRefs: [] })) issueBy[a.issueRef] = (issueBy[a.issueRef] ?? 0) + 1;
      if (qa && matchArticle(a, { qaStates: [] })) {
        const s = qaStatus(a.id);
        qaBy[s] = (qaBy[s] ?? 0) + 1;
      }
    }
    return { accessBy, issueBy, qaBy };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matchArticle/qaStatus close over the deps listed
  }, [articles, access, issueRefs, qaStates, q, qa]);

  // Paginate the filtered rows (like People), so a keystroke does not
  // re-lay-out ~1400 rows. Reset to page 1 when the filter or search changes
  // so you're not stranded on an out-of-range page.
  useEffect(() => setPage(0), [access, issueRefs, qaStates, q, view]);
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const startIdx = safePage * PAGE_SIZE;
  const pageRows = rows.slice(startIdx, startIdx + PAGE_SIZE);

  const kbd = useRowKeyboard(pageRows, { onEnter: (row) => navigate(`/journal/${row.id}`), query: q, setQuery: setQ });

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load the journal: {error}</div>;
  if (articles === null || issues === null) return <div className="p-10 text-ui text-foreground-subtle">Loading journal…</div>;

  const hasFilters = access.length + issueRefs.length + qaStates.length > 0;
  const clearFilters = () => {
    setAccess([]);
    setIssueRefs([]);
    setQaStates([]);
  };
  // Issue facet options: real issues newest-first, "Unassigned" pinned last.
  const refs = [...new Set(articles.map((a) => a.issueRef))].sort((a, b) =>
    a === "Unassigned" ? 1 : b === "Unassigned" ? -1 : b.localeCompare(a, undefined, { numeric: true }),
  );

  // Bulk selection over the currently-filtered rows (like People).
  const rowIds = rows.map((r) => r.id);
  const allSelected = rowIds.length > 0 && rowIds.every((id) => sel.has(id));
  const toggleSel = (id: string) =>
    setSel((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleAll = () =>
    setSel((s) => {
      const n = new Set(s);
      if (rowIds.every((id) => n.has(id))) rowIds.forEach((id) => n.delete(id));
      else rowIds.forEach((id) => n.add(id));
      return n;
    });
  const bulkDelete = async () => {
    const ids = [...sel];
    if (ids.length === 0) return;
    const n = ids.length;
    const many = `${n} article${n === 1 ? "" : "s"}`;
    // 🛑 TYPE-TO-CONFIRM, and what gets typed is the COUNT. This is the most
    // destructive control in the admin — it takes the galleys and the DOI
    // records with the rows, and nothing puts any of it back — and the way it
    // goes wrong is a selection that is bigger than the person thinks it is.
    // Typing the number is the one gate that makes them read the number.
    if (
      !(await confirm({
        title: `Delete ${many}`,
        facts: [
          `${many}, their galleys and their DOI records go.`,
          "Nothing restores them.",
        ],
        typeToConfirm: String(n),
        confirmLabel: `Delete ${many}`,
        cancelLabel: "Keep them",
      }))
    )
      return;
    setBulkBusy(true);
    setActionError(null);
    try {
      const r = await fetch("/api/journal/bulk-delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
      const d = (await r.json()) as { deleted?: number; error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setArticles((prev) => (prev ? prev.filter((a) => !sel.has(a.id)) : prev));
      setSel(new Set());
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Bulk delete failed.");
    } finally {
      setBulkBusy(false);
    }
  };

  // Apply one field-change to all selected articles. Refetches so the rows (and
  // the Issue facet) reflect the change; clears the selection on success.
  const bulkApply = async (patch: { issueId?: string | null; access?: AdminArticle["access"]; sectionId?: string | null; publishedDate?: string }, label: string) => {
    const ids = [...sel];
    if (ids.length === 0) return;
    const many = `${ids.length} article${ids.length === 1 ? "" : "s"}`;
    // No type-gate: every one of these is a field change another apply puts
    // back. The question is only whether the SELECTION is what they think, so
    // the count is in the title and in the button.
    if (
      !(await confirm({
        title: `${label}: ${many}`,
        confirmLabel: label,
        cancelLabel: "Leave them",
      }))
    )
      return;
    setBulkBusy(true);
    setActionError(null);
    try {
      const r = await fetch("/api/journal/bulk-update", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids, patch }) });
      const d = (await r.json()) as { updated?: number; error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      const fresh = await fetch("/api/journal").then((x) => (x.ok ? x.json() : { articles: [] }));
      setArticles(fresh.articles ?? []);
      setSel(new Set());
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Bulk update failed.");
    } finally {
      setBulkBusy(false);
    }
  };

  const sidebar = (
    <>
      <FacetHeader hasFilters={hasFilters} onClear={clearFilters} />
      <FacetGroup
        title="Access"
        items={(["open", "paywall"] as const).map((a) => ({
          id: a,
          label: ACCESS_TAG[a].label,
          checked: access.includes(a),
          count: facetCounts.accessBy[a] ?? 0,
          onToggle: () => setAccess((p) => toggleIn(p, a)),
        }))}
      />
      <FacetGroup
        title="QA status"
        items={(["approved", "reported", "unchecked"] as const).map((s) => ({
          id: s,
          label: QA_META[s].label,
          checked: qaStates.includes(s),
          count: facetCounts.qaBy[s] ?? 0,
          onToggle: () => setQaStates((p) => toggleIn(p, s)),
        }))}
      />
      <FacetGroup
        title="Issue"
        items={refs.map((ref) => ({
          id: ref,
          label: ref,
          checked: issueRefs.includes(ref),
          count: facetCounts.issueBy[ref] ?? 0,
          onToggle: () => setIssueRefs((p) => toggleIn(p, ref)),
        }))}
      />
    </>
  );

  // Section tools sit ABOVE the facets on both tabs, so they stay visible above
  // the long Issue facet list.
  const tools = (
    <>
      <JournalSidebar />
      {/* The rule parts the tools from the facets under them; the Issues tab has none. */}
      {view === "articles" && <hr />}
    </>
  );

  return (
    <ListLayout
      sheet={{ active: access.length + issueRefs.length + qaStates.length, count: rows.length, noun: ["article", "articles"], onClear: clearFilters }}
      tools={tools}
      // 🛑 NULL, not a message. The Issues tab has no facets, and an explainer
      // where the control should simply not be (§83) renders on a phone as a
      // full-width Filters band that opens one line of text. Section tools
      // stay in the rail either way; they are not filters.
      sidebar={view === "articles" ? sidebar : null}
    >
      <div className="flex flex-col gap-3 border-b border-border px-7 py-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-serif text-ui-page font-semibold">Journal</h1>
          <p className="mt-0.5 text-ui-sm text-foreground-subtle">{JOURNAL_TITLE}</p>
        </div>
        <div className="flex items-center gap-2">
          {view === "articles" && (
            <a className="btn btn-ghost px-3 py-1.5 text-ui-xs" href="/journal/archive-checker" target="_blank" rel="noreferrer">
              Archive Checker ↗
            </a>
          )}
          {/* 🛑 ONE WAY TO MAKE AN ISSUE, and it is the wizard. A second button
              creating an EMPTY issue record (volume, number, date and nothing
              else) would be indistinguishable from the real thing, so there is
              none, and no way to create an issue before its PDF exists.
              `createIssue` and POST /api/journal/issues remain for a developer
              who needs one. */}
          {view === "issues" ? (
            <Link to="/journal/add-issue" className="btn btn-primary px-3 py-1.5 text-ui-xs no-underline">
              New issue
            </Link>
          ) : (
            // 🛑 IT DEMOTES ITSELF ONCE THE STRIP IS OPEN. It is a toggle, not
            // a link, so it stays on screen after it fires, and two marine
            // buttons for ONE errand would compete with the strip's own "Add
            // article" submit. `IssueDetail` replaces its trigger; here the
            // trigger also closes the strip, so it stays and steps down.
            <button
              type="button"
              className={`btn ${addOpen ? "btn-secondary" : "btn-primary"} px-3 py-1.5 text-ui-xs`}
              disabled={busy}
              onClick={() => setAddOpen((o) => !o)}
            >
              New article
            </button>
          )}
        </div>
      </div>


      {/* §64 — the ONE strip: the shared tabs, so the journal looks like
          the record it sits beside. */}
      <HarbourTabs
        label="Journal sections"
        value={view}
        onChange={(k) => setView(k as typeof view)}
        items={[
          { key: "issues", label: "Issues", count: issues.length },
          { key: "articles", label: "Articles", count: articles.length },
        ]}
      />

      {/* 🛑 THE PDF IS THE FIRST THING ASKED FOR, and the issue is asked for
          beside it because the pipeline lays its work out under the volume and
          number — and because which issue a paper belongs in is an editorial
          fact, not something readable off a file. Everything else on the
          article comes out of the PDF and is shown for checking on the next
          screen; the DOI is assigned when the PDF is applied. */}
      {view === "articles" && addOpen && (
        <div className="flex flex-col gap-2 border-b border-border bg-surface px-7 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <div data-file-drop ref={fileDropRef} className="file-drop flex flex-wrap items-center gap-2 p-1">
              <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">
                {addFileName ? "Choose a different PDF" : "Choose a PDF"}
                <input
                  type="file"
                  className="sr-only"
                  accept="application/pdf,.pdf"
                  ref={addPdfRef}
                  onChange={(e) => setAddFileName(e.target.files?.[0]?.name ?? null)}
                />
              </label>
              <span className={addFileName ? "mono text-ui-xs text-foreground" : "text-ui-xs text-foreground-muted"}>
                {addFileName ?? "No file chosen"}
              </span>
            </div>
            <select
              className={`${inputCls} w-auto`}
              value={addIssueId}
              onChange={(e) => setAddIssueId(e.target.value)}
              aria-label="Issue"
            >
              <option value="">Which issue…</option>
              {issues.map((i) => (
                <option key={i.id} value={i.id}>
                  {issueName(i)}
                </option>
              ))}
            </select>
            {/* Which issue is required — the pipeline lays its work out under the
                volume and number — so an empty picker is the whole act stopped. */}
            <LoadError message={issuesError} />

            <select
              className={`${inputCls} w-auto`}
              value={addSectionId}
              onChange={(e) => setAddSectionId(e.target.value)}
              aria-label="Section"
            >
              <option value="">No section</option>
              {sections.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary px-3 py-1.5 text-ui-xs"
              disabled={busy || !addFileName || !addIssueId}
              onClick={() => void createFromPdf()}
            >
              {busy ? "Reading…" : "Add article"}
            </button>
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setAddOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {view === "articles" ? (
        <>
          <ListSearchBar
            value={q}
            onChange={setQ}
            onKeyDown={kbd.onSearchKey}
            label="Search articles"
            placeholder="⌕  Search articles by title, author, issue or DOI…"
            hasFilters={hasFilters}
            onClearFilters={clearFilters}
          />
          {actionError && (
            // The danger notice (ds/space.html, Notice): the coral rule down its
            // left on the tint, inset to the bulk bar's edges below it.
            //
            // 🛑 OVER THE BAR IT IS PART OF THE BAR'S GROUP (ds/space.html,
            // "Space between things is set by their relationship"): 8px to the
            // bar, 24px from the search row. `-mb-1` because the bar brings its
            // own 12px. With no bar (a row's query action, the add form) it
            // keeps 12px either side.
            <p role="alert" className={`notice notice-danger mx-7 text-ui-sm ${sel.size > 0 ? "mt-6 -mb-1" : "my-3"}`}>
              {actionError}
            </p>
          )}
          <BulkBar count={sel.size} onClear={() => setSel(new Set())}>
            {/* Assign to issue */}
            <select
              aria-label="Assign selected articles to an issue"
              className={BULK_SEL}
              value=""
              disabled={bulkBusy}
              onChange={(e) => {
                const v = e.target.value;
                e.target.value = "";
                if (!v) return;
                const iss = issues.find((i) => i.id === v);
                bulkApply({ issueId: v === "__none" ? null : v }, v === "__none" ? "Unassign from issue" : `Assign to ${iss ? issueName(iss) : "issue"}`);
              }}
            >
              <option value="" disabled>Assign to issue…</option>
              <option value="__none">— Unassign —</option>
              {issues.map((iss) => <option key={iss.id} value={iss.id}>{issueName(iss)}</option>)}
            </select>
            {/* Access */}
            <select
              aria-label="Set access for selected articles"
              className={BULK_SEL}
              value=""
              disabled={bulkBusy}
              onChange={(e) => {
                const v = e.target.value as "open" | "paywall" | "";
                e.target.value = "";
                if (v === "open" || v === "paywall") bulkApply({ access: v }, `Set access to ${ACCESS_TAG[v].label}`);
              }}
            >
              <option value="" disabled>Set access…</option>
              <option value="open">{ACCESS_TAG.open.label}</option>
              <option value="paywall">{ACCESS_TAG.paywall.label}</option>
            </select>
            {/* Section */}
            {sections.length > 0 && (
              <select
                aria-label="Set section for selected articles"
                className={BULK_SEL}
                value=""
                disabled={bulkBusy}
                onChange={(e) => {
                  const v = e.target.value;
                  e.target.value = "";
                  if (!v) return;
                  const s = sections.find((x) => x.id === v);
                  bulkApply({ sectionId: v === "__none" ? null : v }, v === "__none" ? "Clear section" : `Set section to ${s?.title ?? "section"}`);
                }}
              >
                <option value="" disabled>Set section…</option>
                <option value="__none">— No section —</option>
                {sections.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
              </select>
            )}
            {/* Published date */}
            <span className="inline-flex items-center gap-1.5">
              <input type="date" aria-label="Published date for selected articles" className={BULK_SEL} value={bulkDate} disabled={bulkBusy} onChange={(e) => setBulkDate(e.target.value)} />
              <BulkBtn onClick={() => bulkApply({ publishedDate: bulkDate }, `Set published date to ${bulkDate}`)} disabled={bulkBusy || !bulkDate}>Set date</BulkBtn>
            </span>
            {bulkBusy && <span className="text-ui-xs text-[var(--chrome-dim)]">Working…</span>}
            <BulkBtn onClick={bulkDelete} disabled={bulkBusy} danger>Delete {sel.size}</BulkBtn>
          </BulkBar>
          {/* ── The phone list (§91) ──────────────────────────────────────
              The issue leads, because an article is something inside one and
              that is what the list is grouped by. No figures: an article has no
              numbers on it, and the two tags that DO decide the row — access
              and QA state — are the status slot. A reported article keeps its
              query panel, rendered under the card rather than inside it.

              🛑 THE CARD CARRIES A SELECTION CHECKBOX, so bulk assign / access /
              delete work at every width. See `StackedCard`'s `CardSelect`. */}
          <StackedCards>
            {pageRows.map((a, i) => {
              const tag = ACCESS_TAG[a.access];
              const status = qaStatus(a.id);
              const info = qaOf(a.id);
              const qm = QA_META[status];
              return (
                <div key={a.id}>
                  <StackedCard
                    to={`/journal/${a.id}`}
                    active={kbd.isActive(i)}
                    elRef={kbd.rowRef(i)}
                    select={{ checked: sel.has(a.id), onChange: () => toggleSel(a.id), label: `Select ${a.title}` }}
                    kicker={a.issueRef}
                    title={a.title}
                    qualifiers={[a.byline, a.published, a.doi]}
                    status={
                      <span className="flex flex-wrap gap-1.5">
                        <span className={`tag ${tag.cls}`}>{tag.label}</span>
                        {qa && (
                          <span className={`tag ${qm.cls}`}>
                            {qm.mark} {qm.label}
                            {info?.deferred ? " (deferred)" : ""}
                          </span>
                        )}
                      </span>
                    }
                  />
                  {status === "reported" && (
                    <div className="px-4 pb-3">
                      <QueryPanel articleId={a.id} info={info} busy={busy} onAction={(d) => void action(a.id, info?.comment ?? null, d)} />
                    </div>
                  )}
                </div>
              );
            })}
          </StackedCards>

          {/* `print:block` — paper gets the table, whatever the sheet width
              makes `lg:` resolve to. See StackedCards. */}
          <div className="hidden overflow-x-auto lg:block print:block">
          <div className="min-w-[860px] print:min-w-0">
          <div className={`col-head ${ACOLS} mx-7 border-b border-border py-2.5`}>
            <input type="checkbox" aria-label="Select all articles in view" checked={allSelected} onChange={toggleAll} className="self-center" />
            <span>Article{hasFilters || q ? ` · ${rows.length} of ${articles.length}` : ""}</span>
            <span>Issue</span>
            <span>Access</span>
            <span>QA</span>
            <span>Published</span>
            <span>DOI</span>
          </div>
          {pageRows.map((a, i) => {
            const tag = ACCESS_TAG[a.access];
            const status = qaStatus(a.id);
            const info = qaOf(a.id);
            const qm = QA_META[status];
            const reported = status === "reported";
            return (
              <div
                key={a.id}
                data-row
                ref={kbd.rowRef(i)}
                aria-current={kbd.isActive(i) || undefined}
                className={`mx-7 border-b border-border py-3 transition-colors hover:bg-hover ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
              >
                <div className={`${ACOLS} items-baseline text-ui-sm`}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${a.title}`}
                    checked={sel.has(a.id)}
                    onChange={() => toggleSel(a.id)}
                    className="self-center"
                  />
                  <div className="min-w-0">
                    <Link to={`/journal/${a.id}`} className="block truncate font-semibold text-foreground no-underline hover:text-primary focus-visible:text-primary">
                      {a.title}
                    </Link>
                    <span className="mono block truncate text-ui-xs text-foreground-subtle">{a.byline}</span>
                  </div>
                  <span className="mono text-ui-xs text-foreground-muted">{a.issueRef}</span>
                  <span>
                    <span className={`tag ${tag.cls}`}>{tag.label}</span>
                  </span>
                  <span>
                    {qa ? (
                      <span className={`tag ${qm.cls}`} title={info?.reviewer ? `${qm.label} · ${info.reviewer}` : qm.label}>
                        {qm.mark} {qm.label}
                        {info?.deferred ? " (deferred)" : ""}
                      </span>
                    ) : (
                      <span className="text-ui-xs text-foreground-subtle">…</span>
                    )}
                  </span>
                  <span className="text-ui-xs text-foreground-muted">{a.published}</span>
                  <span className="mono truncate text-ui-xs text-foreground-subtle">{a.doi ?? "—"}</span>
                </div>
                {reported && (
                  <div className="mt-2">
                    <QueryPanel articleId={a.id} info={info} busy={busy} onAction={(d) => void action(a.id, info?.comment ?? null, d)} />
                  </div>
                )}
              </div>
            );
          })}
          </div>
          </div>

          {/* The empty state belongs to NEITHER layout, so it is stated once. */}
          {rows.length === 0 && <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No articles match this filter.</div>}
          {rows.length > PAGE_SIZE && <ListPager total={rows.length} page={safePage} pageSize={PAGE_SIZE} onPage={setPage} />}
        </>
      ) : (
        <>
          {/* No standfirst listing the tab's features (docs/copy-style.md):
              the columns say Issue and DOI; the rows do the rest. */}
          {/* ── The phone list (§91) ──────────────────────────────────────
              Below `lg` the issues are cards. The three FRACTIONAL columns would
              squeeze rather than overflow at 390px, wrapping every issue label to
              three lines without scrolling sideways.

              The date leads: `listIssuesForAdmin` orders by `published_at`
              DESC, and §91 puts whatever the list is sorted by in the kicker.
              The issue's volume and number are not lost with the column: they
              are its name, the card's title. */}
          <StackedCards>
            {issues.map((iss) => (
              <StackedCard
                key={iss.id}
                to={`/journal/issues/${iss.id}`}
                kicker={iss.published ? shortDayKey(iss.published) : "No date"}
                title={issueName(iss)}
                figures={[{ value: iss.articleCount, label: "Articles" }]}
                // 🛑 The Scheduled tag matters MORE on the card: the date has no
                // column heading here, so "1 Mar 2027" alone reads as published.
                // The tag is the only thing saying the public site 404s that
                // issue until the date passes.
                status={iss.published && new Date(iss.published) > new Date() ? <span className="tag">Scheduled</span> : null}
              />
            ))}
          </StackedCards>

          {/* `print:block` — paper gets the table, whatever the sheet width
              makes `lg:` resolve to. See StackedCards. No `overflow-x-auto` or
              `min-w-[…]` around it: these three columns are fractional and
              never need to scroll. */}
          <div className="hidden lg:block print:block">
          <div className="col-head grid grid-cols-[1fr_0.5fr_0.5fr] gap-4 mx-7 border-b border-border py-2.5">
            <span>Issue</span>
            <span>Published</span>
            <span className="text-right">Articles</span>
          </div>
          {issues.map((iss) => (
            <div key={iss.id} className="mx-7 border-b border-border py-3">
              <div className="grid grid-cols-[1fr_0.5fr_0.5fr] items-baseline gap-4 text-ui-sm">
                {/* 44px (§61): it wraps to two lines at 390px, and it is the row's
                    only target. */}
                <Link to={`/journal/issues/${iss.id}`} className="flex min-h-11 items-center font-semibold text-foreground underline-offset-2 hover:text-primary hover:underline">{issueName(iss)}</Link>
                {/* A future date under a column headed "Published" says the
                    opposite of what is true — the public site 404s that issue
                    until the date passes. Same tag EmailsList uses for a
                    future-dated campaign. */}
                <span className="text-ui-xs text-foreground-muted">
                  {iss.published ? shortDayKey(iss.published) : "—"}
                  {iss.published && new Date(iss.published) > new Date() && <span className="tag ml-2 shrink-0">Scheduled</span>}
                </span>
                <span className="mono text-right text-ui-xs text-foreground-muted">{iss.articleCount}</span>
              </div>
            </div>
          ))}
          </div>

          {/* Belongs to NEITHER layout, so it is stated once — same shape as
              the Articles tab above. */}
          {issuesError ? (
            <LoadError message={issuesError} className="px-4 py-12 text-center text-ui-sm text-danger lg:px-7" />
          ) : (
            issues.length === 0 && <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No issues yet.</div>
          )}
        </>
      )}
      {confirmDialog}
    </ListLayout>
  );
}
