import { useEffect, useRef, useState } from "react";

import { CITATION_KIND_LABEL, CITATION_KINDS, type CitationKind } from "../lib/journal-references";
import type { AdminArticleFull, AdminReference } from "./data";
import { inputRowCls } from "./field-styles";

const kindName = (kind: string | null): string => (kind === null ? "No kind" : (CITATION_KIND_LABEL[kind as CitationKind] ?? kind));

/**
 * The article's references as the public page shows them, each with its kind,
 * which decides what is italic and what is quoted.
 *
 * 🛑 EACH KIND HAS ITS OWN SAVE, as the printed pages do (ArticlePages): saving
 * the article sends its DOI to Crossref again, and this never does.
 */
export function ArticleReferences({
  articleId,
  references,
  onSaved,
}: {
  articleId: string;
  references: AdminReference[];
  onSaved: (reference: AdminReference, doiStatus: AdminArticleFull["doiStatus"]) => void;
}) {
  const [draft, setDraft] = useState<{ id: string; kind: string; shown: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The reference just changed that the public journal site still has as it was. */
  const [old, setOld] = useState<string | null>(null);
  const pickRef = useRef<HTMLSelectElement>(null);
  const editing = draft?.id;
  useEffect(() => {
    if (editing) pickRef.current?.focus();
  }, [editing]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/journal/${articleId}/reference-kind`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ referenceId: draft.id, kind: draft.kind, expected: draft.shown }),
      });
      const body = (await res.json().catch(() => ({}))) as { reference?: AdminReference; doiStatus?: AdminArticleFull["doiStatus"]; oldOnJournalSite?: boolean; error?: string };
      if (!res.ok || !body.reference) throw new Error(body.error ?? "Couldn’t save the reference.");
      onSaved(body.reference, body.doiStatus ?? null);
      setOld(body.oldOnJournalSite ? draft.id : null);
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the reference.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="text-ui-sm">
      <summary className="cursor-pointer text-[13.5px] font-medium text-foreground">References ({references.length})</summary>
      <ul className="mt-2 flex list-none flex-col p-0">
        {references.map((r, i) => (
          <li key={r.id} className="flex flex-col gap-x-5 gap-y-1 border-t border-border py-2.5 sm:flex-row sm:items-start">
            {/* Escaped by renderReference, which adds only `<cite>`. */}
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]" dangerouslySetInnerHTML={{ __html: r.html }} />
            <div className="flex flex-col gap-1 sm:w-64 sm:shrink-0">
              {draft?.id === r.id ? (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save();
                  }}
                >
                  <select ref={pickRef} aria-label={`Kind of reference ${i + 1}`} className={`${inputRowCls} text-ui-sm`} value={draft.kind} onChange={(e) => setDraft((d) => d && { ...d, kind: e.target.value })}>
                    {draft.shown === null && <option value="" disabled>No kind</option>}
                    {CITATION_KINDS.map((k) => (
                      <option key={k} value={k}>{CITATION_KIND_LABEL[k]}</option>
                    ))}
                  </select>
                  <button type="submit" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy || !draft.kind}>
                    {busy ? "Saving…" : "Save kind"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                    disabled={busy}
                    onClick={() => {
                      setDraft(null);
                      setError(null);
                    }}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-foreground-muted">{kindName(r.kind)}</span>
                  <button
                    type="button"
                    aria-label={`Change the kind of reference ${i + 1}`}
                    className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2 hover:underline pointer-fine:min-h-0"
                    disabled={busy}
                    onClick={() => {
                      setOld(null);
                      setError(null);
                      setDraft({ id: r.id, kind: r.kind ?? "", shown: r.kind });
                    }}
                  >
                    Change
                  </button>
                </div>
              )}
              {old === r.id && <p role="status" className="text-ui-xs text-foreground-muted">The public journal site still has the old reference.</p>}
              {draft?.id === r.id && error && <p role="alert" className="text-ui-xs text-danger">{error}</p>}
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}
