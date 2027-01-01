import { useEffect, useId, useRef, useState } from "react";

import type { AdminArticleFull } from "./data";
import { inputCls, lbl } from "./field-styles";

type Saved = Pick<AdminArticleFull, "firstPage" | "lastPage" | "doiStatus">;

const words = (first: number | null, last: number | null): string => (first === null ? "None" : last === null || last === first ? String(first) : `${first}–${last}`);

/**
 * The article's printed page numbers.
 *
 * 🛑 THEIR OWN SAVE, NOT A FIELD OF THE FORM: saving the article sends its DOI
 * to Crossref again, and a page correction never does. So they are read here
 * and changed behind a button, which also keeps "Save article" from looking as
 * though it had saved a range typed beside it.
 */
export function ArticlePages({ articleId, firstPage, lastPage, onSaved }: { articleId: string; firstPage: number | null; lastPage: number | null; onSaved: (saved: Saved) => void }) {
  const id = useId();
  const [draft, setDraft] = useState<{ first: string; last: string; shown: { firstPage: number | null; lastPage: number | null } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const editing = draft !== null;
  useEffect(() => {
    if (editing) firstRef.current?.focus();
  }, [editing]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/journal/${articleId}/pages`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ firstPage: draft.first, lastPage: draft.last, expected: draft.shown }),
      });
      const body = (await res.json().catch(() => ({}))) as Saved & { published?: boolean; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Couldn’t save the page numbers.");
      onSaved({ firstPage: body.firstPage, lastPage: body.lastPage, doiStatus: body.doiStatus });
      setChanged(body.published === true && (body.firstPage !== draft.shown.firstPage || body.lastPage !== draft.shown.lastPage));
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the page numbers.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-1.5">
      <span id={id} className={lbl}>Printed pages</span>
      {draft ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input ref={firstRef} aria-label="First page" inputMode="numeric" className={`${inputCls} w-20`} value={draft.first} onChange={(e) => setDraft((d) => d && { ...d, first: e.target.value })} />
          <span className="text-ui-sm text-foreground-muted">to</span>
          <input aria-label="Last page" inputMode="numeric" className={`${inputCls} w-20`} value={draft.last} onChange={(e) => setDraft((d) => d && { ...d, last: e.target.value })} />
          <div className="flex gap-2">
            <button type="submit" className="btn btn-primary px-3 py-1.5 text-ui-xs" disabled={busy}>
              {busy ? "Saving…" : "Save pages"}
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
          </div>
        </form>
      ) : (
        <div className="flex items-center gap-3 text-ui-sm">
          <span>{words(firstPage, lastPage)}</span>
          <button
            type="button"
            aria-label="Change the printed pages"
            className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2 hover:underline pointer-fine:min-h-0"
            onClick={() => {
              setChanged(false);
              setDraft({ first: firstPage?.toString() ?? "", last: lastPage?.toString() ?? "", shown: { firstPage, lastPage } });
            }}
          >
            Change
          </button>
        </div>
      )}
      {changed && <p role="status" className="text-ui-xs text-foreground-muted">The public journal site still has the old page numbers.</p>}
      {error && <p role="alert" className="text-ui-xs text-danger">{error}</p>}
    </div>
  );
}
