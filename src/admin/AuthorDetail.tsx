import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { roleCan } from "../lib/capabilities";
import { displayOrcid } from "../lib/orcid";
import type { AdminAuthorFull, AdminAuthorRow, AuthorMergePlan, Me } from "./data";
import { Dialog, Facts } from "./Dialog";
import { inputCls, lbl } from "./field-styles";
import { usePersonHref } from "./me-context";
import { TypeAhead } from "./TypeAhead";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import { useConfirm } from "./useConfirm";

// One journal author: the record, what they are on, and the three acts on them.
//
// 🛑 DELETE IS ABSENT, NOT DISABLED, WHERE THERE ARE ARTICLES. `article_authors`
// cascades on `journal_authors`, so deleting an author who is on a byline takes
// them off their own published work. An author with articles is MERGED. A greyed
// button with a sentence saying why would be the explanation the control should
// not need (docs/copy-style.md).
//
// 🛑 THE MERGE DIALOG LISTS THE ARTICLES BY TITLE. What moves is the only
// question worth asking before an act nothing undoes, and a count does not
// answer it.

/** The iD as the field shows it, bare; a stored value that is not one, as it is. */
function orcidDigits(v: string | null): string {
  return v ? (displayOrcid(v) ?? v) : "";
}

export function AuthorDetail({ me }: { me: Me }) {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const mayWrite = roleCan(me.roles, "journal", "write");
  const personHref = usePersonHref();
  const { confirm, confirmDialog } = useConfirm();

  const [author, setAuthor] = useState<AdminAuthorFull | null>(null);
  const [others, setOthers] = useState<AdminAuthorRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState("");
  const [affiliation, setAffiliation] = useState("");
  const [orcid, setOrcid] = useState("");

  // Merging: the dialog, the author chosen, and the plan the service returned.
  const [mergeOpen, setMergeOpen] = useState(false);
  const [plan, setPlan] = useState<AuthorMergePlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [keepPrinted, setKeepPrinted] = useState(false);
  const mergeBtn = useRef<HTMLButtonElement>(null);

  const load = useMemo(
    () => () =>
      loadJson<{ author: AdminAuthorFull }>("the author", `/api/journal/authors/${id}`)
        .then((d) => {
          setAuthor(d.author);
          setName(d.author.name);
          setAffiliation(d.author.affiliation ?? "");
          setOrcid(orcidDigits(d.author.orcid));
        })
        .catch((e) => setError(loadMessage(e))),
    [id],
  );

  useEffect(() => {
    // 🛑 THE ROUTE CHANGES WITHOUT A REMOUNT. A merge lands on the SURVIVOR's
    // `/journal/authors/:id`, which is the same route, so React keeps this
    // component and every piece of its state — and "Saved" sat on a record
    // nobody had saved, beside the record that had just absorbed another.
    setAuthor(null);
    setSaved(false);
    setSaveError(null);
    setError(null);
    void load();
    loadJson<{ authors: AdminAuthorRow[] }>("the authors", "/api/journal/authors")
      .then((d) => setOthers(d.authors))
      .catch(() => setOthers([]));
  }, [id, load]);

  const dirty =
    author !== null && (name !== author.name || affiliation !== (author.affiliation ?? "") || orcid !== orcidDigits(author.orcid));

  const save = async () => {
    setBusy(true);
    setSaveError(null);
    setSaved(false);
    try {
      const r = await fetch(`/api/journal/authors/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, affiliation: affiliation.trim() || null, orcid: orcid.trim() || null }),
      });
      const d = (await r.json()) as { author?: AdminAuthorFull; error?: string };
      if (!r.ok || !d.author) throw new Error(d.error ?? `HTTP ${r.status}`);
      setAuthor(d.author);
      setName(d.author.name);
      setAffiliation(d.author.affiliation ?? "");
      setOrcid(orcidDigits(d.author.orcid));
      setSaved(true);
      // The list behind this screen reads the same response on its next load.
      const fresh = await loadJson<{ authors: AdminAuthorRow[] }>("the authors", "/api/journal/authors").catch(() => null);
      if (fresh) setOthers(fresh.authors);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t save that.");
    } finally {
      setBusy(false);
    }
  };

  const openMerge = () => {
    setPlan(null);
    setPlanError(null);
    setTyped("");
    setKeepPrinted(false);
    setMergeOpen(true);
  };

  const pickMergeTarget = async (target: AdminAuthorRow) => {
    setPlan(null);
    setPlanError(null);
    setTyped("");
    try {
      const d = await loadJson<{ plan: AuthorMergePlan }>("the merge", `/api/journal/authors/${id}/merge?into=${target.id}`);
      setPlan(d.plan);
    } catch (e) {
      setPlanError(loadMessage(e));
    }
  };

  const doMerge = async () => {
    if (!plan) return;
    setBusy(true);
    setPlanError(null);
    try {
      const r = await fetch(`/api/journal/authors/${id}/merge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ into: plan.into.id, keepPrintedNames: keepPrinted }),
      });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setMergeOpen(false);
      navigate(`/journal/authors/${plan.into.id}`);
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : "Couldn’t merge those.");
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!author) return;
    const ok = await confirm({
      title: `Delete ${author.name}`,
      facts: ["On no articles", author.sourceRef && `Identity key ${author.sourceRef}`, author.memberId ? `Member record stays: ${author.memberName ?? "linked"}` : null],
      confirmLabel: `Delete ${author.name}`,
      cancelLabel: "Keep the record",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/journal/authors/${id}`, { method: "DELETE" });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      navigate("/journal/authors");
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t delete that.");
    } finally {
      setBusy(false);
    }
  };

  if (error) return <div className="px-7 py-8"><LoadError message={error} className="text-ui-sm text-danger" /></div>;
  if (!author) return <div className="px-7 py-12 text-center text-ui-sm text-foreground-subtle">Loading…</div>;

  const moving = plan?.articles.filter((a) => !a.alreadyOnSurvivor) ?? [];
  const alreadyThere = plan?.articles.filter((a) => a.alreadyOnSurvivor) ?? [];
  const typedMatches = typed.trim().toLowerCase().replace(/\s+/g, " ") === (plan?.into.name ?? "").toLowerCase().replace(/\s+/g, " ");

  return (
    <div className="mx-auto max-w-4xl px-7 py-6">
      <Link to="/journal/authors" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0">
        ← Authors
      </Link>
      <h1 className="font-serif text-ui-page font-semibold">{author.name}</h1>
      {author.printedNames.length > 0 && (
        <p className="mt-1 text-ui-sm text-foreground-muted">Also published as {author.printedNames.join(", ")}</p>
      )}

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className={lbl}>Name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} disabled={!mayWrite} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={lbl}>Affiliation</span>
          <input className={inputCls} value={affiliation} onChange={(e) => setAffiliation(e.target.value)} disabled={!mayWrite} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={lbl}>ORCID iD</span>
          <input className={inputCls} value={orcid} onChange={(e) => setOrcid(e.target.value)} placeholder="0000-0002-1825-0097" disabled={!mayWrite} />
        </label>
        <div className="flex flex-col gap-1">
          <span className={lbl}>Member record</span>
          <span className="text-ui-sm text-foreground-muted">
            {personHref(author.memberId) ? <Link to={personHref(author.memberId)!} className="text-primary no-underline hover:underline">{author.memberName ?? "Member"}</Link> : author.memberId ? (author.memberName ?? "Member") : "Not linked"}
          </span>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {mayWrite && (
          <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={!dirty || busy} onClick={() => void save()}>
            Save the author
          </button>
        )}
        {saved && !dirty && <span className="tag tag-good">Saved</span>}
        <LoadError message={saveError} />
      </div>

      <div className="mt-6 rounded border border-border">
        <div className="kicker border-b border-border px-4 py-2.5">Articles · {author.articles.length}</div>
        {author.articles.length === 0 ? (
          <p className="px-4 py-6 text-center text-ui-sm text-foreground-subtle">On no articles.</p>
        ) : (
          <ul className="m-0 list-none p-0">
            {author.articles.map((a) => (
              <li key={a.id} className="flex items-baseline justify-between gap-4 border-b border-border px-4 py-2 last:border-0">
                <Link to={`/journal/${a.id}`} className="min-w-0 truncate text-ui-sm text-foreground no-underline hover:text-primary">
                  {a.title}
                </Link>
                <span className="mono shrink-0 text-ui-xs text-foreground-subtle">{a.issueRef}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-4 rounded border border-border">
        <div className="kicker border-b border-border px-4 py-2.5">Identity</div>
        <ul className="m-0 list-none p-0">
          <li className="flex items-baseline justify-between gap-4 border-b border-border px-4 py-2">
            <span className="text-ui-sm text-foreground">Key</span>
            <span className="mono text-ui-xs text-foreground-subtle">{author.sourceRef ?? "—"}</span>
          </li>
          {author.aliases.map((al) => (
            <li key={al.sourceRef} className="flex items-baseline justify-between gap-4 border-b border-border px-4 py-2 last:border-0">
              <span className="text-ui-sm text-foreground-muted">{al.name}</span>
              <span className="mono text-ui-xs text-foreground-subtle">{al.sourceRef}</span>
            </li>
          ))}
        </ul>
      </div>

      {mayWrite && (
        <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-border pt-5">
          <button ref={mergeBtn} type="button" className="btn btn-secondary px-3 py-1.5 text-ui-xs" onClick={openMerge}>
            Merge into another author
          </button>
          {/* Absent where there are articles: see the note at the top. */}
          {author.articles.length === 0 && (
            <button type="button" className="btn btn-destructive px-3 py-1.5 text-ui-xs" disabled={busy} onClick={() => void doDelete()}>
              Delete this author
            </button>
          )}
        </div>
      )}

      <Dialog
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        title={plan ? `Merge ${plan.from.name} into ${plan.into.name}` : `Merge ${author.name} into another author`}
        consequence={plan ? `${plan.from.name} goes. Nothing puts the two records back apart.` : undefined}
        size="inventory"
        returnFocusRef={mergeBtn}
        actions={
          <>
            <button
              type="button"
              className="btn btn-destructive-solid px-3 py-1.5 text-ui-xs"
              disabled={!plan || busy || !typedMatches}
              onClick={() => void doMerge()}
            >
              {plan ? `Merge into ${plan.into.name}` : "Merge"}
            </button>
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setMergeOpen(false)}>
              Keep both records
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <span className={lbl} id="merge-target-label">Author to keep</span>
            <TypeAhead
              items={others.filter((o) => o.id !== id).map((o) => ({ id: o.id, label: o.name, sub: o.affiliation ?? `${o.articleCount} article${o.articleCount === 1 ? "" : "s"}` }))}
              onPick={(item) => void pickMergeTarget(others.find((o) => o.id === item.id)!)}
              placeholder="Name…"
              ariaLabel="Author to keep"
              inputClassName={`${inputCls} w-full`}
              suggestOnEmpty={8}
              minChars={1}
            />
          </div>

          <LoadError message={planError} />

          {plan && (
            <>
              <div>
                <div className="kicker mb-1.5">{moving.length === 1 ? "1 article moves" : `${moving.length} articles move`}</div>
                {moving.length === 0 ? (
                  <p className="text-ui-sm text-foreground-subtle">None.</p>
                ) : (
                  <Facts lines={moving.map((a) => `${a.title} · ${a.issueRef}`)} />
                )}
              </div>
              {alreadyThere.length > 0 && (
                <div>
                  <div className="kicker mb-1.5">{alreadyThere.length === 1 ? "1 article already carries both" : `${alreadyThere.length} articles already carry both`}</div>
                  <Facts lines={alreadyThere.map((a) => `${a.title} · ${a.issueRef}`)} />
                </div>
              )}
              {moving.length > 0 && (
                <label className="flex min-h-11 items-center gap-2 text-ui-sm text-foreground pointer-fine:min-h-0">
                  <input type="checkbox" checked={keepPrinted} onChange={(e) => setKeepPrinted(e.target.checked)} />
                  Keep the name each article was printed under
                </label>
              )}
              {plan.adopts.length > 0 && (
                <div>
                  <div className="kicker mb-1.5">{plan.into.name} takes</div>
                  <Facts lines={plan.adopts} />
                </div>
              )}
              <label className="flex flex-col gap-1">
                <span className={lbl}>Type {plan.into.name}</span>
                <input className={inputCls} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
              </label>
            </>
          )}
        </div>
      </Dialog>

      {confirmDialog}
    </div>
  );
}
