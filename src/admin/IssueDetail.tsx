import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { ACCESS_LABEL_ADMIN } from "../lib/journal-access";
import { importedNote } from "../lib/journal-stats";
import { DOI_TAG, doiTag, DOI_TAG_CLASS } from "../lib/journal-doi";
import { groupTocBySection } from "../lib/journal-toc";
import { issueName, issueRef } from "../lib/issue-name";

import { Chip } from "./Chip";
import type { AdminArticle, AdminIssueFull, IssueArticle, Me } from "./data";
import { DoiFailed } from "./DoiFailed";
import { inputCls, lbl, pillBoxCls } from "./field-styles";
import { HarbourTabs, type TabItem } from "./HarbourTabs";
import { IssueCalls } from "./IssueCalls";
import { ListSearchBar } from "./ListSearchBar";
import { PersonPicker } from "./PersonPicker";
import { ReorderableList } from "./ReorderableList";
import { SaveButton, useSaveFlash } from "./SaveButton";
import { Status } from "./Status";
import { useConfirm } from "./useConfirm";
import { loadJson, LoadError, loadMessage } from "./useLoad";
import { fileDropRef } from "../lib/file-drop";

// Journal issue record, in three tabs as an event's record is: Details (the
// metadata, the issue's own Crossref DOI, and deleting it), Emails (the calls
// for contributions its Submissions close date schedules) and Articles (which
// articles belong to it, in order, and adding more). Reads :id from the URL.

const ISSUE_TABS = ["details", "emails", "articles"] as const;
type IssueTab = (typeof ISSUE_TABS)[number];
const isIssueTab = (v: string | null): v is IssueTab => ISSUE_TABS.some((t) => t === v);

