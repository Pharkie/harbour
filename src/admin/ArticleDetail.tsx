import { cloneElement, isValidElement, useCallback, useEffect, useId, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { ArticlePages } from "./ArticlePages";
import { ArticleReferences } from "./ArticleReferences";
import { ArticleRebuild } from "./ArticleRebuild.js";
import { Chip } from "./Chip";
import { baseUrl } from "../lib/env";
import { ACCESS_LABEL_ADMIN } from "../lib/journal-access";
import { importedNote } from "../lib/journal-stats";
import { DOI_TAG, DOI_TAG_CLASS } from "../lib/journal-doi";
import { DoiFailed } from "./DoiFailed";
import { isBookReviewSection } from "../lib/journal-sections";
import type { AdminArticleFull, AdminAuthor, AdminIssue, AdminSection } from "./data";
import { issueName } from "../lib/issue-name";
import { inputCls, lbl, pillBoxCls } from "./field-styles";
import { SaveButton, useSaveFlash } from "./SaveButton";
import { Status } from "./Status";
import { TypeAhead } from "./TypeAhead";
import { loadJson, LoadError, loadMessage } from "./useLoad";
import { useConfirm } from "./useConfirm";

// Article editor (admin) — real, saving form. Issue dropdown, type-ahead author
// picker over the managed list (+ create a new author inline), access
// access, published date, DOI, PDF galley + HTML body. PATCHes /api/journal/:id
// (admin-only).

// A field group: label + arbitrary content. NOT a <label> element — it can wrap
// multiple controls (e.g. the author pills, each with an × button), and a
// <label> forwards stray clicks to its first control, which would silently
// remove the first author on a click on the heading or padding.
// No hint under a label: a control that needs a sentence is a control to fix.
// A lone input, select or textarea takes its name from the span through
// `aria-labelledby`; a group of controls names each control itself.
const NAMED_BY_LABEL = new Set(["input", "select", "textarea"]);
function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  const labelId = useId();
  const control =
    isValidElement<{ "aria-labelledby"?: string }>(children) && typeof children.type === "string" && NAMED_BY_LABEL.has(children.type)
      ? cloneElement(children, { "aria-labelledby": labelId })
      : children;
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className={lbl}>{label}</span>
      {control}
    </div>
  );
}

