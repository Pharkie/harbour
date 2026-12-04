import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { fileDropRef } from "../lib/file-drop";
import { issueName } from "../lib/issue-name";
import { JOURNAL_TITLE } from "../lib/org";
import { inputCls, inputRowCls, lbl } from "./field-styles";
import { useConfirm } from "./useConfirm";

// Publishing a journal issue, from a browser. docs/journal-pipeline-server.md.
//
// 🛑 STEP 2 IS NOT A FORMALITY, and the design turns on that. The contents are
// DERIVED from the issue's own contents page, and derivation is a DRAFT. Over
// the last ten issues, excluding the individual book reviews the contents page
// does not list: 152 of 152 entries found, 152/152 first pages, 151/152 last
// pages, 150/152 titles, 131/152 bylines — where 20 of the 21 byline misses are
// editorials, which print none.
//
// So most of this step is reading. What always needs a person is the individual
// book reviews — about 4.8 an issue, twice a year — which are not on the
// contents page at all. Deriving those needs the layout model (without it, 8
// of 48 found and 12 invented).

type Stage = "derive" | "validate" | "split" | "extract" | "jats" | "crossref" | "galleys";


// Field group: label + control, the same shape ArticleDetail uses. NOT a
// <label> element — it can wrap more than one control.
//
// 🛑 NO `hint` PROP: nothing goes under a control. A constraint the pipeline
// enforces comes back as an error naming it, which is where it belongs.
function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className={lbl}>{label}</span>
      {children}
    </div>
  );
}

/** The four steps, named as the person doing them would name them. Publishing an
 *  issue is rare — a few times a year — so nobody arrives knowing how long it is
 *  or where they are in it; without this the upload screen is a lone file box on
 *  an empty page and gives no clue that three more steps follow. */
const STEP_NAMES = ["Upload", "Contents", "Build", "Publish"] as const;

