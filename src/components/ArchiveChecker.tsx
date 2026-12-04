import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Dialog } from "../admin/Dialog";
import { JOURNAL_TITLE } from "../lib/org";

// Archive Checker workspace (port of the OJS archive-checker plugin).
// Three-pane on desktop: filterable article list / original PDF / converted
// HTML + end-matter. All filters and the open article live in the URL so any
// view is shareable; keyboard-first per docs/keyboard.md (←/→ navigate, A
// approve, R report, Ctrl+Enter submit, Esc cancel, ? shortcuts).

type Status = "approved" | "reported" | "unchecked";
type Decision = "approved" | "needs_fix" | "recheck" | "deferred";

type CheckerArticle = {
  id: string;
  slug: string;
  title: string;
  byline: string;
  issueId: string | null;
  issueLabel: string;
  section: string | null;
  status: Status;
  stale: boolean;
  reviewedByMe: boolean;
  lastReviewer: string | null;
  lastReviewedAt: string | null;
  hasPdf: boolean;
  hasBody: boolean;
};

type Review = { id: string; reviewerName: string; decision: Decision; comment: string | null; createdAt: string; stale: boolean };
type SubmittedReview = Review & { status: Status };

type Detail = {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  byline: string;
  abstract: string | null;
  doi: string | null;
  issueLabel: string;
  issueTitle: string | null;
  section: string | null;
  publishedAt: string | null;
  bodyHtml: string | null;
  endMatter: { notes: number; bios: number; provenance: number };
  references: { text: string; html: string; doi: string | null }[];
  pdfGalleyId: string | null;
  status: Status;
  stale: boolean;
  reviews: Review[];
};

type Filters = { q: string; issue: string; status: Status | ""; section: string; reviewer: "" | "me" | "others" };

const EMPTY: Filters = { q: "", issue: "", status: "", section: "", reviewer: "" };

const STATUS_DOT: Record<Status, string> = { approved: "✓", reported: "⚠", unchecked: "·" };
const STATUS_TINT: Record<Status, string> = { approved: "text-success", reported: "text-warning", unchecked: "text-foreground-subtle" };
const STATUS_TAG: Record<Status, string> = { approved: "tag-good", reported: "tag-warn", unchecked: "" };
const STATUS_WORD: Record<Status, string> = { approved: "Approved", reported: "Reported", unchecked: "Unchecked" };

function readUrl(): { filters: Filters; id: string | null } {
  const p = new URLSearchParams(window.location.search);
  const status = p.get("status");
  const reviewer = p.get("reviewer");
  return {
    filters: {
      q: p.get("q") ?? "",
      issue: p.get("issue") ?? "",
      status: status === "approved" || status === "reported" || status === "unchecked" ? status : "",
      section: p.get("section") ?? "",
      reviewer: reviewer === "me" || reviewer === "others" ? reviewer : "",
    },
    id: p.get("id"),
  };
}