export function ArticleDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [article, setArticle] = useState<AdminArticleFull | null | "missing">(null);
  const [issues, setIssues] = useState<AdminIssue[]>([]);
  const [sections, setSections] = useState<AdminSection[]>([]);
  /** One response carries both, so one failure takes both pickers. */
  const [filingError, setFilingError] = useState<string | null>(null);
  const [authors, setAuthors] = useState<AdminAuthor[]>([]);
  const [authorsError, setAuthorsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const { saved, flash } = useSaveFlash();
  const [msg, setMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Content stats (last 12 months) — best-effort side data; absent = shown as nothing.
  const [usage, setUsage] = useState<{ pageViews: number; fulltextViews: number; importedBefore: string | null } | null>(null);

  useEffect(() => {
    let live = true;
    fetch(`/api/journal/${id}/usage`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { usage?: { pageViews: number; fulltextViews: number; importedBefore: string | null } } | null) => live && d?.usage && setUsage(d.usage))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id]);

  // 🛑 THREE LOADS, NOT ONE `Promise.all`. The article decides whether there is
  // a page at all — `error` here replaces the whole editor — but the two lists
  // beside it only fill pickers, and routing their failures through the same
  // state would take an editable article off the screen because the author list
  // was slow. Nor a `{ issues: [] }` fallback: a `<select>` whose value matches
  // no option draws the first one, so the record would say "— Unassigned —"
  // about an article in an issue.
  useEffect(() => {
    let live = true;
    fetch(`/api/journal/${id}`)
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      // Test the PAYLOAD, not just the status. `journal/:id` is the last route
      // under /journal, so it also matches a path that names a real sibling
      // endpoint: /admin/journal/issues fetches /api/journal/issues, which is
      // the ISSUES LIST and answers 200 with no `article`, and reading
      // `a.sectionId` off that would blank the whole page.
      .then((a: { article?: AdminArticleFull } | null) => live && setArticle(a?.article ?? "missing"))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Failed to load article"));
    loadJson<{ issues?: AdminIssue[]; sections?: AdminSection[] }>("the issues", "/api/journal/issues")
      .then((iss) => {
        if (!live) return;
        setIssues(iss.issues ?? []);
        setSections(iss.sections ?? []);
        setFilingError(null);
      })
      .catch((e: unknown) => live && setFilingError(loadMessage(e)));
    loadJson<{ authors?: AdminAuthor[] }>("the authors", "/api/journal/authors")
      .then((au) => {
        if (!live) return;
        setAuthors(au.authors ?? []);
        setAuthorsError(null);
      })
      .catch((e: unknown) => live && setAuthorsError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [id]);

  /**
   * Re-read the article into the form.
   *
   * 🛑 ONLY EVER CALLED AFTER AN ADDITION, and that restriction is the whole
   * design. Adding an article writes its title, subtitle, abstract, byline and
   * page range — the fields this form is displaying — so without this the screen
   * would go on showing the placeholder title, empty fields and the old slug
   * under "Resolves to".
   *
   * It cannot be done after a REPLACEMENT, and must not be: this state holds the
   * editor's unsaved draft, so refetching would silently discard whatever has
   * been typed. A replacement changes the text and the galleys only — none of
   * the fields here — so there is nothing it needs to know.
   */
  const reloadArticle = useCallback(async () => {
    const d = (await fetch(`/api/journal/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)) as { article?: AdminArticleFull } | null;
    if (d?.article) setArticle(d.article);
  }, [id]);

  /**
   * Take the new body text after a hand upload, and NOTHING ELSE.
   *
   * 🛑 THE NARROW SIBLING OF `reloadArticle`, and the narrowness is the point.
   * Overriding the full text writes `body_html` and its rendition row — neither
   * of which this form edits — so the whole-record re-read above would be
   * paying for a refreshed live preview with the office's unsaved draft. Two
   * fields are patched into the existing object; every input keeps what is in
   * it.
   */
  const reloadBody = useCallback(async () => {
    const d = (await fetch(`/api/journal/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)) as { article?: AdminArticleFull } | null;
    const fresh = d?.article;
    if (!fresh) return;
    setArticle((prev) =>
      prev && prev !== "missing" ? { ...prev, bodyHtml: fresh.bodyHtml, galleys: fresh.galleys } : prev,
    );
  }, [id]);

  // Live preview — debounced render of the current draft in the journal frame
  // (mirrors the email composer). Re-renders as the editor types.
  //
  // 🛑 A FAILED RENDER SAYS SO, in the panel, rather than leaving a white frame
  // with nothing to say why. `live` keeps an older draft's slower answer from
  // landing over a newer one.
  useEffect(() => {
    if (!article || article === "missing") return;
    const art = article;
    const isBR = isBookReviewSection(sections.find((s) => s.id === art.sectionId)?.title);
    let live = true;
    const t = setTimeout(() => {
      fetch("/api/journal/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: art.title,
          subtitle: art.subtitle,
          abstract: art.abstract,
          bodyHtml: art.bodyHtml,
          byline: art.authors.map((x) => x.printedName || x.name).join(", "),
          reviewedWork: isBR && art.reviewedWorkTitle ? { title: art.reviewedWorkTitle, authors: art.reviewedWorkAuthors } : null,
        }),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d: { html?: string }) => {
          if (!live) return;
          setPreview(d.html ?? "");
          setPreviewError(null);
        })
        .catch((e: unknown) => live && setPreviewError(e instanceof Error ? e.message : "no answer"));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [article, sections]);

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load article: {error}</div>;
  if (article === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (article === "missing") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        Article not found.{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate("/journal")}>
          Back to journal
        </button>
      </div>
    );
  }

  const a = article;
  // 🛑 FUNCTIONAL, NOT `{ ...a, ...patch }`. `a` is this render's article: two
  // fields committing in one React batch would both spread the same stale object
  // and the first write would vanish with no error. A patch derived from the
  // article (adding or removing an author) passes a function, so it reads the
  // article it is about to replace rather than the one the render closed over.
  const set = (patch: Partial<AdminArticleFull> | ((d: AdminArticleFull) => Partial<AdminArticleFull>)) =>
    setArticle((d) => (d && d !== "missing" ? { ...d, ...(typeof patch === "function" ? patch(d) : patch) } : d));
  // "Reviewed work" details only apply to book reviews (not the book-reviews
  // editorial) — show them only when the chosen section is a book-reviews one.
  const isBookReview = isBookReviewSection(sections.find((s) => s.id === a.sectionId)?.title);
  const addAuthor = (authorId: string) => {
    const au = authors.find((x) => x.id === authorId);
    if (au && !a.authors.some((x) => x.id === au.id)) set((d) => ({ authors: [...d.authors, { id: au.id, name: au.name, printedName: null }] }));
  };
  const removeAuthor = (authorId: string) => set((d) => ({ authors: d.authors.filter((x) => x.id !== authorId) }));
  const setPrintedName = (authorId: string, printedName: string | null) =>
    set((d) => ({ authors: d.authors.map((x) => (x.id === authorId ? { ...x, printedName } : x)) }));

  const createAuthor = async (name: string) => {
    if (!name.trim()) return;
    const r = await fetch("/api/journal/authors", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
    const d: { author?: AdminAuthor } = await r.json();
    if (r.ok && d.author) {
      const created = d.author;
      setAuthors((prev) => [...prev, created].sort((x, y) => x.name.localeCompare(y.name)));
      set((cur) => ({ authors: [...cur.authors, { id: created.id, name: created.name, printedName: null }] }));
    }
  };

  const remove = async () => {
    try {
      const r = await fetch(`/api/journal/${id}`, { method: "DELETE" });
      if (r.ok) navigate("/journal");
      else setMsg((((await r.json()) as { error?: string }).error) ?? "Couldn’t delete the article.");
    } catch {
      setMsg("Couldn’t delete the article.");
    }
  };

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/journal/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: a.title,
          subtitle: a.subtitle,
          abstract: a.abstract,
          bodyHtml: a.bodyHtml,
          access: a.access,
          publishedDate: a.publishedDate,
          issueId: a.issueId,
          sectionId: a.sectionId,
          reviewedWorkTitle: a.reviewedWorkTitle,
          reviewedWorkAuthors: a.reviewedWorkAuthors,
          reviewedWorkPublisher: a.reviewedWorkPublisher,
          reviewedWorkYear: a.reviewedWorkYear,
          reviewedWorkIsbn: a.reviewedWorkIsbn,
          authorIds: a.authors.map((x) => x.id),
          printedNames: Object.fromEntries(a.authors.map((x) => [x.id, x.printedName])),
        }),
      });
      const d: { article?: AdminArticleFull; error?: string } = await r.json();
      if (!r.ok || !d.article) throw new Error(d.error ?? `HTTP ${r.status}`);
      setArticle(d.article);
      setMsg("Saved.");
      flash();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Journal /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/journal")}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{a.title}</span>
        </span>
      </div>

      <section className="border-b border-border px-7 py-6">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="tag">{a.issueRef}</span>
          <span className={`tag ${a.access === "open" ? "tag-primary" : ""}`}>{ACCESS_LABEL_ADMIN[a.access]}</span>
        </div>
        <h1 className="font-serif text-ui-page font-semibold leading-tight">{a.title}</h1>
        <a href={`/journal/${a.slug}`} target="_blank" rel="noreferrer" className="mono mt-2 inline-flex min-h-11 items-center text-ui-xs text-primary no-underline hover:underline pointer-fine:inline-block pointer-fine:min-h-0">
          View public page ↗
        </a>
        {usage && (
          <span className="mono ml-3 text-ui-xs text-foreground-subtle">
            {usage.pageViews.toLocaleString("en-GB")} page views · {usage.fulltextViews.toLocaleString("en-GB")} full-text views · last 12 months
            {usage.importedBefore ? ` · ${importedNote(usage.importedBefore)}` : ""}
          </span>
        )}
      </section>

      <div className="lg:flex lg:items-start">
      <section className="grid grid-cols-1 gap-5 px-7 py-7 lg:min-w-0 lg:flex-1 lg:grid-cols-2">
        <div className="lg:col-span-2">
          <Labelled label="Title">
            <input className={inputCls} value={a.title} onChange={(e) => set({ title: e.target.value })} />
          </Labelled>
        </div>
        <div className="lg:col-span-2">
          <Labelled label="Subtitle">
            <input className={inputCls} value={a.subtitle ?? ""} onChange={(e) => set({ subtitle: e.target.value })} />
          </Labelled>
        </div>

        <div className="lg:col-span-2">
          <Labelled label="Abstract">
            <textarea className={`${inputCls} min-h-[90px]`} value={a.abstract ?? ""} onChange={(e) => set({ abstract: e.target.value })} />
          </Labelled>
        </div>

        <div className="lg:col-span-2">
          <Labelled label="Authors">
            <div className={pillBoxCls}>
              {a.authors.map((au) => (
                <Chip key={au.id} onRemove={() => removeAuthor(au.id)} removeLabel={`Remove ${au.name}`}>
                  {au.name}
                </Chip>
              ))}
              {/* 🛑 THE PICKER GOES, THE PILLS STAY. The pills are the article's
                  own authors and are still true; the box searches the managed
                  list, and an empty one offers Create instead — so a search that
                  found nothing because the list never loaded ends in a second
                  author record for somebody who already has one. */}
              {authorsError ? (
                <LoadError message={authorsError} />
              ) : (
                <TypeAhead
                  items={authors
                    .filter((au) => !a.authors.some((x) => x.id === au.id))
                    .map((au) => ({ id: au.id, label: au.name, sub: au.affiliation }))}
                  onPick={(it) => addAuthor(it.id)}
                  onCreate={createAuthor}
                  clearOnPick
                  ariaLabel="Add author"
                  placeholder="+ Add author"
                  inputClassName="min-h-11 w-full bg-transparent px-1 py-1 text-ui-sm text-foreground placeholder:text-foreground-subtle focus:outline-none pointer-fine:min-h-0"
                />
              )}
            </div>
          </Labelled>
          {a.authors.some((au) => au.printedName !== null) && (
            <div className="mt-2 flex flex-col gap-1.5">
              {a.authors
                .filter((au) => au.printedName !== null)
                .map((au) => (
                  <label key={au.id} className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-muted">
                    <span>{au.name} printed as</span>
                    <input
                      className={`${inputCls} min-w-0 flex-1`}
                      value={au.printedName ?? ""}
                      onChange={(e) => setPrintedName(au.id, e.target.value)}
                    />
                    <button type="button" className="btn btn-ghost px-2 py-1 text-ui-xs" aria-label={`Clear the printed name for ${au.name}`} onClick={() => setPrintedName(au.id, null)}>
                      Clear
                    </button>
                  </label>
                ))}
            </div>
          )}
        </div>

        <Labelled label="Issue">
          {filingError ? (
            // 🛑 IN PLACE OF THE CONTROL. A `<select>` with no matching option
            // shows its first one, so this field would say "— Unassigned —"
            // about an article that is in an issue. The article's real issueId
            // is untouched in state, so a save from this screen still writes it.
            <LoadError message={filingError} />
          ) : (
          <select
            className={inputCls}
            value={a.issueId ?? ""}
            onChange={(e) => {
              const next = e.target.value || null;
              // Removing from an issue is a meaningful change (it drops off the
              // issue TOC and shows as Unassigned) — confirm before applying.
              if (next !== null || !a.issueId) {
                set({ issueId: next });
                return;
              }
              // 🛑 THE PICKER HAS ALREADY MOVED, so cancelling has to move it
              // back. `set()` is what re-renders this control, and the whole
              // point of a "no" is that nothing is set — so React never
              // re-renders and the <select> would sit on "— Unassigned —"
              // describing an article that is still in its issue. Captured
              // BEFORE the await: React nulls `currentTarget` once the handler
              // returns.
              const picker = e.currentTarget;
              const from = issues.find((i) => i.id === a.issueId);
              void (async () => {
                const ok = await confirm({
                  title: from ? `Take this article out of ${issueName(from)}` : "Take this article out of its issue",
                  facts: [
                    from ? `It comes off the contents of ${issueName(from)}.` : "It comes off that issue’s contents.",
                    "It reads as Unassigned until it goes into another issue.",
                  ],
                  confirmLabel: "Take it out",
                  cancelLabel: "Leave it where it is",
                });
                if (ok) set({ issueId: null });
                else picker.value = a.issueId ?? "";
              })();
            }}
          >
            <option value="">— Unassigned —</option>
            {issues.map((iss) => (
              <option key={iss.id} value={iss.id}>{issueName(iss)}</option>
            ))}
          </select>
          )}
        </Labelled>

        <Labelled label="Section">
          {/* Same response, same reason — and the section decides whether this is
              a book review, which changes the fields below. NOT a second
              `role="alert"`: one failure, announced once, by the field above. */}
          {filingError ? (
            <p className="text-ui-xs text-danger">{filingError}</p>
          ) : (
          <select className={inputCls} value={a.sectionId ?? ""} onChange={(e) => set({ sectionId: e.target.value || null })}>
            <option value="">— No section —</option>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>{s.title}</option>
            ))}
          </select>
          )}
        </Labelled>

        <Labelled label="Published">
          <input type="date" className={inputCls} value={a.publishedDate} onChange={(e) => set({ publishedDate: e.target.value })} />
        </Labelled>

        <fieldset className="border-0 p-0">
          <legend className={lbl}>Access</legend>
          <div className="mt-1.5 flex flex-col gap-1.5">
            <label className="flex items-center gap-2 text-ui-sm">
              <input type="radio" name="access" checked={a.access === "open"} onChange={() => set({ access: "open" })} />
              {ACCESS_LABEL_ADMIN.open}
            </label>
            <label className="flex items-center gap-2 text-ui-sm">
              <input type="radio" name="access" checked={a.access === "paywall"} onChange={() => set({ access: "paywall" })} />
              {ACCESS_LABEL_ADMIN.paywall}
            </label>
          </div>
        </fieldset>

        <ArticlePages articleId={a.id} firstPage={a.firstPage} lastPage={a.lastPage} onSaved={set} />

        {/* Reviewed work — only for the Book reviews section; shows "Review of: …"
            on the public page and feeds the Crossref isReviewOf relation (ISBN). */}
        {isBookReview && (
        <div className="lg:col-span-2">
          <span className={lbl}>Reviewed work</span>
          <div className="mt-1.5 grid grid-cols-1 gap-3 rounded border border-border bg-recessed p-3 sm:grid-cols-2">
            <Labelled label="Book title">
              <input className={inputCls} value={a.reviewedWorkTitle ?? ""} onChange={(e) => set({ reviewedWorkTitle: e.target.value || null })} />
            </Labelled>
            <Labelled label="Book author(s)">
              <input className={inputCls} value={a.reviewedWorkAuthors ?? ""} onChange={(e) => set({ reviewedWorkAuthors: e.target.value || null })} />
            </Labelled>
            <Labelled label="Publisher">
              <input className={inputCls} value={a.reviewedWorkPublisher ?? ""} onChange={(e) => set({ reviewedWorkPublisher: e.target.value || null })} />
            </Labelled>
            <div className="grid grid-cols-2 gap-3">
              <Labelled label="Year">
                <input className={inputCls} value={a.reviewedWorkYear ?? ""} inputMode="numeric" onChange={(e) => set({ reviewedWorkYear: e.target.value ? Number(e.target.value.replace(/[^0-9]/g, "")) || null : null })} />
              </Labelled>
              <Labelled label="ISBN">
                <input className={inputCls} value={a.reviewedWorkIsbn ?? ""} onChange={(e) => set({ reviewedWorkIsbn: e.target.value || null })} />
              </Labelled>
            </div>
          </div>
        </div>
        )}

        <div className="lg:col-span-2">
          {/* Read, not typed: Harbour mints the DOI when the article is
              published and deposits it again on every save, so a typed one
              would be registered at Crossref, and a DOI is permanent. */}
          <Labelled label="DOI">
            <div className="flex flex-wrap items-center gap-2 text-ui-sm">
              {a.doi ? (
                <a href={`https://doi.org/${a.doi}`} target="_blank" rel="noopener" className="mono inline-flex min-h-11 items-center text-primary no-underline hover:underline pointer-fine:min-h-0">
                  doi.org/{a.doi} ↗
                </a>
              ) : (
                <span className="text-foreground-subtle">Not yet assigned</span>
              )}
              {a.doi && a.doiStatus && <span className={`tag ${DOI_TAG_CLASS[a.doiStatus] ?? ""}`}>● {DOI_TAG[a.doiStatus] ?? a.doiStatus}</span>}
            </div>
          </Labelled>
          {/* The landing URL the DOI redirects to (the resource registered with
              Crossref) — otherwise invisible on this page. A LABELLED VALUE,
              not the sentence "Resolves to …": the URL is the fact, and a verb
              in front of it made a field read as a note about the field. */}
          <p className="mt-1 text-ui-xs text-foreground-subtle">
            Landing page <span className="mono text-foreground-muted [overflow-wrap:anywhere]">{baseUrl()}/journal/{a.slug}</span>
          </p>
          {a.doiStatus === "error" && <DoiFailed detail={a.doiError} retry="Save the article to try again." />}
        </div>

        <div className="lg:col-span-2">
          {/* 🛑 ONE CONTROL, NOT FOUR. The PDF is the source; the JATS, the HTML
              galley and the body text are derived from it, and separately
              replaceable renditions drift apart.

              Two folded exceptions: the FULL TEXT, and the PDF with the text
              left alone. Either may be uploaded by hand, because the database
              records whether each rendition was generated or uploaded and every
              one is labelled with where its bytes came from. The JATS is not
              separately uploadable. */}
          <ArticleRebuild
            articleId={a.id}
            galleys={a.galleys}
            hasBody={Boolean(a.bodyHtml)}
            slug={a.slug}
            onAdded={reloadArticle}
            onBodyOverridden={reloadBody}
          />
        </div>

        {a.references.length > 0 && (
          <div className="lg:col-span-2">
            <ArticleReferences
              articleId={a.id}
              references={a.references}
              onSaved={(reference, doiStatus) => set((d) => ({ doiStatus, references: d.references.map((r) => (r.id === reference.id ? reference : r)) }))}
            />
          </div>
        )}

        <div className="flex items-center gap-3 lg:col-span-2">
          <SaveButton saving={saving} saved={saved} onClick={save}>Save article</SaveButton>
          <Status message={msg} className="text-ui-xs text-foreground-muted" />
        </div>

        <div className="lg:col-span-2">
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-ui-xs text-danger underline-offset-2 hover:underline pointer-fine:min-h-0"
            onClick={() =>
              void (async () => {
                const ok = await confirm({
                  title: a.title ? `Delete the article “${a.title}”` : "Delete this article",
                  facts: ["Its galleys and its DOI record go with it.", "Nothing restores it."],
                  confirmLabel: "Delete the article",
                  cancelLabel: "Keep it",
                });
                if (ok) await remove();
              })()
            }
          >
            Delete this article…
          </button>
        </div>
      </section>

      {/* Live preview — the draft rendered in the journal reading frame.
          🛑 allow-same-origin, NOT sandbox="": the email previews' reason
          (SystemEmailPage). A fully sandboxed frame has an opaque origin, so
          Brave's shields treat everything it loads as third-party, and on
          srcDoc the whole pane can render blank. No allow-scripts, so the body
          HTML still runs nothing. */}
      <aside className="hidden shrink-0 self-start border-l border-border bg-recessed lg:sticky lg:top-0 lg:block lg:w-[36%]">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <span className={lbl}>Live preview</span>
          <a href={`/journal/${a.slug}`} target="_blank" rel="noreferrer" className="text-ui-xs text-primary no-underline hover:underline">Public page ↗</a>
        </div>
        {previewError ? (
          <p className="px-5 py-4 text-ui-sm text-danger">Couldn’t load the preview ({previewError}).</p>
        ) : (
          <iframe title="Article preview" srcDoc={preview} sandbox="allow-same-origin" className="h-[calc(100vh-46px)] w-full bg-white" />
        )}
      </aside>
      </div>
      {confirmDialog}
    </div>
  );
}
