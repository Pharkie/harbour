import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";

import { AUDIT_PAGE_SIZE, type AuditKind } from "../lib/audit-actions";
import { AuditTrail, type AuditEntry } from "./AuditTrail";
import { FacetGroup, FacetHeader, ListLayout, ListPager, toggleIn } from "./ListLayout";

// Reports → Activity. Superadmin only: it spans every member, so it's strictly
// more than any single record shows.
//
// 🛑 IT PAGES AT THE DATABASE: the query filters and counts in Postgres and
// never loads the table (services/audit.ts, auditPage). Role changes, exports
// and reset links all write to the trail, so one unpaged response would be
// unreadable and any cap would hide what lies past it.

type FacetOption = { id: string; label: string; count: number };
type ActivityPage = {
  entries: AuditEntry[];
  total: number;
  page: number;
  pageSize: number;
  kinds: FacetOption[];
  actors: FacetOption[];
};

type Query = { kinds: AuditKind[]; actors: string[]; page: number };

export function AuditPage() {
  const [q, setQ] = useState<Query>({ kinds: [], actors: [], page: 0 });
  const [data, setData] = useState<ActivityPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  const url = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of q.kinds) p.append("kind", k);
    for (const a of q.actors) p.append("actor", a);
    if (q.page) p.set("page", String(q.page));
    const qs = p.toString();
    return qs ? `/api/audit?${qs}` : "/api/audit";
  }, [q]);

  useEffect(() => {
    let live = true;
    fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ActivityPage) => {
        if (!live) return;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn’t load the trail"));
    return () => {
      live = false;
    };
    // The previous page stays on screen while the next one is fetched: a list
    // that empties itself on every Next is a flash, not feedback.
  }, [url]);

  // A filter change starts again at page one — the row that was 26th under the
  // old filter is not the row that is 26th under the new one.
  const setFilters = (fn: (prev: Query) => Partial<Query>) => setQ((prev) => ({ ...prev, ...fn(prev), page: 0 }));
  const hasFilters = q.kinds.length > 0 || q.actors.length > 0;
  const clearAll = () => setQ({ kinds: [], actors: [], page: 0 });

  const pageSize = data?.pageSize ?? AUDIT_PAGE_SIZE;
  const total = data?.total ?? 0;
  // The SERVER's page, not the one the query asked for: the response is what is
  // actually on screen, and the pager's numbers have to describe that.
  const page = data?.page ?? q.page;

  const sidebar = (
    <>
      <FacetHeader hasFilters={hasFilters} onClear={clearAll} />
      <FacetGroup
        title="Kind"
        items={(data?.kinds ?? []).map((k) => ({
          id: k.id,
          label: k.label,
          checked: q.kinds.includes(k.id as AuditKind),
          count: k.count,
          onToggle: () => setFilters((prev) => ({ kinds: toggleIn(prev.kinds, k.id as AuditKind) })),
        }))}
      />
      <FacetGroup
        title="Who"
        items={(data?.actors ?? []).map((a) => ({
          id: a.id,
          label: a.label,
          checked: q.actors.includes(a.id),
          count: a.count,
          onToggle: () => setFilters((prev) => ({ actors: toggleIn(prev.actors, a.id) })),
        }))}
      />
    </>
  );

  return (
    <ListLayout sidebar={sidebar} sheet={{ active: q.kinds.length + q.actors.length, count: total, noun: ["entry", "entries"], onClear: clearAll }}>
      <div className="border-b border-border px-4 py-5 lg:px-7">
        {/* 44px (§61). `inline-flex`, not `inline-block`: the height has to come
            from the box rather than from the line. */}
        <Link to="/reports" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary print:hidden">
          ← Reports
        </Link>
        <h1 className="font-serif text-ui-page font-semibold">Activity</h1>
      </div>

      {error && <p className="px-4 py-12 text-center text-ui-sm text-danger lg:px-7">{error}</p>}
      {!error && data === null && <p className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">Loading…</p>}
      {!error && data !== null && data.entries.length === 0 && (
        <p className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">
          {hasFilters ? "Nothing matches this view." : "Nothing recorded yet."}
        </p>
      )}
      {!error && data !== null && data.entries.length > 0 && <AuditTrail entries={data.entries} />}

      {!error && data !== null && <ListPager total={total} page={page} pageSize={pageSize} onPage={(next) => setQ((p) => ({ ...p, page: next }))} />}

      {/* A caveat that belongs ON the thing it qualifies: someone reading this
          list needs to know what it does NOT contain. */}
      <p className="px-4 pb-6 text-ui-xs text-foreground-subtle lg:px-7">Changes and exports only — opening a record isn’t recorded.</p>
    </ListLayout>
  );
}