export function IssueDetail({ me }: { me: Me }) {
  const { id } = useParams();
  const navigate = useNavigate();
  /** Which tab is open. In the URL so a link can point at one (a scheduled
   *  email opens Emails), Back works across them, and a reload stays put. */
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab");
  const tab: IssueTab = isIssueTab(tabParam) ? tabParam : "details";
  const setTab = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === "details") next.delete("tab");
    else next.set("tab", key);
    // A push, not a replace: Back works ACROSS tabs.
    setParams(next);
  };
  const [issue, setIssue] = useState<AdminIssueFull | null | "missing">(null);
  const [allArticles, setAllArticles] = useState<AdminArticle[]>([]);
  const [allArticlesError, setAllArticlesError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { saved, flash } = useSaveFlash();
  const [error, setError] = useState<string | null>(null);
  // Per-action failures. NOT `error` — that is the load failure and replaces
  // the whole page, so a refused save routed through it would lose the form.
  const [saveError, setSaveError] = useState<string | null>(null);
  const [articlesError, setArticlesError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [addQ, setAddQ] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  /**
   * Which way of adding an article is open.
   *
   * 🛑 "pdf" IS THE DEFAULT AND "manual" IS NOT A CONVENIENCE. The layout model
   * classifies by font: a title must be sans bold at 14pt or more, and a serif
   * title fails the audit outright with "no title line found" — the shape of PDF
   * an office is most likely to produce by exporting from Word. So one road is
   * "the PDF is good, let the pipeline read it" and the other is "the PDF is not
   * co-operating, do it by hand", and both have to be visible.
   */
  const [adding, setAdding] = useState<null | "pdf" | "manual">(null);
  const [newSectionId, setNewSectionId] = useState("");
  const [newFileName, setNewFileName] = useState<string | null>(null);
  const [sections, setSections] = useState<{ id: string; title: string }[]>([]);
  const [sectionsError, setSectionsError] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const newTitleRef = useRef<HTMLInputElement>(null);
  const newPdfRef = useRef<HTMLInputElement>(null);
  // Focus follows the click that revealed the field — without it a keyboard user
  // is stranded on a button that has just been replaced. Done with a ref rather
  // than autoFocus, which jsx-a11y rightly refuses.
  useEffect(() => {
    if (adding === "manual") newTitleRef.current?.focus();
  }, [adding]);
  // Content stats (last 12 months) — best-effort side data; absent = shown as nothing.
  const [usage, setUsage] = useState<{ pageViews: number; fulltextViews: number; issuePdfViews: number; importedBefore: string | null } | null>(null);

  const loadIssue = () =>
    fetch(`/api/journal/issues/${id}`)
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { issue: AdminIssueFull } | null) => setIssue(d ? d.issue : "missing"))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load the issue"));

  useEffect(() => {
    loadIssue();
    fetch(`/api/journal/issues/${id}/usage`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { usage?: { pageViews: number; fulltextViews: number; issuePdfViews: number; importedBefore: string | null } } | null) => d?.usage && setUsage(d.usage))
      .catch(() => {});
    // 🛑 Each of the three fed a SEARCH or a PICKER, and an empty one of those
    // answers the question rather than declining it: "no article by that name",
    // "this issue has no sections", "the Society has no members to edit it".
    loadJson<{ articles?: AdminArticle[] }>("the articles", "/api/journal")
      .then((d) => {
        setAllArticles(d.articles ?? []);
        setAllArticlesError(null);
      })
      .catch((e: unknown) => setAllArticlesError(loadMessage(e)));
    // Sections, for filing a newly added article. They decide the paywall
    // default, so they are asked for at the same moment as the PDF.
    loadJson<{ sections?: { id: string; title: string }[] }>("the sections", "/api/journal/issues")
      .then((d) => {
        setSections(d.sections ?? []);
        setSectionsError(null);
      })
      .catch((e: unknown) => setSectionsError(loadMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const inIssueIds = useMemo(() => new Set(issue && issue !== "missing" ? issue.articles.map((a) => a.id) : []), [issue]);
  const addMatches = useMemo(() => {
    const n = addQ.trim().toLowerCase();
    if (n.length < 2) return [];
    return allArticles.filter((a) => !inIssueIds.has(a.id) && `${a.title} ${a.byline}`.toLowerCase().includes(n)).slice(0, 8);
  }, [addQ, allArticles, inIssueIds]);

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load the issue: {error}</div>;
  if (issue === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (issue === "missing") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        Issue not found.{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate("/journal")}>
          Back to the journal
        </button>
      </div>
    );
  }

  const iss = issue;
  // Consecutive same-section runs, numbered continuously across the issue — the
  // public TOC's helper, so the two lists never diverge on what a section is.
  const articleGroups = groupTocBySection(iss.articles);
  // "Emails", not "Scheduled emails": three short labels stay a strip on a
  // phone, where a label the length of "Find a therapist" sends a strip to the
  // record's chooser (ds/components.html).
  const tabs: TabItem[] = [
    { key: "details", label: "Details", panelId: "tabpanel-details" },
    { key: "emails", label: "Emails", panelId: "tabpanel-emails" },
    { key: "articles", label: "Articles", count: iss.articles.length, panelId: "tabpanel-articles" },
  ];
  // 🛑 FUNCTIONAL, NOT `{ ...iss, ...patch }`. `iss` is this render's issue: two
  // fields committing in one React batch would both spread the same stale object
  // and the first write would vanish with no error. A patch derived from the
  // issue (the editor pills) passes a function, so it reads the issue it is
  // about to replace rather than the one the render closed over.
  const set = (patch: Partial<AdminIssueFull> | ((d: AdminIssueFull) => Partial<AdminIssueFull>)) =>
    setIssue((d) => (d && d !== "missing" ? { ...d, ...(typeof patch === "function" ? patch(d) : patch) } : d));
  const label = issueName(iss);

  // Editors are stored as a comma-separated string but edited as pills (search the
  // managed authors or type any name), matching the article author / event
  // organiser pickers. The × on a pill removes it.
  const namesOf = (editors: string) => editors.split(",").map((s) => s.trim()).filter(Boolean);
  const editorNames = namesOf(iss.editors);
  const setEditors = (next: (names: string[]) => string[]) => set((d) => ({ editors: next(namesOf(d.editors)).join(", ") }));
  const addEditor = (name: string) => {
    const n = name.trim();
    if (!n) return;
    setEditors((names) => (names.some((e) => e.toLowerCase() === n.toLowerCase()) ? names : [...names, n]));
  };
  const removeEditor = (name: string) => setEditors((names) => names.filter((e) => e !== name));

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const r = await fetch(`/api/journal/issues/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ volume: iss.volume, number: iss.number, title: iss.title, editors: iss.editors, publishedDate: iss.publishedDate, submissionsCloseDate: iss.submissionsCloseDate }),
      });
      const d = (await r.json()) as { issue?: AdminIssueFull; error?: string };
      if (!r.ok || !d.issue) throw new Error(d.error ?? `HTTP ${r.status}`);
      setIssue(d.issue);
      flash();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t save the issue.");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setDeleteError(null);
    try {
      const r = await fetch(`/api/journal/issues/${id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      navigate("/journal");
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Couldn’t delete the issue.");
    }
  };

  /**
   * Create an article in this issue and go straight to it, where its PDF is
   * uploaded. The title is asked for here because the rebuild checks the PDF
   * against it — that is the check that catches the wrong file.
   */
  const createInIssue = async () => {
    setCreating(true);
    try {
      const res = await fetch("/api/journal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle.trim(), issueId: iss.id }),
      });
      const body = (await res.json()) as { id?: string; error?: string };
      if (!res.ok || !body.id) throw new Error(body.error ?? "Could not create the article.");
      navigate(`/journal/${body.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  /**
   * Add an article by uploading its PDF.
   *
   * 🛑 ONE REQUEST. The record and its build are created together server-side,
   * because a record without a build running is a junk row — and the build has
   * an everyday reason to fail, the single global slot it shares with
   * whole-issue builds. Orchestrating it from here would strand an "Untitled
   * article" in the issue every time somebody else was publishing.
   */
  const createFromPdf = async () => {
    const file = newPdfRef.current?.files?.[0];
    if (!file) return;
    setCreating(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("pdf", file);
      form.append("issueId", iss.id);
      if (newSectionId) form.append("sectionId", newSectionId);
      const res = await fetch("/api/journal/from-pdf", { method: "POST", body: form });
      const body = (await res.json()) as { articleId?: string; error?: string };
      if (!res.ok || !body.articleId) throw new Error(body.error ?? "Could not add the article.");
      // Straight to the article, where the panel picks the running build up and
      // shows what was read for checking.
      navigate(`/journal/${body.articleId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  /**
   * The issue's running order, as the person dragged it.
   *
   * 🛑 WITHIN A SECTION, NOT ACROSS ONE. `groupTocBySection` collapses
   * CONSECUTIVE runs of a section, so an order that interleaved Articles and
   * Book Reviews would draw both headings twice; each section is its own list
   * for that reason, and the service refuses a split section anyway. Moving an
   * article to a different section is a different act, and it is on the
   * article's own page.
   *
   * 🛑 THE WHOLE ISSUE GOES IN ONE REQUEST, not the group that moved. The
   * server writes a single run of positions across the issue, so it has to see
   * the issue.
   */
  const reorderArticles = async (groupIndex: number, next: IssueArticle[]) => {
    const ids = articleGroups.flatMap((g, i) => (i === groupIndex ? next : g.entries.map((e) => e.entry)).map((a) => a.id));
    setArticlesError(null);
    try {
      const r = await fetch(`/api/journal/issues/${iss.id}/articles`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      const body = (await r.json()) as { issue: AdminIssueFull };
      setIssue(body.issue);
    } catch (e) {
      setArticlesError(e instanceof Error ? e.message : "Couldn’t change the order.");
    }
  };

  // Add/remove an article ↔ this issue by patching the article's issueId.
  const setArticleIssue = async (articleId: string, issueId: string | null) => {
    setArticlesError(null);
    try {
      const r = await fetch(`/api/journal/${articleId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ issueId }) });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      loadIssue();
      if (issueId === null) setAddQ("");
    } catch (e) {
      setArticlesError(e instanceof Error ? e.message : "Couldn’t move the article.");
    }
  };

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Journal / Issues /{" "}
          {/* §61: a control, not a word in the breadcrumb — and the sweep's
              running-text exemption deliberately does not cover it, because
              that exemption is for a bare <a> and this is a <button>. */}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/journal")}>← back</button>{" "}
          / <span className="text-foreground">{label}</span>
        </span>
      </div>

      <div className="border-b border-border px-7 pb-5 pt-6">
        <h1 className="font-serif text-ui-page font-semibold">{label}</h1>
        {usage && (
          <div className="mono mt-1 text-ui-xs text-foreground-subtle">
            {usage.pageViews.toLocaleString("en-GB")} page views · {usage.fulltextViews.toLocaleString("en-GB")} full-text views
            {usage.issuePdfViews > 0 ? ` · ${usage.issuePdfViews.toLocaleString("en-GB")} issue PDFs` : ""} · last 12 months
            {usage.importedBefore ? ` · ${importedNote(usage.importedBefore)}` : ""}
          </div>
        )}
      </div>

      {/* Three short labels, so a strip at every width (HarbourTabs). */}
      <HarbourTabs items={tabs} value={tab} onChange={setTab} label="Issue record" />
      <div id={`tabpanel-${tab}`} role="tabpanel" aria-label={tabs.find((t) => t.key === tab)?.label ?? "Issue record"} tabIndex={-1} className="focus:outline-none">
        {tab === "details" && (
          <>
            {/* Metadata. No kicker: the tab names it. */}
            <section className="max-w-[680px] px-7 py-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5">
                  <span className={lbl}>Volume</span>
                  <input type="number" min={1} step={1} className={inputCls} value={iss.volume ?? ""} onChange={(e) => set({ volume: e.target.value === "" ? null : Math.trunc(Math.abs(Number(e.target.value))) || null })} />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={lbl}>Number</span>
                  <input type="number" min={1} step={1} className={inputCls} value={iss.number ?? ""} onChange={(e) => set({ number: e.target.value === "" ? null : Math.trunc(Math.abs(Number(e.target.value))) || null })} />
                </label>
                <label className="flex flex-col gap-1.5 sm:col-span-2">
                  <span className={lbl}>Title</span>
                  <input className={inputCls} value={iss.title} onChange={(e) => set({ title: e.target.value })} placeholder="e.g. Existential perspectives on…" />
                </label>
                <div className="flex flex-col gap-1.5 sm:col-span-2">
                  <span className={lbl}>Editors</span>
                  <div className={pillBoxCls}>
                    {editorNames.map((name) => (
                      <Chip key={name} onRemove={() => removeEditor(name)} removeLabel={`Remove ${name}`}>
                        {name}
                      </Chip>
                    ))}
                    {/* Editors are picked from the people the Society holds, so the
                        name links to their record when the issue is saved
                        (journal.ts syncIssueEditors). The Journal admin searches
                        them without People access. */}
                    <PersonPicker
                      exclude={(p) => editorNames.some((e) => e.toLowerCase() === p.name.toLowerCase())}
                      onPick={(p) => addEditor(p.name)}
                      onCreate={(name) => addEditor(name)}
                      clearOnPick
                      ariaLabel="Add editor"
                      placeholder="+ Add editor: search or type a name…"
                      inputClassName="min-h-11 w-full bg-transparent px-1 py-1 text-ui-sm text-foreground placeholder:text-foreground-subtle focus:outline-none pointer-fine:min-h-0"
                    />
                  </div>
                </div>
                {/* 🛑 THE FIELD THE CALLS HANG OFF. Saving a date here schedules this
                    issue's calls for contributions; moving it moves them; clearing it
                    calls them off. That consequence is not written under the control:
                    the Emails tab shows it, filled in the moment this saves.

                    🛑 AND IT COMES FIRST, because it happens first — copy closes,
                    then the issue is published. */}
                <label className="flex flex-col gap-1.5">
                  <span className={lbl}>Submissions close</span>
                  <input type="date" className={inputCls} value={iss.submissionsCloseDate} onChange={(e) => set({ submissionsCloseDate: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={lbl}>Publication date</span>
                  <input type="date" className={inputCls} value={iss.publishedDate} onChange={(e) => set({ publishedDate: e.target.value })} />
                </label>
              </div>
              <div className="mt-4 flex items-center gap-3">
                <SaveButton saving={saving} saved={saved} onClick={save}>Save details</SaveButton>
                <Status message={saved ? "Saved." : null} className="text-ui-xs text-foreground-subtle" />
                {saveError && <span role="alert" className="text-ui-xs text-danger">{saveError}</span>}
                {/* /journal/<slug> is the ARTICLE route (src/pages/journal/[slug].astro); an
                    issue lives at /journal/issues/<slug>. */}
                {/* Standalone (§13) — its siblings are the Save button and the status
                    line, not prose — so it declares itself as a control on a phone. */}
                <a href={`/journal/issues/${iss.slug}`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">View public issue ↗</a>
              </div>
            </section>

            {/* The issue's own DOI. Publishing deposits it, with every article's;
                each article row below carries its own DOI tag.

                🛑 AN OJS ISSUE WITH NO DOI HERE ALMOST CERTAINLY HAS ONE AT CROSSREF
                (docs/journal-publishing.md, 37.2), so it says where the DOI is rather
                than "not yet assigned". A neutral tag: nothing is wrong. */}
            <section className="border-t border-border px-7 py-5">
              <div className="kicker mb-3">DOI</div>
              <div className="flex max-w-[680px] flex-wrap items-center gap-2 text-ui-sm">
                {iss.doi ? (
                  <>
                    <a href={`https://doi.org/${iss.doi}`} target="_blank" rel="noopener" className="mono text-primary no-underline hover:underline">
                      doi.org/{iss.doi} ↗
                    </a>
                    {iss.doiStatus && <span className={`tag ${DOI_TAG_CLASS[iss.doiStatus] ?? ""}`}>● {DOI_TAG[iss.doiStatus] ?? iss.doiStatus}</span>}
                  </>
                ) : iss.doiMintedInOjs ? (
                  <span className="tag">● DOI held in OJS</span>
                ) : (
                  <span className="text-foreground-subtle">Not yet assigned</span>
                )}
              </div>
              {iss.doiStatus === "error" && <DoiFailed detail={iss.doiError} retry="Save the issue to try again." />}
            </section>

            {/* Destructive, so it says so: out of the heading, red, and asking
                first, in the house dialog (ds/patterns.html, Destructive: an
                issue is irreversible and high impact, so its number is typed to
                confirm). An issue with no volume yet has no number; its name is
                typed instead. */}
            <section className="border-t border-border px-7 py-5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center text-ui-xs text-danger underline-offset-2 hover:underline pointer-fine:min-h-0"
                  onClick={() =>
                    void (async () => {
                      const n = iss.articles.length;
                      const ok = await confirm({
                        title: `Delete ${label}`,
                        facts: [
                          n === 1 ? "Its one article stays in the journal, in no issue." : n > 1 && `Its ${n} articles stay in the journal, in no issue.`,
                          "Nothing restores it.",
                        ],
                        typeToConfirm: iss.volume != null ? issueRef(iss) : label,
                        confirmLabel: "Delete the issue",
                        cancelLabel: "Keep it",
                      });
                      if (ok) await remove();
                    })()
                  }
                >
                  Delete this issue…
                </button>
                {deleteError && <span role="alert" className="text-ui-xs text-danger">{deleteError}</span>}
              </div>
            </section>
          </>
        )}

        {tab === "emails" && (
          <section className="px-7 py-5">
            <div className="kicker mb-3">Scheduled emails</div>
            <div className="max-w-[860px]">
              <IssueCalls issueId={iss.id} submissionsCloseDate={iss.submissionsCloseDate} roles={me.roles} />
            </div>
          </section>
        )}

        {/* The articles, in order. No kicker: the tab names it and counts them. */}
        {tab === "articles" && (
          <section className="px-7 py-5">
            {articlesError && <p role="alert" className="mb-2 text-ui-xs text-danger">{articlesError}</p>}
            {iss.articles.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No articles yet.</p>
            ) : (
              /* Sections and access, because that is how the issue is read: the public
                 issue page groups the TOC the same way and tags every entry. Same
                 grouping helper as the public page, fed the same editorial order by
                 getIssueForAdmin. */
              <div className="border border-border">
                {articleGroups.map((g, gi) => (
                  <div key={`${g.section ?? "none"}-${gi}`}>
                    <div className="kicker border-b border-border bg-surface px-4 py-1.5">
                      {g.section ?? "No section"}
                    </div>
                    <ReorderableList
                      items={g.entries.map((e) => e.entry)}
                      keyOf={(a) => a.id}
                      nameOf={(a) => a.title}
                      onReorder={(next) => reorderArticles(gi, next)}
                      rowAs="div"
                      rowClassName="flex flex-col gap-2 border-b border-border px-4 py-2.5 text-ui-sm last:border-b-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                    >
                      {(a, ctl) => (
                      /* 🛑 IT STACKS BELOW sm — the same shape, and the same reason, as
                          event/TicketTierRows.tsx. On one row at 390px the `shrink-0` group
                          of two tags and Remove wins, the `min-w-0 truncate` title shrinks
                          to ZERO characters, and Remove is clipped by the card edge.
                          🛑 NO OVERFLOW CHECK CATCHES IT: a flex row SQUEEZES rather than
                          overflows, so scrollWidth − clientWidth stays 0 while the row is
                          unusable. Do not restore a single horizontal row here on the
                          strength of a green sweep. */
                      <>
                        <span className="flex min-w-0 items-center gap-2">
                          {ctl.grip}
                          {/* 🛑 THE NUMBER COMES FROM THE ROW'S PLACE, NOT FROM THE
                              GROUP'S `n`, which is the order the SERVER last sent — so
                              mid-drag, and for the length of the save, it would describe
                              the list as it was. The first entry in the group carries the
                              running count from the sections above it; this row's own index
                              carries the rest, and both are true at every instant. */}
                          <span className="mono shrink-0 text-ui-xs text-foreground-subtle">{String((g.entries[0]?.n ?? 1) + ctl.index).padStart(2, "0")}</span>
                          {/* Wraps on a phone, truncates once there is a row to
                              truncate within. A title that cannot be read is not a
                              smaller version of the same screen.

                              🛑 44px (§61) BECAUSE IT IS THE ROW'S PRIMARY CONTROL — this
                              link is how you open an article from its issue. */}
                          <Link to={`/journal/${a.id}`} className="inline-flex min-h-11 min-w-0 items-center text-foreground underline-offset-2 hover:text-primary hover:underline pointer-fine:min-h-0">
                            {/* The ellipsis lives on a span: a flex box's own
                                text clips mid-word instead. */}
                            <span className="sm:truncate">{a.title}</span>
                          </Link>
                        </span>
                        <span className="flex flex-wrap items-center gap-3 sm:shrink-0 sm:flex-nowrap">
                          <span className={`tag ${a.access === "open" ? "tag-primary" : ""}`}>{ACCESS_LABEL_ADMIN[a.access]}</span>
                          <span className={`tag ${DOI_TAG_CLASS[a.doiStatus ?? ""] ?? ""}`}>{doiTag(a)}</span>
                          {/* NOT "Delete", and deliberately not a bin: this takes the article OUT
                              OF THIS ISSUE and leaves it unassigned — the article, its PDF and
                              its text all survive. Dressing it as a destructive control would
                              say the opposite of what it does. Deleting an article for real
                              lives on the article's own page.

                              44px and a row of its own on a phone (§61), the way a
                              ticket tier's Remove is. */}
                          {/* The no-pointer route to the same move. Before Remove,
                              not after it: an article's place in the issue and its
                              removal from the issue are two very different presses
                              to land next to each other, and the one that undoes
                              work goes last. */}
                          {ctl.arrows}
                          <button
                            type="button"
                            onClick={() => void setArticleIssue(a.id, null)}
                            className="inline-flex min-h-11 w-full items-center justify-center rounded border border-border text-ui-xs text-foreground-subtle underline-offset-2 hover:text-primary hover:underline pointer-fine:min-h-0 sm:w-auto sm:justify-start sm:rounded-none sm:border-0"
                          >
                            Remove from issue
                          </button>
                        </span>
                      </>
                      )}
                    </ReorderableList>
                  </div>
                ))}
              </div>
            )}

            {/* 🛑 THE FALLBACK THAT MAKES THE ISSUE PDF OPTIONAL. Publishing an issue
                normally means uploading the whole PDF and letting the pipeline split
                it, but that chain can refuse a PDF — an old contents layout, a scan,
                a Word export with a serif title.

                Adding an article here creates it in this issue and runs the same
                extract → jats → galleys over its own PDF. So an issue can be built
                one article at a time, and the whole-issue chain stops being a
                single point of failure. */}
            {/* One button, and it asks for what it needs once pressed. */}
            {/* 🛑 IT ASKS FOR THE PDF, NOT THE TITLE: the file holds every one of
                the metadata fields. The pipeline reads the title, subtitle,
                abstract, byline with ORCIDs and the page range out of the file,
                and the next screen shows them filled in to be checked against the
                printed page. */}
            <div className="mt-4">
              {adding == null && (
                <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" onClick={() => setAdding("pdf")}>
                  Add article
                </button>
              )}

              {adding === "pdf" && (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {/* sr-only, not hidden: a display:none input is out of the tab
                        order and a <label> takes no focus. Same fix as the wizard. */}
                    <div data-file-drop ref={fileDropRef} className="file-drop flex flex-wrap items-center gap-2 p-1">
                      <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">
                        {newFileName ? "Choose a different PDF" : "Choose a PDF"}
                        <input
                          type="file"
                          className="sr-only"
                          accept="application/pdf,.pdf"
                          ref={newPdfRef}
                          onChange={(e) => setNewFileName(e.target.files?.[0]?.name ?? null)}
                        />
                      </label>
                      <span className={newFileName ? "mono text-ui-xs text-foreground" : "text-ui-xs text-foreground-muted"}>
                        {newFileName ?? "No file chosen"}
                      </span>
                    </div>
                    <select
                      className={`${inputCls} w-auto`}
                      value={newSectionId}
                      onChange={(e) => setNewSectionId(e.target.value)}
                      aria-label="Section"
                    >
                      <option value="">No section</option>
                      {sections.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title}
                        </option>
                      ))}
                    </select>
                    {/* A picker holding only "No section" reads as an issue with no
                        sections to file into, and the article gets added without
                        one — which sets the paywall default. */}
                    <LoadError message={sectionsError} />
                    <button
                      type="button"
                      className="btn btn-primary px-3 py-1.5 text-ui-xs"
                      disabled={creating || !newFileName}
                      onClick={() => void createFromPdf()}
                    >
                      {creating ? "Reading…" : "Add article"}
                    </button>
                    <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setAdding(null)}>
                      Cancel
                    </button>
                  </div>
                  <button
                    type="button"
                    className="self-start text-ui-xs text-foreground-subtle underline-offset-2 hover:text-primary hover:underline"
                    onClick={() => setAdding("manual")}
                  >
                    Or type the details in by hand
                  </button>
                </div>
              )}

              {adding === "manual" && (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={newTitleRef}
                      className={`${inputCls} min-w-[280px] flex-1`}
                      placeholder="Title, as printed"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newTitle.trim()) void createInIssue();
                        if (e.key === "Escape") setAdding(null);
                      }}
                      aria-label="Title of the new article"
                    />
                    <button
                      type="button"
                      className="btn btn-primary px-3 py-1.5 text-ui-xs"
                      disabled={creating || !newTitle.trim()}
                      onClick={() => void createInIssue()}
                    >
                      {creating ? "Adding…" : "Add"}
                    </button>
                    <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setAdding(null)}>
                      Cancel
                    </button>
                  </div>
                  <button
                    type="button"
                    className="self-start text-ui-xs text-foreground-subtle underline-offset-2 hover:text-primary hover:underline"
                    onClick={() => setAdding("pdf")}
                  >
                    Or add it from its PDF
                  </button>
                </div>
              )}
            </div>

            {/* SAYS WHAT IT DOES. The search is every article NOT ALREADY IN
                THIS ISSUE, one in another issue included — which is why each row
                prints its current issue ref. Adding one of those moves it here. */}
            <div className="mt-6">
              <div className="kicker mb-1.5">Assign an existing article to this issue</div>
              <div className="-mx-7">
                <ListSearchBar value={addQ} onChange={setAddQ} label="Search articles" placeholder="⌕  Search articles by title or author…" />
              </div>
              {/* Above the results and not inside them: the list this searches never
                  arrived, so "No matches." would be a verdict on the whole journal
                  rather than on what was typed. */}
              <LoadError message={allArticlesError} className="mt-2 text-ui-xs text-danger" />
              {addQ.trim().length >= 2 && !allArticlesError && (
                <div className="mt-2 border border-border">
                  {addMatches.map((a) => (
                    <div key={a.id} className="flex items-center justify-between gap-4 border-b border-border px-4 py-2 text-ui-sm last:border-b-0">
                      <span className="min-w-0">
                        <span className="block truncate text-foreground">{a.title}</span>
                        <span className="block truncate text-ui-xs text-foreground-subtle">{a.byline} · {a.issueRef || "unassigned"}</span>
                      </span>
                      <button type="button" onClick={() => void setArticleIssue(a.id, iss.id)} className="btn btn-ghost shrink-0 px-3 py-1 text-ui-xs">Add</button>
                    </div>
                  ))}
                  {addMatches.length === 0 && <p className="px-4 py-3 text-ui-xs text-foreground-subtle">No matches.</p>}
                </div>
              )}
            </div>

          </section>
        )}
      </div>
      {confirmDialog}
    </div>
  );
}
