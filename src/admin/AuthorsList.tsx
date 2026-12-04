import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { displayOrcid } from "../lib/orcid";
import type { AdminAuthorRow } from "./data";
import { FacetGroup, FacetHeader, ListLayout, ListPager, toggleIn } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { usePersonHref } from "./me-context";
import { StackedCard, StackedCards } from "./StackedCard";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { LoadError, loadJson, loadMessage } from "./useLoad";

// The author register: every name the journal has published under, what each is
// on, and the way into renaming or merging one.
//
// 🛑 IT REPLACES HAND-WRITTEN SQL: a corrected byline is an UPDATE plus a
// `source_ref` recompute somebody has to remember
// (docs/journal-content-corrections.md). The register does both halves.
//
// Rows are not selectable and there is no bulk bar: the three acts here are
// per-author and two of them need a second author chosen.
const COLS = "grid grid-cols-[1.6fr_1.1fr_0.5fr_0.9fr] gap-4";
const PAGE_SIZE = 25;

type ArticlesFacet = "none" | "one" | "several";
const ARTICLES_LABEL: Record<ArticlesFacet, string> = { none: "None", one: "One", several: "Several" };
const articlesBand = (n: number): ArticlesFacet => (n === 0 ? "none" : n === 1 ? "one" : "several");

export function AuthorsList() {
  const navigate = useNavigate();
  const personHref = usePersonHref();
  const [authors, setAuthors] = useState<AdminAuthorRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [bands, setBands] = useState<ArticlesFacet[]>([]);
  const [linked, setLinked] = useState<("yes" | "no")[]>([]);
  const [page, setPage] = useState(0);

  useEffect(() => {
    loadJson<{ authors: AdminAuthorRow[] }>("the authors", "/api/journal/authors")
      .then((d) => setAuthors(d.authors))
      .catch((e) => setError(loadMessage(e)));
  }, []);

  const all = useMemo(() => authors ?? [], [authors]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all.filter((a) => {
      if (needle && !`${a.name} ${a.affiliation ?? ""}`.toLowerCase().includes(needle)) return false;
      if (bands.length > 0 && !bands.includes(articlesBand(a.articleCount))) return false;
      if (linked.length > 0 && !linked.includes(a.memberId ? "yes" : "no")) return false;
      return true;
    });
  }, [all, q, bands, linked]);

  const counts = useMemo(() => {
    const byBand: Record<ArticlesFacet, number> = { none: 0, one: 0, several: 0 };
    let yes = 0;
    for (const a of all) {
      byBand[articlesBand(a.articleCount)] += 1;
      if (a.memberId) yes += 1;
    }
    return { byBand, yes, no: all.length - yes };
  }, [all]);

  const hasFilters = bands.length > 0 || linked.length > 0;
  const clearFilters = () => {
    setBands([]);
    setLinked([]);
  };

  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), pageCount - 1);
  const pageRows = rows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const kbd = useRowKeyboard(pageRows, { onEnter: (row) => navigate(`/journal/authors/${row.id}`), query: q, setQuery: setQ, resetKey: `${q}|${bands.join()}|${linked.join()}` });

  const sidebar = (
    <>
      <FacetHeader hasFilters={hasFilters} onClear={clearFilters} />
      <FacetGroup
        title="Articles"
        items={(["none", "one", "several"] as const).map((b) => ({
          id: b,
          label: ARTICLES_LABEL[b],
          checked: bands.includes(b),
          count: counts.byBand[b],
          onToggle: () => setBands((p) => toggleIn(p, b)),
        }))}
      />
      <FacetGroup
        title="Member record"
        items={[
          { id: "yes", label: "Linked", checked: linked.includes("yes"), count: counts.yes, onToggle: () => setLinked((p) => toggleIn(p, "yes")) },
          { id: "no", label: "Not linked", checked: linked.includes("no"), count: counts.no, onToggle: () => setLinked((p) => toggleIn(p, "no")) },
        ]}
      />
    </>
  );

  return (
    <ListLayout sidebar={sidebar} sheet={{ active: bands.length + linked.length, count: rows.length, noun: ["author", "authors"], onClear: clearFilters }}>
      <div className="flex flex-col gap-3 border-b border-border px-7 py-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <Link to="/journal" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0">
            ← Journal
          </Link>
          <h1 className="font-serif text-ui-page font-semibold">Authors</h1>
        </div>
      </div>

      <LoadError message={error} className="px-7 py-4 text-ui-sm text-danger" />
      {authors === null && !error && <div className="px-7 py-12 text-center text-ui-sm text-foreground-subtle">Loading…</div>}

      {authors !== null && (
        <>
          <ListSearchBar
            value={q}
            onChange={(v) => {
              setQ(v);
              setPage(0);
            }}
            onKeyDown={kbd.onSearchKey}
            label="Filter the authors"
            placeholder="⌕  Name or affiliation…"
            hasFilters={hasFilters}
            onClearFilters={clearFilters}
          />

          <StackedCards>
            {pageRows.map((a, i) => (
              <StackedCard
                key={a.id}
                to={`/journal/authors/${a.id}`}
                active={kbd.isActive(i)}
                elRef={kbd.rowRef(i)}
                kicker={`${a.articleCount} article${a.articleCount === 1 ? "" : "s"}`}
                title={a.name}
                qualifiers={[a.affiliation, a.memberName, a.orcid && (displayOrcid(a.orcid) ?? a.orcid)]}
              />
            ))}
          </StackedCards>

          <div className="hidden overflow-x-auto lg:block print:block">
            <div className="min-w-[720px] print:min-w-0">
              <div className={`col-head ${COLS} mx-7 border-b border-border py-2.5`}>
                <span>Author{hasFilters || q ? ` · ${rows.length} of ${all.length}` : ""}</span>
                <span>Affiliation</span>
                <span>Articles</span>
                <span>Member record</span>
              </div>
              {pageRows.map((a, i) => (
                <div
                  key={a.id}
                  data-row
                  ref={kbd.rowRef(i)}
                  aria-current={kbd.isActive(i) || undefined}
                  className={`mx-7 border-b border-border py-3 transition-colors hover:bg-hover ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
                >
                  <div className={`${COLS} items-baseline text-ui-sm`}>
                    <div className="min-w-0">
                      <Link to={`/journal/authors/${a.id}`} className="block truncate font-semibold text-foreground no-underline hover:text-primary focus-visible:text-primary">
                        {a.name}
                      </Link>
                      {a.aliasCount > 0 && (
                        <span className="mono block truncate text-ui-xs text-foreground-subtle">
                          {a.aliasCount} earlier name{a.aliasCount === 1 ? "" : "s"}
                        </span>
                      )}
                    </div>
                    <span className="truncate text-ui-xs text-foreground-muted">{a.affiliation ?? "—"}</span>
                    <span className="mono text-ui-xs text-foreground-muted">{a.articleCount}</span>
                    <span className="truncate text-ui-xs text-foreground-muted">
                      {personHref(a.memberId) ? <Link to={personHref(a.memberId)!} className="text-primary no-underline hover:underline">{a.memberName ?? "Member"}</Link> : a.memberId ? (a.memberName ?? "Member") : "—"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {rows.length === 0 && <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No authors match this filter.</div>}
          {rows.length > PAGE_SIZE && <ListPager total={rows.length} page={safePage} pageSize={PAGE_SIZE} onPage={setPage} />}
        </>
      )}
    </ListLayout>
  );
}