function Steps({ current }: { current: number }) {
  return (
    <ol className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs">
      {STEP_NAMES.map((name, i) => {
        const n = i + 1;
        const state = n < current ? "done" : n === current ? "current" : "todo";
        return (
          <li key={name} className="flex items-center gap-2">
            {i > 0 && <span aria-hidden className="text-foreground-subtle">›</span>}
            <span
              aria-current={state === "current" ? "step" : undefined}
              className={
                state === "current" ? "font-medium text-foreground"
                : state === "done" ? "text-foreground-muted"
                : "text-foreground-subtle"
              }
            >
              {state === "done" && <span aria-hidden>✓ </span>}
              {n}. {name}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const STAGE_LABELS: Record<Stage, string> = {
  derive: "Reading the contents page",
  validate: "Checking the contents",
  split: "Splitting the PDF into articles",
  extract: "Reading the text of each article",
  jats: "Building the archival record",
  crossref: "Matching references against Crossref",
  galleys: "Rendering the reading versions",
};

/** The stages the Build step runs, in order. `derive` and `validate` happen
 *  before the gate; `crossref` needs the network and is offered separately. */
const BUILD_STAGES: Stage[] = ["split", "extract", "jats", "galleys"];

type Build = {
  id: string;
  status: "uploaded" | "deriving" | "awaiting_review" | "building" | "awaiting_publish" | "published" | "failed";
  stage: Stage | null;
  requestedByLabel: string;
  sourceFilename: string | null;
  volume: string | null;
  log: string | null;
  error: string | null;
  publishedIssueId: string | null;
  createdAt: string;
};

type TocArticle = {
  title?: string;
  authors?: string;
  section?: string;
  pdf_page_start?: number;
  pdf_page_end?: number;
  journal_page_start?: number;
  journal_page_end?: number;
  book_title?: string;
  book_author?: string;
  book_year?: number;
  publisher?: string;
};
type Toc = { volume?: number; issue?: number; date?: string; articles?: TocArticle[]; _derived?: { warnings?: string[]; page_offset?: number } };

type PlanArticle = {
  order: number;
  title: string;
  tocTitle: string | null;
  authors: string;
  section: string | null;
  warnings: string[];
  /** The integrity sweep's checks on this article: candidates to read, never a bar to publishing. */
  findings?: { check: string; sample: string }[];
};

const SECTIONS = ["Editorial", "Articles", "Book Reviews", "Book Review Editorial"];

async function api(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body;
}

export function AddIssue() {
  const [build, setBuild] = useState<Build | null>(null);
  const [toc, setToc] = useState<Toc | null>(null);
  // 🛑 `null` UNTIL THE SERVER HAS ANSWERED — NOT AN OPTIMISTIC `true`.
  //
  // A guess that flips to `configured: false` takes the `if (!configured)`
  // early return below — a wholly different tree — so React remounts
  // <EmptyIssueForm> underneath whoever is typing in it and silently drops the
  // keystroke. The empty-issue form is the one route to a new issue on a
  // deployment with no pipeline.
  //
  // So the screen does not guess: the shell paints at once and the body waits
  // for the answer. A failed probe falls back to `true` (below) rather than
  // hiding the pipeline behind a network blip.
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<{ warnings: string[]; articles: PlanArticle[] } | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [meta, setMeta] = useState({ volume: "", number: "", title: JOURNAL_TITLE, publishedDate: "" });
  const [published, setPublished] = useState<{ issueId: string | null; warnings: string[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { confirm, confirmDialog } = useConfirm();

  const refresh = useCallback(async (id: string) => {
    const body = await api(`/api/journal/issue-builds/${id}`);
    setBuild(body.build as Build);
    setToc((body.toc as Toc) ?? null);
    setConfigured(body.configured !== false);
    return body.build as Build;
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const body = await api("/api/journal/issue-builds");
        const latest = body.build as Build | null;
        // 🛑 THE BUILD FIRST WHEN THERE IS ONE, so the screen is revealed once
        // rather than in two steps. `refresh` sets `configured` itself, from the
        // same server field; setting it here as well would paint step 1 — which
        // carries the empty-issue form — for as long as the second request takes,
        // and then replace it. Same remount, same lost keystroke, one layer down.
        if (latest) await refresh(latest.id);
        else setConfigured(body.configured !== false);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        // A probe that did not answer must not read as "no pipeline": that would
        // hide the PDF route on a deployment that has one. Fall back to the full
        // screen, with the error above it.
        setConfigured((c) => c ?? true);
      }
    })();
  }, [refresh]);

  // 🛑 Poll only while something is actually running. A screen that polls
  // forever is a screen that keeps a container awake and a log growing for no
  // reason, and "deriving"/"building" are the only states where the answer can
  // change without somebody clicking.
  useEffect(() => {
    if (!build) return;
    const running = build.status === "deriving" || build.status === "building" || build.status === "uploaded";
    if (!running) return;
    const timer = setInterval(() => void refresh(build.id).catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [build, refresh]);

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
    guard(async () => {
      const file = fileRef.current?.files?.[0];
      if (!file) throw new Error("Choose the issue PDF.");
      const form = new FormData();
      form.append("pdf", file);
      const body = await api("/api/journal/issue-builds", { method: "POST", body: form });
      await refresh((body.build as Build).id);
    });

  const runStage = (stage: Stage) =>
    guard(async () => {
      if (!build) return;
      await api(`/api/journal/issue-builds/${build.id}/stages/${stage}`, { method: "POST" });
      await refresh(build.id);
    });

  const runBuild = () =>
    guard(async () => {
      if (!build) return;
      // One at a time: the pipeline runs a single stage and the screen follows
      // it, rather than firing all four and hoping.
      await api(`/api/journal/issue-builds/${build.id}/stages/split`, { method: "POST" });
      await refresh(build.id);
    });

  /**
   * 🛑 THE OFFICE TYPES PRINTED PAGE NUMBERS; toc.json STORES 0-BASED INDICES.
   *
   * `split2` hands `pdf_page_start` to PyMuPDF's insert_pdf(from_page=…), so it
   * is an index, while the issue prints 422 — and `validate_toc.py` REQUIRES
   * pdf_page_start/end on every article. Without this conversion a row the
   * office adds by hand (which is exactly the book reviews, the only rows they
   * ever add) has no pdf_page_* at all and the save comes back 422 naming two
   * fields the screen has no input for.
   *
   * The offset comes from the deriver, which measured it off the printed folios.
   */
  function withPdfPages(t: Toc): Toc {
    const offset = t._derived?.page_offset;
    if (offset == null) return t;
    return {
      ...t,
      articles: (t.articles ?? []).map((a) => {
        const start = a.journal_page_start;
        const end = a.journal_page_end;
        return {
          ...a,
          ...(start != null ? { pdf_page_start: start - offset } : {}),
          ...(end != null ? { pdf_page_end: end - offset } : {}),
        };
      }),
    };
  }

  const saveToc = () =>
    guard(async () => {
      if (!build || !toc) return false;
      await api(`/api/journal/issue-builds/${build.id}/toc`, {
        method: "PUT",
        body: JSON.stringify(withPdfPages(toc)),
        headers: { "Content-Type": "application/json" },
      });
      await refresh(build.id);
      return true;
    });

  const dryRun = useCallback(
    () =>
      guard(async () => {
        if (!build) return;
        const body = await api(`/api/journal/issue-builds/${build.id}/publish`);
        setPlan(body.plan as { warnings: string[]; articles: PlanArticle[] });
      }),
    [build],
  );

  // Load the publish plan as soon as the build reaches the publish step.
  // 🛑 ONCE PER BUILD, tracked in a ref rather than by `plan === null`. On a
  // failure the plan stays null and `busy` flips back to false, so a condition
  // written off those two alone re-fires the moment it settles and retries the
  // same failing request forever.
  const planned = useRef<string | null>(null);
  useEffect(() => {
    if (!build || build.status !== "awaiting_publish") return;
    if (planned.current === build.id) return;
    planned.current = build.id;
    void dryRun();
  }, [build, dryRun]);

  const publish = (editors: string) =>
    guard(async () => {
      if (!build) return;
      const body = await api(`/api/journal/issue-builds/${build.id}/publish`, {
        method: "POST",
        body: JSON.stringify({ editors }),
        headers: { "Content-Type": "application/json" },
      });
      // The import's own warnings exist NOWHERE ELSE — markPublished records only
      // the status and the issue id, and the import runs in the app rather than
      // the pipeline container, so build.log never sees them ("Created a new
      // section … check it is not a variant spelling", "No issue.pdf in the
      // folder", storage failures).
      const result = body.result as { issueId?: string; warnings?: string[] } | undefined;
      setPublished({ issueId: result?.issueId ?? null, warnings: result?.warnings ?? [] });
      await refresh(build.id);
    });

  /** Create an issue from its details alone, with no PDF and no pipeline. */
  const createFromDetails = () =>
    guard(async () => {
      const body = await api("/api/journal/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          volume: Number(meta.volume),
          number: Number(meta.number),
          title: meta.title,
          publishedDate: meta.publishedDate || undefined,
        }),
      });
      const issue = body.issue as { id: string } | undefined;
      if (issue?.id) window.location.assign(`/admin/journal/issues/${issue.id}`);
    });

  const discard = () =>
    guard(async () => {
      if (!build) return;
      // Named, because "Discard" one Tab from the primary button is a real
      // misclick and the typed book-review rows are not recoverable.
      const typedRows = toc?.articles?.length ?? 0;
      if (
        !(await confirm({
          title: "Discard this issue",
          facts: [
            typedRows > 0 && `${typedRows} contents ${typedRows === 1 ? "row" : "rows"} go, including anything typed into them.`,
            "The PDF is not published.",
          ],
          confirmLabel: "Discard the issue",
          cancelLabel: "Keep working on it",
        }))
      )
        return;
      await api(`/api/journal/issue-builds/${build.id}`, { method: "DELETE" });
      setToc(null);
      setPlan(null);
      // 🛑 NOT `refresh(build.id)`: that re-reads the row just thrown away and
      // puts the screen back where it started, with no way out. There is no
      // build now; clearing it returns to the upload form.
      setBuild(null);
      setFileName(null);
      planned.current = null;
    });

  function editArticle(index: number, patch: Partial<TocArticle>) {
    setToc((t) => {
      if (!t) return t;
      const articles = [...(t.articles ?? [])];
      articles[index] = { ...articles[index], ...patch };
      return { ...t, articles };
    });
  }

  function addArticle() {
    setToc((t) => (t ? { ...t, articles: [...(t.articles ?? []), { section: "Book Reviews" }] } : t));
  }

  function removeArticle(index: number) {
    setToc((t) => (t ? { ...t, articles: (t.articles ?? []).filter((_, i) => i !== index) } : t));
  }

  // The shell, while the probe is in flight. Deliberately just the chrome:
  // which body belongs here is the question being asked (see `configured`).
  if (configured === null) {
    return (
      <div className="mx-auto max-w-3xl px-7 py-8">
        <Link to="/journal" className="text-small no-underline text-foreground-muted hover:text-primary">← Journal</Link>
        <h1 className="mt-2 text-h2">New issue</h1>
      </div>
    );
  }

  if (!configured) {
    return (
      <div className="mx-auto max-w-3xl px-7 py-8">
        <Link to="/journal" className="text-small no-underline text-foreground-muted hover:text-primary">← Journal</Link>
        <h1 className="mt-2 text-h2">New issue</h1>
        {/* 🛑 THE EMPTY-ISSUE ROUTE MUST SURVIVE THIS BRANCH. It exists for when
            the pipeline cannot help, so hiding it when the pipeline is absent
            would leave no way to create an issue at all. CI never configures
            the pipeline. */}
        <p className="mt-4 text-body text-foreground-muted">
          The pipeline is not configured on this deployment, so an issue cannot be built from a PDF here. You can still
          create an empty issue and add each article to it.
        </p>
        <EmptyIssueForm meta={meta} setMeta={setMeta} busy={busy} onCreate={() => void createFromDetails()} />
      </div>
    );
  }

  const step =
    !build || build.status === "published" ? 1
    // Reading the contents belongs to step 2 — it is what step 2 is waiting for.
    : build.status === "uploaded" || build.status === "deriving" ? 2
    : build.status === "awaiting_review" ? 2
    : build.status === "awaiting_publish" ? 4
    : build.status === "failed" ? 0
    : 3;

  // One centred column, but the contents table is a six-column data grid and a
  // reading-width column truncates the titles — which are the thing you are
  // there to check. So the column widens for that step only.
  const column = step === 2 ? "max-w-7xl" : "max-w-3xl";

  return (
    <div className={`mx-auto ${column} px-7 py-8`}>
      <Link to="/journal" className="text-small no-underline text-foreground-muted hover:text-primary">← Journal</Link>
      <h1 className="mt-2 text-h2">New issue</h1>
      {step > 0 && <Steps current={step} />}

      {error && (
        <p role="alert" className="notice notice-danger mt-4 text-body">
          {error}
        </p>
      )}

      {/* Published — the wizard's actual end, and where the import's warnings
          go. Without it the upload form reappears, which reads as "nothing
          happened". Shown ahead of step 1, which `published` otherwise falls
          through to. */}
      {build?.status === "published" && published && (
        <div className="mt-6">
          <h2 className="text-h3">{build.volume ?? build.sourceFilename} is published</h2>
          {published.warnings.length > 0 && (
            <>
              <p className="mt-4 text-body font-medium">It went out with these warnings:</p>
              <ul className="mt-1 list-disc space-y-1 pl-6 text-small text-foreground-muted">
                {published.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </>
          )}
          <div className="mt-6 flex flex-wrap gap-3">
            {published.issueId && (
              <Link to={`/journal/issues/${published.issueId}`} className="btn btn-primary no-underline">
                Open the issue
              </Link>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setBuild(null);
                setPublished(null);
                setToc(null);
                setPlan(null);
                setFileName(null);
                planned.current = null;
              }}
            >
              Publish another issue
            </button>
          </div>
        </div>
      )}

      {/* Step 1 — upload. */}
      {step === 1 && !published && (
        <div className="mt-6">
          <h2 className="text-h3">New issue from the whole PDF</h2>
          {/* No hint under the picker. derive_toc.py refuses a scan, a file
              with no CONTENTS page in the first ten, and a retired contents
              layout, and the API caps the upload at 100 MB — each of those
              comes back as a named error on the step below, which is where a
              mistake belongs. */}
          <Labelled label="The issue PDF">
            <div data-file-drop ref={fileDropRef} className="flex flex-wrap items-center gap-3 rounded border border-dashed border-border bg-recessed px-3 py-3 text-ui-sm">
              {/* 🛑 `sr-only`, NOT `hidden`. `hidden` is `display: none`, which
                  takes the input out of the tab order, and a <label> is not
                  focusable either, so the picker would be unreachable by keyboard.
                  `sr-only` keeps it focusable and operable with Space; the ring goes
                  on the label via focus-within, since a 1px sr-only element cannot
                  show one. docs/keyboard.md. */}
              <label className="btn btn-ghost cursor-pointer px-3 py-1.5 text-ui-xs focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--color-primary)]">                {fileName ? "Choose a different PDF" : "Choose a PDF"}
                <input
                  id="issue-pdf"
                  ref={fileRef}
                  type="file"
                  className="sr-only"
                  accept="application/pdf,.pdf"
                  onChange={(e) => setFileName(e.target.files?.[0]?.name ?? null)}
                />
              </label>
              <span className={fileName ? "mono text-ui-xs text-foreground" : "text-foreground-muted"}>
                {fileName ?? "No file chosen"}
              </span>
            </div>
          </Labelled>
          {/* 🛑 NAME IT AFTER THE SUBMISSION, not the result. This button hands
              the file to the server to work on; a verb phrase describing the
              outcome ("Read the contents") reads as an instruction to the
              person clicking it. */}
          <button type="button" className="btn btn-primary mt-4" disabled={busy || !fileName} onClick={() => void upload()}>
            {busy ? "Processing…" : "Process PDF"}
          </button>
          <EmptyIssueForm meta={meta} setMeta={setMeta} busy={busy} onCreate={() => void createFromDetails()} />

          {build?.status === "published" && (
            <p className="mt-6 text-ui-xs text-foreground-subtle">
              Last published: {build.volume ?? build.sourceFilename} by {build.requestedByLabel}.
            </p>
          )}
        </div>
      )}

      {/* 🛑 The contents can be MISSING here: the GET route deliberately
          swallows a pipeline error so a build stays readable when the
          container is down, so this step must still show a message and
          Discard. */}
      {/* Still reading. Distinct from the failure below. */}
      {step === 2 && !toc && build && (build.status === "uploaded" || build.status === "deriving") && (
        <div className="mt-6">
          <p className="text-body text-foreground-muted">Reading the contents page of {build.sourceFilename}…</p>
        </div>
      )}

      {step === 2 && !toc && build && build.status === "awaiting_review" && (
        <div className="mt-6">
          <h2 className="text-h3">The contents could not be read</h2>
          <p className="mt-2 text-body text-foreground-muted">
            The pipeline may be restarting. Reload in a moment; if it persists, discard this issue and upload it again.
          </p>
          <div className="mt-4 flex gap-3">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void refresh(build.id)}>
              Try again
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void discard()}>
              Discard
            </button>
          </div>
        </div>
      )}

      {/* Step 2 — check the contents */}
      {step === 2 && toc && (
        <div className="mt-6">
          <h2 className="text-h3">
            Check the contents of {toc.volume != null ? issueName({ volume: toc.volume, number: toc.issue ?? null }) : build?.sourceFilename}
          </h2>
          {(toc._derived?.warnings ?? []).length > 0 && (
            <ul className="mt-3 list-disc space-y-1 pl-6 text-small text-foreground-muted">
              {(toc._derived?.warnings ?? []).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-small">
              <thead>
                <tr className="border-b border-border text-left">
                  <th className="w-[30%] py-2 pr-3">Title</th>
                  <th className="w-[16%] py-2 pr-3">Authors</th>
                  <th className="py-2 pr-3">Section</th>
                  <th className="py-2 pr-3">Pages</th>
                  <th className="w-[22%] py-2 pr-3">Book (reviews only)</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {(toc.articles ?? []).map((a, i) => (
                  <tr key={i} className="border-b border-border align-top">
                    <td className="py-2 pr-3">
                      <input
                        aria-label={`Title, row ${i + 1}`}
                        className={`${inputRowCls} text-ui-sm`}
                        value={a.title ?? ""}
                        onChange={(e) => editArticle(i, { title: e.target.value })}
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <input
                        aria-label={`Authors, row ${i + 1}`}
                        className={`${inputRowCls} text-ui-sm`}
                        value={a.authors ?? ""}
                        onChange={(e) => editArticle(i, { authors: e.target.value })}
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <select
                        aria-label={`Section, row ${i + 1}`}
                        className={`${inputRowCls} w-auto text-ui-sm`}
                        value={a.section ?? "Articles"}
                        onChange={(e) => editArticle(i, { section: e.target.value })}
                      >
                        {SECTIONS.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      {/* 🛑 PRINTED page numbers, never a PDF index. toc.json
                          stores a 0-based index because split2 hands it to
                          PyMuPDF's insert_pdf(from_page=…), while the issue
                          prints 422 — asking anyone to convert that invites an
                          off-by-one that looks plausible. */}
                      <input
                        aria-label={`First printed page, row ${i + 1}`}
                        className={`${inputRowCls} w-16 text-ui-sm`}
                        inputMode="numeric"
                        value={a.journal_page_start ?? ""}
                        onChange={(e) => editArticle(i, { journal_page_start: Number(e.target.value) || undefined })}
                      />
                      <span className="px-1">–</span>
                      <input
                        aria-label={`Last printed page, row ${i + 1}`}
                        className={`${inputRowCls} w-16 text-ui-sm`}
                        inputMode="numeric"
                        value={a.journal_page_end ?? ""}
                        onChange={(e) => editArticle(i, { journal_page_end: Number(e.target.value) || undefined })}
                      />
                    </td>
                    <td className="py-2 pr-3">
                      {a.section === "Book Reviews" ? (
                        <div className="space-y-1">
                          <input
                            aria-label={`Book title, row ${i + 1}`}
                            placeholder="Book title"
                            className={`${inputRowCls} text-ui-sm`}
                            value={a.book_title ?? ""}
                            onChange={(e) => editArticle(i, { book_title: e.target.value })}
                          />
                          <input
                            aria-label={`Book author, row ${i + 1}`}
                            placeholder="Book author"
                            className={`${inputRowCls} text-ui-sm`}
                            value={a.book_author ?? ""}
                            onChange={(e) => editArticle(i, { book_author: e.target.value })}
                          />
                          <div className="flex gap-1">
                            <input
                              aria-label={`Year, row ${i + 1}`}
                              placeholder="Year"
                              className={`${inputRowCls} w-20 text-ui-sm`}
                              inputMode="numeric"
                              value={a.book_year ?? ""}
                              onChange={(e) => editArticle(i, { book_year: Number(e.target.value) || undefined })}
                            />
                            <input
                              aria-label={`Publisher, row ${i + 1}`}
                              placeholder="Publisher"
                              className={`${inputRowCls} text-ui-sm`}
                              value={a.publisher ?? ""}
                              onChange={(e) => editArticle(i, { publisher: e.target.value })}
                            />
                          </div>
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2">
                      <button type="button" className="btn btn-ghost btn-sm lg:h-auto lg:py-1 lg:text-small" onClick={() => removeArticle(i)} aria-label={`Remove row ${i + 1}`}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <button type="button" className="btn btn-ghost" onClick={addArticle}>
              Add a row
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void saveToc()}>
              Save
            </button>
            {/* 🛑 Only builds if the save actually succeeded. `guard` swallows
                the error to show it, so a rejected save still RESOLVES; chained
                on that, the build would split the PDF using contents the
                validator had just refused. */}
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                void (async () => {
                  if ((await saveToc()) === true) await runBuild();
                })();
              }}
            >
              {busy ? "Working…" : "Save and build"}
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void discard()}>
              Discard
            </button>
          </div>
        </div>
      )}

      {/* Step 3 — building */}
      {step === 3 && build && (
        <div className="mt-6">
          <h2 className="text-h3">Building {build.volume ?? build.sourceFilename}</h2>
          {/* ONE list, not two: each stage's state and its action on the
              same row.

              Each stage is still started explicitly, so a failure stops here
              rather than cascading and can be retried without redoing the split.
              🛑 IN ORDER: a stage pressed before the one it depends on would
              run, fail on missing files, and the log would blame the wrong
              stage. */}
          <ol className="mt-4 divide-y divide-border border-y border-border">
            {BUILD_STAGES.map((s, i) => {
              // 🛑 `indexOf` RETURNS -1 FOR THE STAGES THAT ARE NOT IN THIS LIST.
              // `Stage` also holds `derive` and `crossref`, and a successful
              // Crossref is stored as stage `crossref`. Read as -1, the list would
              // reset to nothing-done and offer only "Run" on split, which re-runs
              // the JATS build and throws away the DOIs Crossref had just written.
              //
              // A build with no stage is at -1, not 0: `?? "split"` would offer
              // extract before split.
              const at =
                build.stage === "crossref" ? BUILD_STAGES.indexOf("jats")
                : build.stage ? BUILD_STAGES.indexOf(build.stage as Stage)
                : -1;
              const done = i < at;
              const current = build.stage === s;
              // 🛑 `at >= 0` OR SPLIT IS OFFERED DURING DERIVE. `derive` and
              // `validate` are not in BUILD_STAGES, so `at` is -1 while the
              // contents are being read, and `i === at + 1` alone would make split
              // live: it would run against the DRAFT toc.json and skip the review
              // table, publishing the issue without its book reviews.
              const next = at >= 0 && (i === at + 1 || (current && !busy));
              return (
                <li key={s} className="flex items-center gap-3 py-2.5 text-body">
                  <span aria-hidden className="w-4 text-center text-foreground-subtle">
                    {done ? "✓" : current ? "…" : "·"}
                  </span>
                  <span className={current ? "font-medium" : done ? "text-foreground-muted" : "text-foreground-subtle"}>
                    {STAGE_LABELS[s]}
                  </span>
                  {next && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm ml-auto"
                      disabled={busy}
                      onClick={() => void runStage(s)}
                    >
                      {current ? "Run again" : "Run"}
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
          {/* Crossref is not one of the four: it needs the network, it is
              optional, and it can be run at any point. Off the numbered list so
              it does not look like a stage that is being skipped. */}
          <div className="mt-4">
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runStage("crossref")}>
              {STAGE_LABELS.crossref}
            </button>
          </div>
        </div>
      )}

      {/* Step 4 — review and publish */}
      {step === 4 && build && (
        <div className="mt-6">
          <h2 className="text-h3">Publish {build.volume}</h2>
          {/* The plan loads itself: behind a "Show what will be published"
              button, the last step would be a heading and one control that
              everyone presses. */}
          {!plan && <p className="mt-4 text-body text-foreground-muted">{busy ? "Reading the build…" : "Nothing to show yet."}</p>}
          {plan && (
            <>
              {plan.warnings.length > 0 && (
                <ul className="mt-4 list-disc space-y-1 pl-6 text-small text-foreground-muted">
                  {plan.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
              <IntegritySummary articles={plan.articles} />
              <ol className="mt-4 space-y-1 text-small">
                {/* 🛑 SHOW THE PER-ARTICLE WARNINGS. They are the non-fatal set (no
                    PDF galley, no authors in the JATS, toc.json and the JATS naming
                    different titles), each on an article about to publish anyway,
                    and a disagreement between the two is exactly what the office is
                    here to catch. The CLI prints them too
                    (scripts/ops/import-issue.ts). */}
                {plan.articles.map((a) => (
                  <li key={a.order}>
                    <span className="font-medium">{a.title}</span>
                    {a.authors ? ` · ${a.authors}` : ""} <span className="text-foreground-subtle">({a.section})</span>
                    {a.tocTitle && a.tocTitle !== a.title && (
                      <span className="block text-ui-xs text-foreground-subtle">Contents page says: {a.tocTitle}</span>
                    )}
                    {a.warnings.length > 0 && (
                      <ul className="mt-0.5 list-disc pl-5 text-ui-xs text-danger">
                        {a.warnings.map((w) => (
                          <li key={w}>{w}</li>
                        ))}
                      </ul>
                    )}
                    {(a.findings ?? []).length > 0 && (
                      <ul className="mt-0.5 list-disc pl-5 text-ui-xs text-warning" aria-label={`To check in ${a.title}`}>
                        {(a.findings ?? []).map((f) => (
                          <li key={f.check}>
                            <span className="font-medium">{f.check}</span>
                            {f.sample && <span className="text-foreground-muted">: {f.sample}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ol>
              <PublishForm busy={busy} onPublish={(editors) => void publish(editors)} />
            </>
          )}
        </div>
      )}

      {/* Failed */}
      {step === 0 && build && (
        <div className="mt-6">
          <h2 className="text-h3">{build.stage ? `${STAGE_LABELS[build.stage]} failed` : "This build failed"}</h2>
          <p className="mt-2 text-body">{build.error}</p>
          <div className="mt-4 flex flex-wrap gap-3">
            {build.stage && (
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runStage(build.stage!)}>
                Try again: {STAGE_LABELS[build.stage].toLowerCase()}
              </button>
            )}
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void discard()}>
              Discard and start again
            </button>
          </div>
        </div>
      )}

      {/* The escape hatch, always reachable — including after a failure, which
          is exactly when somebody needs the files. A plain link, because the
          response is the zip: no JavaScript, nothing to go wrong. */}
      {build && build.status !== "published" && (
        <p className="mt-8 text-small">
          <a className="underline" href={`/api/journal/issue-builds/${build.id}/download`}>
            Download the working folder
          </a>{" "}
          <span className="text-foreground-subtle">to finish this issue on a developer’s machine instead.</span>
        </p>
      )}

      {/* The log, always reachable. It is the whole of what a person debugging a
          failed issue has, so it is never summarised away. */}
      {build?.log && (
        <div className="mt-8">
          <button type="button" className="btn btn-ghost" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}>
            {showLog ? "Hide" : "Show"} the pipeline log
          </button>
          {showLog && (
            <pre className="mt-2 max-h-96 overflow-auto rounded border border-border bg-recessed-sunken p-3 text-caption">{build.log}</pre>
          )}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}

/** How many articles the integrity checks flagged; nothing when none were. */
function IntegritySummary({ articles }: { articles: PlanArticle[] }) {
  const flagged = articles.filter((a) => (a.findings ?? []).length > 0).length;
  if (!flagged) return null;
  return (
    <p className="mt-4 text-small font-medium" role="status">
      {flagged} of {articles.length} {articles.length === 1 ? "article" : "articles"} to check against the PDF
    </p>
  );
}

function PublishForm({ busy, onPublish }: { busy: boolean; onPublish: (editors: string) => void }) {
  const [editors, setEditors] = useState("");
  return (
    <div className="mt-6 border-t border-border pt-4">
      {/* The editorial's byline is not on the contents page — it is the issue's
          editors, which is an input to publishing rather than a fact about the
          PDF. Same value `import-issue.ts --editors` takes. */}
      <Labelled label="Issue editors">
        <input
          id="issue-editors"
          className={`${inputCls} w-full max-w-md`}
          placeholder="Clara Hale, Tom Okafor"
          value={editors}
          onChange={(e) => setEditors(e.target.value)}
        />
      </Labelled>
      <button type="button" className="btn btn-primary mt-4 block" disabled={busy} onClick={() => onPublish(editors)}>
        {busy ? "Publishing…" : "Publish this issue"}
      </button>
    </div>
  );
}

/** Create an issue from its details alone — no PDF, no pipeline. */
function EmptyIssueForm({
  meta,
  setMeta,
  busy,
  onCreate,
}: {
  meta: { volume: string; number: string; title: string; publishedDate: string };
  /** The setter itself, so the fields can update functionally rather than
   *  spreading whatever `meta` this render closed over. */
  setMeta: React.Dispatch<React.SetStateAction<{ volume: string; number: string; title: string; publishedDate: string }>>;
  busy: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="mt-8 border-t border-border pt-6">
      {/* No standfirst under the heading: this section is what is left
          when the upload above did not work, which the reader already
          knows by being here (docs/copy-style.md). */}
      <h2 className="text-h3">New empty issue</h2>
      <div className="mt-4 grid max-w-lg grid-cols-2 gap-3">
        <Labelled label="Volume">
          <input
            aria-label="Volume"
            className={inputCls}
            inputMode="numeric"
            value={meta.volume}
            onChange={(e) => setMeta((m) => ({ ...m, volume: e.target.value }))}
          />
        </Labelled>
        <Labelled label="Number">
          <input
            aria-label="Number"
            className={inputCls}
            inputMode="numeric"
            value={meta.number}
            onChange={(e) => setMeta((m) => ({ ...m, number: e.target.value }))}
          />
        </Labelled>
        <Labelled label="Title">
          <input aria-label="Issue title" className={inputCls} value={meta.title} onChange={(e) => setMeta((m) => ({ ...m, title: e.target.value }))} />
        </Labelled>
        <Labelled label="Published">
          <input
            aria-label="Published date"
            className={inputCls}
            type="date"
            value={meta.publishedDate}
            onChange={(e) => setMeta((m) => ({ ...m, publishedDate: e.target.value }))}
          />
        </Labelled>
      </div>
      <button
        type="button"
        className="btn btn-ghost mt-4"
        disabled={busy || !meta.volume.trim() || !meta.number.trim()}
        onClick={onCreate}
      >
        {busy ? "Creating…" : "Create the issue"}
      </button>
    </div>
  );
}
