import { useCallback, useEffect, useRef, useState } from "react";

import { ActionRequired } from "../components/ActionRequired";
import { fileDropRef } from "../lib/file-drop";
import { inputCls, lbl } from "./field-styles";

/**
 * Give one article its content from a PDF.
 *
 * The PDF is the source; the JATS,
 * the HTML galley and the body text are regenerated from it together, so they
 * cannot end up describing different versions of the same paper.
 *
 * Three states, because the middle one is the point: upload → check what came
 * out → confirm. The extraction is mechanical, and a PDF that is the wrong
 * article, or half the right one, produces a page that looks complete and is
 * not the paper of record.
 *
 * 🛑 IT SAYS "ADD" ON AN EMPTY ARTICLE, and that is not only wording. An article
 * record is created empty and filled from its PDF afterwards, so a first
 * publication ALWAYS arrives here. The reason field and the archived-version
 * machinery belong to a correction; on an addition there is no previous
 * version to keep and none is recorded.
 *
 * 🛑 TWO EXCEPTIONS, BOTH EXPLICIT. The full text may be uploaded by hand,
 * overriding what the PDF derives (a mangled table, a Greek character the
 * extractor lost), and the PDF may be replaced with the text left alone (a page
 * missing from the file). Each is subordinate to the control above it and is
 * MARKED: every rendition shows whether it was generated or uploaded, and a
 * rebuild that would overwrite an upload says so and asks first, rather than
 * destroying it in silence.
 */

type Galley = {
  id: string;
  format: string;
  sizeBytes: number | null;
  provenance: "generated" | "uploaded";
  provenanceAt: string | null;
};

/** A rendition by the name the office knows it by: the HTML is the full text
 *  readers see on the website. */
const FORMAT_LABEL: Record<string, string> = { pdf: "PDF", html: "Full text", jats: "JATS XML" };

/** "01/09/2026", the format the revisions list below already uses. */
const asDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB") : null);

type Check = { level: "refuse" | "warn"; message: string };

type DerivedAuthor = { name: string; orcid: string | null; affiliation: string | null };

/** What the PDF says about itself. Offered for checking, never applied blind. */
type Derived = {
  title: string | null;
  subtitle: string | null;
  abstract: string | null;
  authors: DerivedAuthor[];
  firstPage: number | null;
  lastPage: number | null;
  /** Shown, never posted back: Harbour assigns the DOI when the PDF is applied. */
  doi: string | null;
};

type Plan = {
  currentPdf: string | null;
  buildId: string;
  checks: Check[];
  refusals: Check[];
  before: { chars: number; references: number };
  after: { chars: number; references: number; pageCount: number };
  extractedTitle: string | null;
  preview: string;
  /** The server's own reading of "this article is empty" — see below. */
  isAddition: boolean;
  /** Present on an addition when the JATS could be read. */
  derived: Derived | null;
  /** Renditions the office uploaded that this rebuild would overwrite. */
  overrides: { format: string; provenanceAt: string | null }[];
};

/** The form's shape: every field a string, because every field is an input. */
type MetaForm = {
  title: string;
  subtitle: string;
  abstract: string;
  authors: { name: string; orcid: string; affiliation: string }[];
  firstPage: string;
  lastPage: string;
};

const formFrom = (d: Derived): MetaForm => ({
  title: d.title ?? "",
  subtitle: d.subtitle ?? "",
  abstract: d.abstract ?? "",
  authors: d.authors.map((a) => ({ name: a.name, orcid: a.orcid ?? "", affiliation: a.affiliation ?? "" })),
  firstPage: d.firstPage == null ? "" : String(d.firstPage),
  lastPage: d.lastPage == null ? "" : String(d.lastPage),
});

/** What a PDF chosen for "Replace only the PDF" looks like, before it is used. */
type PdfPlan = { current: string | null; published: boolean; pageCount: number; checks: Check[]; refusals: Check[] };

type Revision = {
  id: string;
  reason: string | null;
  supersededAt: string;
  galleys: { format: string }[];
};

async function api(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body;
}