function writeUrl(filters: Filters, id: string | null, push: boolean) {
  const p = new URLSearchParams();
  if (filters.q) p.set("q", filters.q);
  if (filters.issue) p.set("issue", filters.issue);
  if (filters.status) p.set("status", filters.status);
  if (filters.section) p.set("section", filters.section);
  if (filters.reviewer) p.set("reviewer", filters.reviewer);
  if (id) p.set("id", id);
  const url = `${window.location.pathname}${p.size ? `?${p}` : ""}`;
  if (push) window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

// Searchable haystack, lowercased once per article (not per keystroke — the
// pill counts re-evaluate the matcher ~10× per render over ~1,400 rows).
const searchText = (a: CheckerArticle) => `${a.title} ${a.byline} ${a.issueLabel}`.toLowerCase();

const matcherFor = (f: Filters): ((a: CheckerArticle & { search: string }) => boolean) => {
  const q = f.q.toLowerCase();
  return (a) =>
    (!q || a.search.includes(q)) &&
    (!f.issue || a.issueId === f.issue) &&
    (!f.status || a.status === f.status) &&
    (!f.section || a.section === f.section) &&
    (!f.reviewer || (f.reviewer === "me" ? a.reviewedByMe : Boolean(a.lastReviewer) && !a.reviewedByMe));
};

type Row = CheckerArticle & { search: string };

/** `archiveFrom` is the year of the earliest published issue, derived on the
 *  server (services/journal.ts archiveStartYear) and passed in — this is a
 *  client bundle and cannot reach the database. Null renders the sentence
 *  without a year rather than inventing one. */
export default function ArchiveChecker({ archiveFrom }: { archiveFrom: number | null }) {
  const [articles, setArticles] = useState<Row[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reportText, setReportText] = useState("");
  const [submitState, setSubmitState] = useState<"idle" | "busy" | "approved" | "saved">("idle");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [mobilePane, setMobilePane] = useState<"list" | "pdf" | "html">("list");
  const listRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef<HTMLTextAreaElement>(null);
  // The open article at response time may not be the one a slow submit was
  // for; and ←/→ should hold position when the current row leaves the filter.
  const currentIdRef = useRef<string | null>(null);
  const lastIndexRef = useRef(-1);
  // Whoever opened the help dialog, so closing hands focus back to it. There
  // are THREE ways in — two buttons and the `?` key — so this cannot be a
  // static ref on one control. Dialog's own fallback is `document.activeElement`,
  // and its docstring warns that is not dependable across browsers after a
  // click, which is exactly the case here.
  const helpOpenerRef = useRef<HTMLElement | null>(null);

  // Initial load: URL → state, then the worklist.
  useEffect(() => {
    const { filters: f, id } = readUrl();
    setFilters(f);
    setCurrentId(id);
    if (id) setMobilePane("html");
    fetch("/api/archive-checker/articles")
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((d: { articles: CheckerArticle[] }) => setArticles(d.articles.map((a) => ({ ...a, search: searchText(a) }))))
      .catch((e: Error) => setLoadError(e.message));
    const onPop = () => {
      const u = readUrl();
      setFilters(u.filters);
      setCurrentId(u.id);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Load the open article's detail.
  useEffect(() => {
    if (!currentId) {
      setDetail(null);
      return;
    }
    let stale = false;
    setDetailLoading(true);
    setReporting(false);
    setReportText("");
    setSubmitState("idle");
    setSubmitError(null);
    fetch(`/api/archive-checker/articles/${currentId}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { article: Detail }) => {
        if (!stale) setDetail(d.article);
      })
      .catch(() => {
        if (!stale) setDetail(null);
      })
      .finally(() => {
        if (!stale) setDetailLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [currentId]);

  const filtered = useMemo(() => (articles ?? []).filter(matcherFor(filters)), [articles, filters]);
  const currentIndex = currentId ? filtered.findIndex((a) => a.id === currentId) : -1;
  const current = currentIndex >= 0 ? filtered[currentIndex] : (articles ?? []).find((a) => a.id === currentId);

  useEffect(() => {
    currentIdRef.current = currentId;
  }, [currentId]);
  useEffect(() => {
    if (currentIndex >= 0) lastIndexRef.current = currentIndex;
  }, [currentIndex]);

  const setFiltersAndUrl = useCallback(
    (f: Filters) => {
      setFilters(f);
      writeUrl(f, currentId, false);
    },
    [currentId],
  );

  const openArticle = useCallback(
    (id: string | null, pane: "pdf" | "html" = "html") => {
      setCurrentId(id);
      writeUrl(filters, id, true);
      setMobilePane(id ? pane : "list");
    },
    [filters],
  );

  const step = useCallback(
    (delta: number) => {
      if (filtered.length === 0) return;
      // When the open article just left the filter (e.g. approved under the
      // "Unchecked" pill), hold position: → opens the row that took its place.
      const at = currentIndex >= 0 ? currentIndex : Math.min(lastIndexRef.current, filtered.length - 1) + (delta > 0 ? -1 : 0);
      const next = Math.min(filtered.length - 1, Math.max(0, at + delta));
      const target = filtered[next];
      if (target && target.id !== currentId) openArticle(target.id);
    },
    [filtered, currentIndex, currentId, openArticle],
  );

  const surprise = useCallback(() => {
    const pool = (filtered.length ? filtered : (articles ?? [])).filter((a) => a.status === "unchecked");
    if (pool.length === 0) return;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick) openArticle(pick.id);
  }, [filtered, articles, openArticle]);

  const submit = useCallback(
    async (decision: Decision, comment: string | null) => {
      if (!current || submitState === "busy") return;
      const articleId = current.id;
      setSubmitState("busy");
      setSubmitError(null);
      try {
        const r = await fetch("/api/archive-checker/reviews", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ articleId, decision, comment }),
        });
        const data = (await r.json()) as { review?: SubmittedReview; error?: string };
        if (!r.ok || !data.review) throw new Error(data.error ?? `HTTP ${r.status}`);
        const { status } = data.review; // the service derives it (statusOf) — no client copy of the rules
        setArticles(
          (prev) =>
            prev?.map((a) =>
              a.id === articleId
                ? { ...a, status, stale: false, reviewedByMe: true, lastReviewer: data.review!.reviewerName, lastReviewedAt: data.review!.createdAt }
                : a,
            ) ?? null,
        );
        setDetail((d) => (d && d.id === articleId ? { ...d, status, stale: false, reviews: [data.review!, ...d.reviews] } : d));
        // Button confirmation belongs to the article it was pressed on — if a
        // slow response lands after navigating away, don't mark the new one.
        if (currentIdRef.current === articleId) {
          setSubmitState(decision === "approved" ? "approved" : "saved");
          if (decision !== "approved") setReporting(false);
        }
      } catch (e) {
        if (currentIdRef.current === articleId) {
          setSubmitState("idle");
          setSubmitError(e instanceof Error ? e.message : "Failed to save");
        }
      }
    },
    [current, submitState],
  );

  // Keyboard map (skipped while typing, except the report-form pair).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      // While the help dialog is open, only Esc / ? respond — a stray "a"
      // while reading the shortcut list must not record a real approval.
      //
      // 🛑 THE EARLY RETURN IS STILL LOAD-BEARING NOW THAT DIALOG IS INVOLVED.
      // Dialog owns Esc and Tab (it preventDefaults Esc but does NOT stop
      // propagation, so the Escape below still runs and is harmlessly
      // idempotent). It does not own `?`, and — the part that matters — it
      // cannot swallow `a` / `r` / arrows, because those never reach a focus
      // trap: this listener is on `window`. Delete this block and reading the
      // shortcut list would approve the article behind it.
      if (showHelp) {
        if (e.key === "Escape" || e.key === "?") setShowHelp(false);
        return;
      }
      const typing = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      if (typing) {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && el.id === "report-text") {
          e.preventDefault();
          void submit("needs_fix", reportText);
        } else if (e.key === "Escape") {
          (el as HTMLElement).blur();
          setReporting(false);
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        step(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        step(1);
      } else if (e.key === "a" || e.key === "A") {
        if (current && submitState !== "approved") void submit("approved", null);
      } else if (e.key === "r" || e.key === "R") {
        if (current) {
          setReporting(true);
          setTimeout(() => reportRef.current?.focus(), 0);
        }
      } else if (e.key === "?") {
        // Opened by keyboard: focus is genuinely on whatever the reader was on,
        // so activeElement is the right thing to hand it back to.
        helpOpenerRef.current = document.activeElement as HTMLElement | null;
        setShowHelp(true);
      } else if (e.key === "Escape") {
        if (reporting) setReporting(false);
        else if (currentId) openArticle(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, submit, current, currentId, reporting, reportText, showHelp, submitState, openArticle]);

  // Keep the active row visible as ←/→ moves through the list.
  useEffect(() => {
    if (!currentId || !listRef.current) return;
    listRef.current.querySelector(`[data-article-id="${currentId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [currentId]);

  // Contextual pill counts: what the list would show if you clicked that pill,
  // given the other active filters (the original plugin's behaviour).
  const countWith = useCallback((patch: Partial<Filters>) => (articles ?? []).filter(matcherFor({ ...filters, ...patch })).length, [articles, filters]);

  const issues = useMemo(() => {
    const seen = new Map<string, string>();
    for (const a of articles ?? []) if (a.issueId && !seen.has(a.issueId)) seen.set(a.issueId, a.issueLabel);
    return [...seen.entries()];
  }, [articles]);
  const sections = useMemo(() => [...new Set((articles ?? []).map((a) => a.section).filter((s): s is string => Boolean(s)))], [articles]);

  const totals = useMemo(() => {
    const t = { approved: 0, reported: 0, unchecked: 0, total: 0 };
    for (const a of articles ?? []) {
      t[a.status] += 1;
      t.total += 1;
    }
    return t;
  }, [articles]);

  if (loadError) {
    return (
      <div className="py-16 text-center">
        <p className="text-foreground-muted">Couldn't load the archive: {loadError}</p>
      </div>
    );
  }
  if (!articles) {
    return (
      <div className="py-16 text-center" aria-busy="true">
        <p className="mono text-caption tracking-[0.12em] text-foreground-subtle">LOADING THE ARCHIVE…</p>
      </div>
    );
  }

  const pill = (label: string, active: boolean, count: number, onClick: () => void) => (
    <button
      key={label}
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`min-h-11 rounded-full border px-2.5 py-0.5 text-caption transition-colors pointer-fine:min-h-0 ${
        active ? "border-foreground bg-foreground text-background" : count === 0 ? "border-border text-foreground-subtle" : "border-border text-foreground-muted hover:bg-surface"
      }`}
    >
      {label} <span className="mono text-kicker">{count}</span>
    </button>
  );

  const sidebar = (
    <aside className={`${mobilePane === "list" ? "flex" : "hidden"} h-full min-h-0 flex-col gap-3 lg:flex`} aria-label="Article list and filters">
      <div>
        <div className="flex items-center justify-between">
          <h1 className="mono text-kicker tracking-[0.14em] text-foreground-subtle">ARCHIVE CHECKER</h1>
          <button
            type="button"
            className="btn-link pm-control text-caption"
            onClick={(e) => {
              helpOpenerRef.current = e.currentTarget;
              setShowHelp(true);
            }}
          >
            What to check
          </button>
        </div>
        {/* Progress thermometer: sage approved, gold reported, grey unchecked, each
            part its share of the width. Gold is gold-800, as its text is: gold-300
            alone on a light ground is 1.5:1 (ds/colour.html). Sage-700 beside
            gold-800 is 1.4:1, under the 3:1 graphical floor, so a 2px gap in the
            page colour separates the parts. */}
        <div className="mt-2 flex h-1.5 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={`${totals.approved} approved, ${totals.reported} reported, ${totals.unchecked} unchecked of ${totals.total}`}>
          {totals.approved > 0 && <div className="basis-0 bg-success" style={{ flexGrow: totals.approved }} />}
          {totals.reported > 0 && <div className="basis-0 bg-warning" style={{ flexGrow: totals.reported }} />}
          {(totals.unchecked > 0 || totals.total === 0) && <div className="basis-0 bg-border" style={{ flexGrow: totals.unchecked || 1 }} />}
        </div>
        <p className="mt-1 text-caption text-foreground-subtle">
          {totals.approved} approved · {totals.reported} reported · {totals.unchecked} unchecked of {totals.total}
        </p>
      </div>

      <div className="flex gap-2">
        <input
          type="search"
          placeholder="Search title or author…"
          aria-label="Search articles"
          value={filters.q}
          onChange={(e) => setFiltersAndUrl({ ...filters, q: e.target.value })}
          className="field w-full text-caption"
        />
        <button type="button" className="btn btn-ghost min-w-11 shrink-0 px-2.5 pointer-fine:min-w-0" title="Surprise me: open a random unchecked article" onClick={surprise}>
          🎲
        </button>
      </div>

      <select
        aria-label="Filter by issue"
        value={filters.issue}
        onChange={(e) => setFiltersAndUrl({ ...filters, issue: e.target.value })}
        className="field w-full text-caption"
      >
        <option value="">All issues</option>
        {issues.map(([id, label]) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>

      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Status filters">
        {(["approved", "reported", "unchecked"] as const).map((s) =>
          pill(
            s === "approved" ? "Approved" : s === "reported" ? "Reported" : "Unchecked",
            filters.status === s,
            countWith({ status: s }),
            () => setFiltersAndUrl({ ...filters, status: filters.status === s ? "" : s }),
          ),
        )}
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Section and reviewer filters">
        {sections.map((s) => pill(s, filters.section === s, countWith({ section: s }), () => setFiltersAndUrl({ ...filters, section: filters.section === s ? "" : s })))}
        {pill("By me", filters.reviewer === "me", countWith({ reviewer: "me" }), () => setFiltersAndUrl({ ...filters, reviewer: filters.reviewer === "me" ? "" : "me" }))}
        {pill("By others", filters.reviewer === "others", countWith({ reviewer: "others" }), () =>
          setFiltersAndUrl({ ...filters, reviewer: filters.reviewer === "others" ? "" : "others" }),
        )}
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto border-t border-border" role="list" aria-label="Articles">
        {filtered.map((a) => (
          <button
            key={a.id}
            type="button"
            role="listitem"
            data-article-id={a.id}
            onClick={() => openArticle(a.id)}
            aria-current={a.id === currentId ? "true" : undefined}
            className={`block w-full border-b border-border px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${
              a.id === currentId ? "bg-surface" : "hover:bg-surface"
            }`}
          >
            <span className="flex gap-2">
              <span aria-hidden="true" className={`mono w-3 shrink-0 ${STATUS_TINT[a.status]}`}>
                {STATUS_DOT[a.status]}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-caption leading-snug">{a.title}</span>
                <span className="block truncate text-caption text-foreground-subtle">
                  {a.issueLabel}
                  {a.byline ? ` · ${a.byline}` : ""}
                  {a.stale ? " · approval stale" : ""}
                </span>
              </span>
            </span>
          </button>
        ))}
        {filtered.length === 0 && <p className="px-2 py-6 text-center text-caption text-foreground-subtle">Nothing matches these filters.</p>}
      </div>
      <p className="text-caption text-foreground-subtle">
        {currentIndex >= 0 ? `${currentIndex + 1}/${filtered.length}` : `${filtered.length} articles`} ·{" "}
        <button
          type="button"
          className="underline decoration-dotted underline-offset-2"
          onClick={(e) => {
            helpOpenerRef.current = e.currentTarget;
            setShowHelp(true);
          }}
        >
          keyboard shortcuts <kbd className="mono text-kicker">?</kbd>
        </button>
      </p>
    </aside>
  );

  // A status is a tag (global.css `.tag`): sentence case, the hue's fill, its
  // mark beside the word so the state never rests on colour alone.
  const statusBadge = current && (
    <span className={`tag shrink-0 ${STATUS_TAG[current.status]}`}>
      {STATUS_DOT[current.status]} {current.stale ? "Approval stale" : STATUS_WORD[current.status]}
    </span>
  );

  const detailPane = current ? (
    <section className="flex h-full min-h-0 flex-col" aria-label="Article under review">
      <div className="flex flex-wrap items-center gap-2 border-b-2 border-foreground pb-2">
        <button type="button" className="btn btn-ghost px-2 py-1 text-caption lg:hidden" onClick={() => openArticle(null)}>
          ← List
        </button>
        <h2 className="min-w-0 flex-1 truncate font-serif text-body" title={current.title}>
          {current.title}
        </h2>
        {statusBadge}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="btn btn-ghost px-2.5 py-1 text-caption"
            onClick={() => {
              setReporting(true);
              setTimeout(() => reportRef.current?.focus(), 0);
            }}
          >
            Report problem <kbd className="mono ml-1 text-kicker text-foreground-subtle">R</kbd>
          </button>
          <button
            type="button"
            className="btn btn-primary px-2.5 py-1 text-caption"
            disabled={submitState === "busy" || submitState === "approved"}
            onClick={() => void submit("approved", null)}
          >
            {submitState === "approved" ? "Approved ✓" : "Approve"} {submitState !== "approved" && <kbd className="mono ml-1 text-kicker opacity-70">A</kbd>}
          </button>
          <button
            type="button"
            aria-label="Close article"
            title="Close (Esc)"
            className="hidden px-1.5 text-body leading-none text-foreground-subtle hover:text-foreground lg:block"
            onClick={() => openArticle(null)}
          >
            ×
          </button>
        </div>
      </div>

      {submitError && (
        <p role="alert" className="notice notice-danger mt-2 text-caption">
          {submitError}
        </p>
      )}

      {reporting && (
        <form
          className="mt-2 border border-border bg-surface p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit("needs_fix", reportText);
          }}
        >
          <label className="field-label block" htmlFor="report-text">
            What's wrong?
          </label>
          <textarea
            id="report-text"
            ref={reportRef}
            value={reportText}
            onChange={(e) => setReportText(e.target.value)}
            rows={3}
            maxLength={5000}
            className="field mt-1 w-full text-caption"
            placeholder="e.g. references mixed into the notes; text garbled from p.4"
          />
          <div className="mt-2 flex items-center gap-2">
            <button type="submit" className="btn btn-primary px-2.5 py-1 text-caption" disabled={submitState === "busy" || !reportText.trim()}>
              {submitState === "saved" ? "Saved ✓" : "Submit report"}
            </button>
            <button type="button" className="btn btn-ghost px-2.5 py-1 text-caption" onClick={() => setReporting(false)}>
              Cancel
            </button>
            <span className="text-caption text-foreground-subtle">
              <kbd className="mono">Ctrl</kbd>+<kbd className="mono">Enter</kbd> to submit · <kbd className="mono">Esc</kbd> to cancel
            </span>
          </div>
        </form>
      )}

      <div className="mt-2 flex gap-1 lg:hidden" role="tablist" aria-label="Pane">
        {(["pdf", "html"] as const).map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={mobilePane === p}
            className={`flex-1 border px-2 py-1 text-caption ${mobilePane === p ? "border-foreground bg-foreground text-background" : "border-border"}`}
            onClick={() => setMobilePane(p)}
          >
            {p === "pdf" ? "Original PDF" : "HTML version"}
          </button>
        ))}
      </div>

      <div className="mt-2 grid min-h-0 flex-1 gap-3 lg:grid-cols-2">
        <div className={`${mobilePane === "pdf" ? "flex" : "hidden"} min-h-0 flex-col lg:flex`}>
          <div className="mono pb-1 text-kicker tracking-[0.12em] text-foreground-subtle">ORIGINAL PDF</div>
          {detail?.pdfGalleyId ? (
            <iframe src={`/api/journal/galley/${detail.pdfGalleyId}`} title={`Original PDF: ${current.title}`} className="min-h-0 w-full flex-1 border border-border bg-white" />
          ) : (
            <div className="flex flex-1 items-center justify-center border border-border text-caption text-foreground-subtle">
              {detailLoading ? "Loading…" : "No PDF galley for this article."}
            </div>
          )}
        </div>

        <div className={`${mobilePane === "html" || mobilePane === "list" ? "flex" : "hidden"} min-h-0 flex-col lg:flex`}>
          <div className="mono pb-1 text-kicker tracking-[0.12em] text-foreground-subtle">HTML VERSION</div>
          <div className="checker-body min-h-0 flex-1 overflow-y-auto border border-border px-4 py-3">
            {detailLoading && <p className="text-caption text-foreground-subtle">Loading…</p>}
            {detail && (
              <>
                <header className="border-b border-border pb-3">
                  <p className="mono text-kicker tracking-[0.1em] text-foreground-subtle">
                    {detail.issueLabel}
                    {detail.section ? ` · ${detail.section}` : ""}
                    {detail.publishedAt ? ` · ${detail.publishedAt}` : ""}
                  </p>
                  <h3 className="mt-1 font-serif text-lede leading-tight">{detail.title}</h3>
                  {detail.subtitle && <p className="mt-1 text-small text-foreground-muted">{detail.subtitle}</p>}
                  {detail.byline && <p className="mt-1 text-caption">{detail.byline}</p>}
                  {detail.doi && (
                    <p className="mt-1 text-caption">
                      <a className="text-primary" href={`https://doi.org/${detail.doi}`} target="_blank" rel="noreferrer">
                        doi.org/{detail.doi}
                      </a>
                    </p>
                  )}
                  {detail.abstract && <p className="mt-2 text-caption italic text-foreground-muted">{detail.abstract}</p>}
                </header>
                {detail.bodyHtml ? (
                  // Stored clean (sanitised at import; admin editor is staff-only) — same trust as the public reader.
                  <div className="article-body" dangerouslySetInnerHTML={{ __html: detail.bodyHtml }} />
                ) : (
                  <p className="mt-3 text-caption text-foreground-subtle">No HTML version: this article only has the PDF.</p>
                )}

                <section className="mt-6 border-t-2 border-foreground pt-3" aria-label="End-matter classification">
                  <h4 className="mono text-kicker tracking-[0.12em] text-foreground-subtle">END-MATTER CLASSIFICATION</h4>
                  <p className="mt-1 text-caption text-foreground-muted">
                    Author bios ({detail.endMatter.bios}) · Notes ({detail.endMatter.notes}) · Provenance ({detail.endMatter.provenance}) · References (
                    {detail.references.length}
                    {detail.references.filter((r) => r.doi).length ? `, ${detail.references.filter((r) => r.doi).length} with DOI` : ""})
                  </p>
                  {detail.references.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-caption text-foreground-muted">References ({detail.references.length})</summary>
                      <ol className="mt-2 list-decimal space-y-1 pl-5 text-caption text-foreground-muted">
                        {detail.references.map((r, i) => (
                          <li key={i}>
                            <span dangerouslySetInnerHTML={{ __html: r.html }} />
                            {r.doi && (
                              <>
                                {" "}
                                <a className="text-primary" href={`https://doi.org/${r.doi}`} target="_blank" rel="noreferrer">
                                  {r.doi}
                                </a>
                              </>
                            )}
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </section>

                {detail.reviews.length > 0 && (
                  <section className="mt-5 border-t border-border pt-3" aria-label="Review history">
                    <h4 className="mono text-kicker tracking-[0.12em] text-foreground-subtle">REVIEW HISTORY</h4>
                    <ul className="mt-2 space-y-1.5">
                      {detail.reviews.map((r) => (
                        <li key={r.id} className="text-caption text-foreground-muted">
                          <span className={r.decision === "approved" ? "text-success" : r.decision === "needs_fix" ? "text-warning" : ""}>
                            {r.decision.replace("_", " ")}
                          </span>{" "}
                          · {r.reviewerName}, {new Date(r.createdAt).toLocaleDateString("en-GB")}
                          {r.stale ? " (content changed since)" : ""}
                          {r.comment ? <span className="block pl-3 text-foreground">{r.comment}</span> : null}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <p className="mt-5 border-t border-border pt-3 text-caption">
                  <a className="btn-link" href={`/journal/${detail.slug}`} target="_blank" rel="noreferrer">
                    View this article on the site
                  </a>
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  ) : (
    <section className="hidden h-full flex-col items-center justify-center text-center lg:flex" aria-label="No article open">
      <p className="text-xl text-foreground-muted">Pick an article to check</p>
      <p className="mt-2 max-w-sm text-caption text-foreground-subtle">
        Compare the original PDF with the converted HTML, then approve or report a problem. Try{" "}
        <button type="button" className="underline decoration-dotted underline-offset-2" onClick={surprise}>
          surprise me
        </button>{" "}
        for a random unchecked article.
      </p>
      <p className="mt-3 text-caption text-foreground-subtle">
        <kbd className="mono">←</kbd>/<kbd className="mono">→</kbd> navigate · <kbd className="mono">A</kbd> approve · <kbd className="mono">R</kbd> report ·{" "}
        <kbd className="mono">?</kbd> all shortcuts
      </p>
    </section>
  );

  return (
    <div className="grid h-[calc(100vh-120px)] min-h-[480px] gap-4 pt-3 lg:grid-cols-[290px_minmax(0,1fr)]">
      {sidebar}
      <div className={`${mobilePane === "list" ? "hidden" : "block"} h-full min-h-0 lg:block`}>{detailPane}</div>

      {/* 🛑 THE SHORTCUTS PANEL IS A REAL DIALOG: Dialog takes focus, traps
          Tab, returns focus on close and locks body scroll. A hand-rolled
          `aria-modal` div would announce a modal while the virtual cursor and
          Tab stayed on the article underneath. None of that is re-implemented
          here. */}
      <Dialog
        open={showHelp}
        onClose={() => setShowHelp(false)}
        title="Help check the archive"
        size="confirm"
        returnFocusRef={helpOpenerRef}
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => setShowHelp(false)}>
            Close <kbd className="mono ml-1 text-kicker">Esc</kbd>
          </button>
        }
      >
        <p className="text-caption text-foreground-muted">
          {archiveFrom ? <>Every issue of <em>{JOURNAL_TITLE}</em> back to {archiveFrom} was converted</> : <><em>{JOURNAL_TITLE}</em> was converted</>} from PDF scans to
          readable HTML. Your job: open an article, compare the HTML against the original PDF, and either approve it or report what's wrong:
          metadata, missing or garbled text, content from a neighbouring article, references or notes in the wrong place.
        </p>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-caption">
          {(
            [
              ["← / →", "Previous / next article"],
              ["A", "Approve"],
              ["R", "Report a problem"],
              ["Ctrl+Enter", "Submit the report"],
              ["Esc", "Cancel / close"],
              ["?", "This help"],
            ] as const
          ).map(([k, v]) => (
            <div key={k} className="contents">
              <dt>
                <kbd className="mono text-caption">{k}</kbd>
              </dt>
              <dd className="text-foreground-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </Dialog>
    </div>
  );
}
