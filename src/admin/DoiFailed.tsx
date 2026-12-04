// A failed Crossref deposit on an article or an issue: what happened and what to
// do in one line, with Crossref's own words kept behind Details. Saving the
// record queues the deposit again (services/doi.ts, deposit on save).
export function DoiFailed({ detail, retry }: { detail: string | null; retry: string }) {
  return (
    <div className="mt-1 text-ui-xs">
      <p className="text-danger">Crossref did not register this DOI. {retry}</p>
      {detail && (
        <details className="mt-1">
          <summary className="cursor-pointer text-foreground-subtle">Details</summary>
          <p className="mono mt-1 text-foreground-muted [overflow-wrap:anywhere]">{detail}</p>
        </details>
      )}
    </div>
  );
}