export function ArticleRebuild({
  articleId,
  galleys,
  hasBody,
  slug,
  onAdded,
  onBodyOverridden,
}: {
  articleId: string;
  /** As the page loaded. `fresh` supersedes it after a commit. */
  galleys: Galley[];
  /** As the page loaded. `fresh` supersedes it after a commit. */
  hasBody: boolean;
  slug: string;
  /**
   * Re-read the article into the parent's form. Called after an ADDITION only —
   * that is the one case where this panel changes fields the parent displays.
   * See the note on `reloadArticle` in ArticleDetail for why a replacement must
   * not trigger it.
   */
  onAdded?: () => void | Promise<void>;
  /**
   * Patch the parent's copy of the body text after a hand upload — WITHOUT
   * refetching the fields it is editing. See `overrideHtml` below.
   */
  onBodyOverridden?: () => void | Promise<void>;
}) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [reason, setReason] = useState("");
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [done, setDone] = useState<"added" | "replaced" | "overridden" | "pdf" | null>(null);
  /** Whether the replaced PDF's article can be on the public journal site. */
  const [onSite, setOnSite] = useState(false);
  const [fresh, setFresh] = useState<{ galleys: Galley[]; hasBody: boolean } | null>(null);
  const [meta, setMeta] = useState<MetaForm | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The override: its own file input, its own name, so choosing an HTML file
  // cannot be confused with choosing the PDF the panel above is asking for.
  const htmlRef = useRef<HTMLInputElement>(null);
  const [htmlName, setHtmlName] = useState<string | null>(null);
  // Replacing only the PDF: its own file, checked as soon as it is chosen.
  const [pdfOnly, setPdfOnly] = useState<{ file: File; plan: PdfPlan | null } | null>(null);
  const [pdfReason, setPdfReason] = useState("");
  /**
   * 🛑 EMPTY BY DEFAULT, EVERY TIME. Regenerating is what the office asked for
   * and keeps the renditions consistent; keeping an upload is the exception and
   * has to be asked for in front of the plan that names it. Never pre-ticked
   * from the plan, or consistency becomes a thing the office has to notice and
   * switch back on.
   */
  const [keepUploaded, setKeepUploaded] = useState<string[]>([]);

  // 🛑 THE PROPS GO STALE THE MOMENT A COMMIT LANDS. They are the article as
  // the page loaded; the parent holds the editor's DRAFT in the same object,
  // so it cannot be re-fetched from here without discarding whatever the
  // office has typed and not saved. So this re-reads the two facts the status
  // line and the heading need, for itself.
  const currentGalleys = fresh?.galleys ?? galleys;
  const currentHasBody = fresh?.hasBody ?? hasBody;

  // Empty article = an addition, not a correction. The same two facts the
  // server tests in `articleIsEmpty`, so the two agree.
  //
  // `done` is the belt to that fetch's braces: if the re-read fails, a second
  // upload in the same visit must still not be offered as an addition while the
  // server — which can see the body it just wrote — refuses it as a replacement
  // with no reason given.
  const isAddition = !currentHasBody && currentGalleys.length === 0 && done == null;

  const loadRevisions = useCallback(async () => {
    const body = await api(`/api/journal/${articleId}/revisions`).catch(() => null);
    if (body) setRevisions((body.revisions as Revision[]) ?? []);
  }, [articleId]);

  /** Re-read only what this panel shows — never the editable fields. */
  const reloadState = useCallback(async () => {
    const body = await api(`/api/journal/${articleId}`).catch(() => null);
    const art = body?.article as { galleys?: Galley[]; bodyHtml?: string | null } | undefined;
    if (art) setFresh({ galleys: art.galleys ?? [], hasBody: Boolean(art.bodyHtml) });
  }, [articleId]);

  useEffect(() => void loadRevisions(), [loadRevisions]);

  /**
   * Wait for the pipeline, advancing it a stage per request.
   *
   * The plan route returns a 200 with `plan: null` while stages remain and
   * starts the next one each time it is asked, so polling IS the chain running.
   * 🛑 Stop on a failure rather than polling through it: the route answers "The
   * rebuild failed: …" once the pipeline gives up, and that reason is what the
   * office needs, not a spinner and then a message about a log.
   */
  const pollForPlan = useCallback(async () => {
    // Asked immediately, then every two seconds. The first call matters on a
    // resume, where the build may have finished while the page was loading.
    for (let i = 0; i < 31; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 2000));
      const body = await api(`/api/journal/${articleId}/rebuild/plan`);
      if (body?.plan) {
        const p = body.plan as Plan;
        setPlan(p);
        setMeta(p.derived ? formFrom(p.derived) : null);
        // A fresh plan asks the override question again from scratch — see the
        // note on the tick below for why it is never carried forward.
        setKeepUploaded([]);
        return;
      }
    }
    throw new Error("The rebuild has not finished. Check Journal → New issue for the pipeline log.");
  }, [articleId]);

  /**
   * 🛑 PICK UP A BUILD THAT STARTED BEFORE THIS PAGE DID.
   *
   * Adding an article PDF-first creates the record and starts its build in one
   * request, then opens the article — so the panel arrives with the pipeline
   * already working and nothing on screen to say so. Without this the office
   * sees "No PDF · no full text · 0 galleys" and an upload button, which invites
   * them to upload the same file again into a slot that is already taken.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const body = await api(`/api/journal/${articleId}/rebuild`).catch(() => null);
      if (cancelled || !body?.active) return;
      setBusy(true);
      setError(null);
      try {
        await pollForPlan();
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [articleId, pollForPlan]);

  async function guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  const upload = () =>
    void guard(async () => {
      const file = fileRef.current?.files?.[0];
      if (!file) throw new Error("Choose the article PDF.");
      const form = new FormData();
      form.append("pdf", file);
      await api(`/api/journal/${articleId}/rebuild`, { method: "POST", body: form });
      // Extract is seconds for one article, but it is not instant.
      await pollForPlan();
    });

  /**
   * Replace the full text by hand, overriding what the PDF derives.
   *
   * Deliberately NOT part of the flow above. It writes one rendition and the
   * body text from the same file, and marks it as an upload so the next rebuild
   * has to ask before undoing it.
   */
  const overrideHtml = () =>
    void guard(async () => {
      const file = htmlRef.current?.files?.[0];
      if (!file) throw new Error("Choose an HTML file.");
      const form = new FormData();
      form.append("file", file);
      form.append("format", "html");
      await api(`/api/journal/${articleId}/galley`, { method: "POST", body: form });
      setHtmlName(null);
      if (htmlRef.current) htmlRef.current.value = "";
      // Reuses `done`, which also stands the "this is an addition" heading down
      // — after this the article has a body and a rendition, so it is not one.
      setDone("overridden");
      // 🛑 NOT `onAdded`, WHICH REFETCHES THE WHOLE ARTICLE INTO THE FORM. This
      // writes `body_html` and nothing else the parent displays, and the parent
      // is holding the editor's unsaved draft of the title, the abstract and the
      // byline — so a full re-read would pay for a live preview by discarding
      // whatever has been typed. `onBodyOverridden` patches the one field.
      await reloadState();
      await onBodyOverridden?.();
    });

  const sendPdf = (file: File, fields: Record<string, string>) => {
    const form = new FormData();
    form.append("pdf", file);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return api(`/api/journal/${articleId}/pdf`, { method: "POST", body: form });
  };

  const choosePdfOnly = (file: File | undefined) => {
    setPdfOnly(file ? { file, plan: null } : null);
    setDone((d) => (d === "pdf" ? null : d));
    if (file) {
      void guard(async () => {
        const body = await sendPdf(file, { check: "1" });
        setPdfOnly((now) => (now?.file === file ? { file, plan: body.plan as PdfPlan } : now));
      });
    }
  };

  /** The PDF and nothing else: the text, the references and the DOI stay. */
  const replacePdfOnly = () =>
    void guard(async () => {
      if (!pdfOnly) return;
      try {
        await sendPdf(pdfOnly.file, { reason: pdfReason, expected: pdfOnly.plan?.current ?? "" });
      } catch (e) {
        // The message may send them to Previous versions.
        await loadRevisions();
        throw e;
      }
      setOnSite(pdfOnly.plan?.published === true);
      setPdfOnly(null);
      setPdfReason("");
      setDone("pdf");
      await Promise.all([loadRevisions(), reloadState()]);
    });

  const confirm = () =>
    void guard(async () => {
      // The PLAN's flag, not the props' — the server decided it, and it is the
      // same value the confirm route enforces.
      const adding = plan?.isAddition ?? false;
      await api(`/api/journal/${articleId}/rebuild/confirm`, {
        method: "POST",
        // The metadata goes back only when there was some to check. The server
        // ignores it on a replacement in any case — a correction does not
        // re-import its front matter — but sending it would be a lie about what
        // the office was asked to approve.
        body: JSON.stringify({ buildId: plan?.buildId, currentPdf: plan?.currentPdf, reason, metadata: adding && meta ? meta : undefined, keepUploaded }),
        headers: { "Content-Type": "application/json" },
      });
      setDone(adding ? "added" : "replaced");
      setPlan(null);
      setMeta(null);
      setKeepUploaded([]);
      setFileName(null);
      if (fileRef.current) fileRef.current.value = "";
      await Promise.all([loadRevisions(), reloadState()]);
      // The article's own fields have just been rewritten from the PDF, and the
      // form above is still showing the placeholder they replaced.
      if (adding) await onAdded?.();
    });

  /** One field of the metadata form. */
  const setField = <K extends keyof MetaForm>(k: K, v: MetaForm[K]) => setMeta((m) => (m ? { ...m, [k]: v } : m));
  const setAuthor = (i: number, patch: Partial<MetaForm["authors"][number]>) =>
    setMeta((m) => (m ? { ...m, authors: m.authors.map((a, n) => (n === i ? { ...a, ...patch } : a)) } : m));

  const pdf = currentGalleys.find((g) => g.format === "pdf");

  return (
    <div className="flex flex-col gap-1.5">
      <span className="kicker">
        {isAddition ? "Add the article's PDF" : "Replace the article"}
      </span>

      {error && (
        <p role="alert" className="notice notice-danger text-ui-sm">
          {error}
        </p>
      )}

      {done && (
        <p role="status" className="notice notice-success text-ui-sm">
          {done === "added"
            ? "Added."
            : done === "overridden"
              ? "Full text replaced. It is marked as uploaded until the article is rebuilt."
              : done === "pdf"
                ? `PDF replaced. The previous version is kept.${onSite ? " The public journal site and the whole-issue PDF still have the old file." : ""}`
              : "Replaced. The previous version is kept."}{" "}
          <a href={`/journal/${slug}`} target="_blank" rel="noreferrer">
            View it ↗
          </a>
        </p>
      )}

      {/* Step 1 — what is here now, and the upload. */}
      {/* The dashed panel is the article PDF's drop box; the full-text override
          folded inside it is a box of its own. */}
      {!plan && (
        <div data-file-drop ref={fileDropRef} className="flex flex-col gap-3 rounded border border-dashed border-border bg-surface px-3 py-3 text-ui-sm">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-foreground-muted">
              {pdf ? `PDF, ${Math.max(1, Math.round((pdf.sizeBytes ?? 0) / 1024))} KB` : "No PDF"}
              {" · "}
              {currentHasBody ? "full text on the website" : "no full text on the website"}
            </span>
            {pdf && (
              <a
                href={`/api/journal/galley/${pdf.id}`}
                target="_blank"
                rel="noopener"
                className="inline-flex min-h-11 items-center text-ui-xs text-primary no-underline hover:underline pointer-fine:min-h-0"
              >
                Download the current PDF
              </a>
            )}
          </div>

          {/* 🛑 WHERE EACH RENDITION CAME FROM, ON THE SCREEN. An upload may win
              over the generated file, and the database records which is which; a
              provenance the office cannot see is one it cannot act on.

              Both states are named. Marking only the overrides would make the
              absence of a mark the signal, which works for whoever built it. */}
          {currentGalleys.length > 0 && (
            <ul className="flex flex-wrap items-center gap-2">
              {currentGalleys.map((g) => {
                const on = asDate(g.provenanceAt);
                return (
                  // A galley chip is a STATUS, so it is a `.tag`, the admin's one pill
                  // vocabulary. Amber for uploaded, neutral for generated. `.tag` is
                  // inline-flex, which drops a bare space between its children, so
                  // the chip is one string.
                  <li key={g.id} className={`tag ${g.provenance === "uploaded" ? "tag-warn" : ""}`}>
                    {`${FORMAT_LABEL[g.format] ?? g.format.toUpperCase()}, ${g.provenance === "uploaded" ? `uploaded${on ? ` ${on}` : ""}` : "made by Harbour"}`}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-3">
            {/* sr-only, not hidden: a display:none input is out of the tab order
                and a <label> takes no focus, so the picker would be unreachable
                by keyboard. Same fix as the issue wizard. */}
            <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">
              {/* WHICH PDF, in the label: the one thing about this control a reader
                  could get wrong. */}
              {fileName ? "Choose a different article PDF" : "Choose the article’s own PDF"}
              <input
                type="file"
                className="sr-only"
                accept="application/pdf,.pdf"
                ref={fileRef}
                onChange={(e) => setFileName(e.target.files?.[0]?.name ?? null)}
              />
            </label>
            <span className={fileName ? "mono text-ui-xs text-foreground" : "text-ui-xs text-foreground-muted"}>
              {fileName ?? "No file chosen"}
            </span>
            <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !fileName} onClick={upload}>
              {busy ? "Processing…" : "Process PDF"}
            </button>
          </div>
          {/* 🛑 NOTHING UNDER THE ROW: which PDF to pick is said in the chooser's
              label, and copy-style.md rules out reassurance captions. */}

          {/* 🛑 THE OVERRIDE, AND IT IS DELIBERATELY SUBORDINATE. The PDF is the
              source and the renditions are not editable one at a time, but an
              uploaded full text may win over the generated one. So this is folded
              shut, sits under the control that regenerates everything, and offers
              the FULL TEXT, which an office has a real reason to correct by hand when
              the extractor mangles a table or drops a Greek character. The PDF on
              its own is the fold below.

              No sentence explaining itself: what it does is in the summary and
              the button, what it did is in the chips above, and what a later
              rebuild will do about it is said at the rebuild, which is the
              moment it matters. */}
          {!isAddition && (
            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-ui-xs text-foreground-subtle">
                Replace the full text by hand…
              </summary>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <div data-file-drop ref={fileDropRef} className="file-drop-quiet flex flex-wrap items-center gap-3">
                  <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">
                    {htmlName ? "Choose a different file" : "Choose an HTML file"}
                    <input
                      type="file"
                      className="sr-only"
                      accept="text/html,.html,.htm"
                      ref={htmlRef}
                      onChange={(e) => setHtmlName(e.target.files?.[0]?.name ?? null)}
                    />
                  </label>
                  <span className={htmlName ? "mono text-ui-xs text-foreground" : "text-ui-xs text-foreground-muted"}>
                    {htmlName ?? "No file chosen"}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                  disabled={busy || !htmlName}
                  onClick={overrideHtml}
                >
                  {busy ? "Uploading…" : "Replace the full text"}
                </button>
              </div>
            </details>
          )}

          {/* For a file that is wrong where the text is right: a last page left
              out of the split. The file is checked when it is chosen, so what
              the checks found is read before the button is pressed. */}
          {pdf && (
            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-ui-xs text-foreground-subtle">Replace only the PDF…</summary>
              <div className="mt-3 flex flex-col gap-3">
                <div data-file-drop ref={fileDropRef} className="file-drop-quiet flex flex-wrap items-center gap-3">
                  <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">
                    {pdfOnly ? "Choose a different PDF" : "Choose a PDF"}
                    <input
                      type="file"
                      className="sr-only"
                      accept="application/pdf,.pdf"
                      disabled={busy}
                      onChange={(e) => {
                        choosePdfOnly(e.target.files?.[0]);
                        e.target.value = ""; // the same file, corrected and chosen again, is a change
                      }}
                    />
                  </label>
                  <span className={pdfOnly ? "mono text-ui-xs text-foreground" : "text-ui-xs text-foreground-muted"}>
                    {pdfOnly ? `${pdfOnly.file.name}${pdfOnly.plan ? `, ${pdfOnly.plan.pageCount} ${pdfOnly.plan.pageCount === 1 ? "page" : "pages"}` : ""}` : "No file chosen"}
                  </span>
                </div>
                {pdfOnly?.plan?.checks.map((c) => (
                  <p key={c.message} className={c.level === "refuse" ? "text-ui-sm text-danger" : "text-ui-sm text-foreground-muted"}>
                    {c.level === "refuse" ? "Cannot continue: " : "Check: "}
                    {c.message}
                  </p>
                ))}
                {pdfOnly?.plan && pdfOnly.plan.refusals.length === 0 && (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="pdf-only-reason" className={lbl}>
                        Why it is being replaced
                      </label>
                      <input id="pdf-only-reason" className={`${inputCls} max-w-lg`} placeholder="The last page was missing" value={pdfReason} onChange={(e) => setPdfReason(e.target.value)} />
                    </div>
                    <button type="button" className="btn btn-primary self-start px-3 py-1.5 text-ui-xs" disabled={busy || !pdfReason.trim()} onClick={replacePdfOnly}>
                      {busy ? "Replacing…" : "Replace the PDF"}
                    </button>
                  </>
                )}
              </div>
            </details>
          )}
        </div>
      )}

      {/* Step 2 — what came out, before anything is replaced. */}
      {plan && (
        <div className="flex flex-col gap-3 rounded border border-border bg-surface px-3 py-3 text-ui-sm">
          <p className="font-medium">
            {plan.isAddition ? "Check this before it is added" : "Check this before it replaces the article"}
          </p>

          {plan.checks.map((c) => (
            <p
              key={c.message}
              className={c.level === "refuse" ? "text-ui-sm text-danger" : "text-ui-sm text-foreground-muted"}
            >
              {c.level === "refuse" ? "Cannot continue: " : "Check: "}
              {c.message}
            </p>
          ))}

          {/* 🛑 THE FIELDS ARRIVE FILLED IN, read out of the JATS the PDF has
              just become: the title, the subtitle, the abstract, the byline with
              ORCIDs and affiliations and the printed page range. They are for
              CHECKING, because the extraction is mechanical and the person doing
              the checking has the printed page in front of them; nothing here is
              applied without them seeing it. */}
          {meta ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="derived-title" className={lbl}>
                  Title
                </label>
                <input
                  id="derived-title"
                  className={inputCls}
                  value={meta.title}
                  onChange={(e) => setField("title", e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="derived-subtitle" className={lbl}>
                  Subtitle
                </label>
                <input
                  id="derived-subtitle"
                  className={inputCls}
                  value={meta.subtitle}
                  onChange={(e) => setField("subtitle", e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className={lbl}>Authors</span>
                {meta.authors.map((a, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2">
                    <input
                      className={`${inputCls} min-w-[180px] flex-1`}
                      value={a.name}
                      aria-label={`Author ${i + 1} name`}
                      placeholder="Name"
                      onChange={(e) => setAuthor(i, { name: e.target.value })}
                    />
                    <input
                      className={`${inputCls} min-w-[180px] flex-1`}
                      value={a.affiliation}
                      aria-label={`Author ${i + 1} affiliation`}
                      placeholder="Affiliation"
                      onChange={(e) => setAuthor(i, { affiliation: e.target.value })}
                    />
                    <input
                      className={`${inputCls} w-[190px] font-mono text-ui-sm`}
                      value={a.orcid}
                      aria-label={`Author ${i + 1} ORCID`}
                      placeholder="ORCID"
                      onChange={(e) => setAuthor(i, { orcid: e.target.value })}
                    />
                    <button
                      type="button"
                      className="text-ui-xs text-foreground-subtle underline-offset-2 hover:text-primary hover:underline"
                      onClick={() => setMeta((m) => (m ? { ...m, authors: m.authors.filter((_, n) => n !== i) } : m))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost self-start px-3 py-1.5 text-ui-xs"
                  onClick={() => setMeta((m) => (m ? { ...m, authors: [...m.authors, { name: "", orcid: "", affiliation: "" }] } : m))}
                >
                  Add an author
                </button>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="derived-abstract" className={lbl}>
                  Abstract
                </label>
                <textarea
                  id="derived-abstract"
                  rows={4}
                  className={inputCls}
                  value={meta.abstract}
                  onChange={(e) => setField("abstract", e.target.value)}
                />
              </div>

              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="derived-first-page" className={lbl}>
                    First page
                  </label>
                  <input
                    id="derived-first-page"
                    inputMode="numeric"
                    className={`${inputCls} w-24`}
                    value={meta.firstPage}
                    onChange={(e) => setField("firstPage", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="derived-last-page" className={lbl}>
                    Last page
                  </label>
                  <input
                    id="derived-last-page"
                    inputMode="numeric"
                    className={`${inputCls} w-24`}
                    value={meta.lastPage}
                    onChange={(e) => setField("lastPage", e.target.value)}
                  />
                </div>
                {/* Read, shown, and not written. Applying the PDF assigns and
                    deposits the DOI; a number found in the file is evidence
                    that the pipeline minted one, not an instruction to record it. */}
                {plan.derived?.doi && (
                  <p className="mono text-ui-xs text-foreground-subtle">DOI in the file: {plan.derived.doi}</p>
                )}
              </div>

              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui-xs">
                <dt className="text-foreground-subtle">Text</dt>
                <dd>{plan.after.chars.toLocaleString()} characters</dd>
                <dt className="text-foreground-subtle">References</dt>
                <dd>{plan.after.references}</dd>
                <dt className="text-foreground-subtle">Pages</dt>
                <dd>{plan.after.pageCount}</dd>
              </dl>
            </div>
          ) : (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui-xs">
              <dt className="text-foreground-subtle">Title read</dt>
              <dd>{plan.extractedTitle ?? "None found"}</dd>
              <dt className="text-foreground-subtle">Text</dt>
              <dd>
                {plan.before.chars.toLocaleString()} → {plan.after.chars.toLocaleString()} characters
              </dd>
              <dt className="text-foreground-subtle">References</dt>
              <dd>
                {plan.before.references} → {plan.after.references}
              </dd>
              <dt className="text-foreground-subtle">Pages</dt>
              <dd>{plan.after.pageCount}</dd>
            </dl>
          )}

          <p className="max-h-32 overflow-auto rounded border border-border bg-surface-sunken p-2 text-ui-xs text-foreground-muted">
            {plan.preview}…
          </p>

          {/* 🛑 IT ASKS. A rebuild regenerates every rendition, which is why they
              cannot drift, but the office may have replaced the full text by hand
              since; the provenance column is how this screen can tell.

              The tick is OFF, always. Regenerating keeps the renditions
              consistent; the exception is this box, ticked in front of the file's
              own date. Pre-ticking it from the plan would quietly move the default.

              And the cost is IN THE LABEL, because it is real: a kept full text
              beside a newly built PDF is two versions of the paper. Chosen on
              purpose is a different thing from happening in silence. */}
          {plan.overrides.map((o) => {
            const on = asDate(o.provenanceAt);
            return (
              <ActionRequired key={o.format}>
                <p>
                  The {o.format === "html" ? "full text" : FORMAT_LABEL[o.format] ?? o.format.toUpperCase()} here was uploaded by hand
                  {on ? ` on ${on}` : ""}. Rebuilding replaces it.
                </p>
                {/* items-start, not items-center: the label wraps to two lines
                    at 390px and a centred box then floats between them. */}
                <label className="mt-1.5 flex items-start gap-2 text-ui-sm">
                  <input
                    className="mt-1"
                    type="checkbox"
                    checked={keepUploaded.includes(o.format)}
                    onChange={(e) =>
                      setKeepUploaded((k) =>
                        e.target.checked ? [...k, o.format] : k.filter((f) => f !== o.format),
                      )
                    }
                  />
                  Keep the uploaded version, though the rebuilt PDF may not match it
                </label>
              </ActionRequired>
            );
          })}

          {/* The reason is the record of a CORRECTION. There is nothing to
              record on a first publication, so it is not asked for — and the
              confirm route agrees, because both read the same plan flag. */}
          {!plan.isAddition && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="rebuild-reason" className={lbl}>
                Why it is being replaced
              </label>
              <input
                id="rebuild-reason"
                className={`${inputCls} max-w-lg`}
                placeholder="Author's name was misspelled throughout"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn btn-primary px-3 py-1.5 text-ui-xs"
              disabled={busy || plan.refusals.length > 0 || (!plan.isAddition && !reason.trim()) || (meta != null && !meta.title.trim())}
              onClick={confirm}
            >
              {plan.isAddition ? (busy ? "Adding…" : "Add the article") : busy ? "Replacing…" : "Replace the article"}
            </button>
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-ui-xs"
              disabled={busy}
              onClick={() => {
                setPlan(null);
                setKeepUploaded([]);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* What it used to be. Only shown once there is something to show. */}
      {revisions.length > 0 && (
        <details className="mt-1 text-ui-sm">
          <summary className="cursor-pointer text-ui-xs text-foreground-subtle">
            Previous versions ({revisions.length})
          </summary>
          <ul className="mt-2 flex flex-col gap-2">
            {revisions.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline gap-2 text-ui-xs">
                <span className="text-foreground-subtle">{new Date(r.supersededAt).toLocaleDateString("en-GB")}</span>
                <span>{r.reason ?? "No reason recorded"}</span>
                {r.galleys.map((g) => (
                  <a
                    key={g.format}
                    href={`/api/journal/revisions/${r.id}/${g.format}`}
                    className="text-primary no-underline hover:underline"
                  >
                    {g.format.toUpperCase()}
                  </a>
                ))}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
