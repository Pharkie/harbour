import { useEffect, useMemo, useState } from "react";

import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { HarbourTabs } from "./HarbourTabs";
import { Link, useNavigate } from "react-router-dom";

import { roleCan } from "../lib/capabilities";
import { isEventLive } from "../lib/event-live";
import { CATEGORY_LABEL, type AdminEvent, type Me } from "./data";
import { FacetGroup, FacetHeader, facetGroupShows, ListLayout, toggleIn } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { EventsSidebar } from "./SectionRails";
import { SortHeader as SortHead } from "./SortHeader";
import { StackedCard, StackedCards } from "./StackedCard";

// Events admin. Lists all events incl. drafts from GET /api/events → events
// service → DB. People-style: free-text search (title/location), sortable
// columns, Upcoming / Past tabs, a left filter sidebar (category /
// visibility), keyboard-first nav (↓ browse, ↵ open). Rows open the event's
// admin editor. Same scaffold as every admin list (see ListLayout).
// Six columns, and they only ever render from `lg` up (§91). The phone gets
// StackedCards instead, never a sideways-scrolling table (see the phone list
// below).
const COLS = "grid grid-cols-[1.6fr_0.9fr_0.8fr_0.7fr_0.7fr_0.7fr] gap-4";

type Vis = "Published" | "Draft";
// Upcoming/Past is the top-level tab (not a facet); these are the rest.
type Filters = { category: string[]; vis: Vis[]; q: string };
const EMPTY: Filters = { category: [], vis: [], q: "" };
const visOf = (e: AdminEvent): Vis => (e.published ? "Published" : "Draft");

type SortKey = "title" | "date";
type Sort = { key: SortKey; dir: "asc" | "desc" };

// One predicate (category/visibility/search) for the rows AND the facet counts.
const matches = (e: AdminEvent, f: Filters): boolean => {
  const needle = f.q.trim().toLowerCase();
  return (
    (f.category.length === 0 || f.category.includes(e.category)) &&
    (f.vis.length === 0 || f.vis.includes(visOf(e))) &&
    (needle === "" || `${e.title} ${e.location}`.toLowerCase().includes(needle))
  );
};

export function EventsList({ me }: { me: Me }) {
  const navigate = useNavigate();
  const [events, setEvents] = useState<AdminEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [f, setF] = useState<Filters>(EMPTY);
  const [tab, setTab] = useState<AdminEvent["status"]>("Upcoming"); // closest-to-now first
  const [sort, setSort] = useState<Sort>({ key: "date", dir: "asc" });
  const setQ = (q: string) => setF((p) => ({ ...p, q }));

  useEffect(() => {
    fetch("/api/events")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { events: AdminEvent[] }) => setEvents(d.events))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load events"));
  }, []);

  const needle = f.q.trim().toLowerCase();
  // Switching tab resets the date sort: Upcoming = closest-to-now first (asc),
  // Past = most-recent first (desc). The user can still re-sort either column.
  const selectTab = (t: AdminEvent["status"]) => {
    setTab(t);
    setSort({ key: "date", dir: t === "Upcoming" ? "asc" : "desc" });
  };
  const rows = useMemo(() => {
    const filtered = (events ?? []).filter((e) => e.status === tab && matches(e, f));
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const c = sort.key === "title" ? a.title.localeCompare(b.title) : a.ts.localeCompare(b.ts);
      return c * dir;
    });
  }, [events, f, tab, sort]);

  const kbd = useRowKeyboard(rows, { onEnter: (row) => navigate(`/events/${row.id}`), query: f.q, setQuery: setQ });

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load events: {error}</div>;
  if (events === null) return <div className="p-10 text-ui text-foreground-subtle">Loading events…</div>;

  const hasFilters = f.category.length + f.vis.length > 0 || needle !== "";
  const categories = [...new Set(events.map((e) => e.category))];

  // Contextual facet counts (eBay-style): within the current tab, the filters
  // with this facet's own dimension cleared, per option.
  const facetCount = (clear: Partial<Filters>, opt: (e: AdminEvent) => boolean): number =>
    (events ?? []).reduce((n, e) => (e.status === tab && matches(e, { ...f, ...clear }) && opt(e) ? n + 1 : n), 0);
  // Tab counts reflect the sidebar filters but not the tab itself.
  const tabCount = (s: AdminEvent["status"]): number =>
    (events ?? []).reduce((n, e) => (e.status === s && matches(e, f) ? n + 1 : n), 0);

  const sortByCol = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "date" ? "desc" : "asc" }));
  const SortHeader = ({ col, label }: { col: SortKey; label: string }) => (
    <SortHead label={label} dir={sort.key === col ? sort.dir : null} onSort={() => sortByCol(col)} />
  );

  // Section tools are not filters: they stay visible in the rail and never sit
  // behind the Filters disclosure (docs/harbour-ia.md).
  const tools = roleCan(me.roles, "settings", "write") ? (
    <>
      <EventsSidebar />
      <hr />
    </>
  ) : null;

  const categoryItems = categories.map((c) => ({
    id: c || "uncategorised",
    // An event saved without a category is still a row here — a checkbox with
    // no label reads as a rendering bug.
    label: CATEGORY_LABEL[c] ?? (c || "Uncategorised"),
    checked: f.category.includes(c),
    count: facetCount({ category: [] }, (e) => e.category === c),
    onToggle: () => setF((p) => ({ ...p, category: toggleIn(p.category, c) })),
  }));
  const visItems = (["Published", "Draft"] as const).map((v) => ({
    id: v,
    label: v,
    checked: f.vis.includes(v),
    count: facetCount({ vis: [] }, (e) => visOf(e) === v),
    onToggle: () => setF((p) => ({ ...p, vis: toggleIn(p.vis, v) })),
  }));
  // No group, no rail: when every option is one tab-wide monoculture (three
  // past webinars, all published) the groups hide themselves, and a bare
  // "Filter" kicker with nothing under it must not be what's left.
  const anyFacets = facetGroupShows(categoryItems) || facetGroupShows(visItems);
  const sidebar = anyFacets ? (
    <>
      <FacetHeader hasFilters={hasFilters} onClear={() => setF(EMPTY)} />
      <FacetGroup title="Category" items={categoryItems} />
      <FacetGroup title="Visibility" items={visItems} />
    </>
  ) : null;

  return (
    <ListLayout tools={tools} sidebar={sidebar} sheet={{ active: f.category.length + f.vis.length, count: rows.length, noun: ["event", "events"], onClear: () => setF(EMPTY) }}>
      <div className="flex flex-col gap-1 border-b border-border px-7 py-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-serif text-ui-page font-semibold">Events</h1>
          <p className="mt-0.5 text-ui-sm text-foreground-subtle">
            {rows.length} {tab === "Upcoming" ? "upcoming" : "past"} event{rows.length === 1 ? "" : "s"}{hasFilters ? " (filtered)" : ""}
          </p>
        </div>
        {/* It names its destination, the way "Add person" names Add a person:
            the page it opens is headed "Add an event". 🛑 IT OPENS THE CREATE
            PAGE AND MAKES NO EVENT: nothing exists until Create is pressed
            there, so the list never collects empty drafts. */}
        <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" onClick={() => navigate("/events/new")}>
          Add an event
        </button>
      </div>

      {/* §64 — the ONE strip. Upcoming / Past is two views of one calendar,
          which is what a tab is for. */}
      <HarbourTabs
        label="Events"
        value={tab}
        onChange={(k) => selectTab(k as AdminEvent["status"])}
        items={(["Upcoming", "Past"] as const).map((t) => ({ key: t, label: t, count: tabCount(t) }))}
      />
      <ListSearchBar
        value={f.q}
        onChange={setQ}
        onKeyDown={kbd.onSearchKey}
        label="Filter events"
        placeholder="⌕  Filter by title or location…"
        hasFilters={hasFilters}
        onClearFilters={() => setF(EMPTY)}
      />

      {/* ── The phone list (§91) ──────────────────────────────────────────────
          Below `lg` the table becomes cards, never a sideways scroll: a
          sideways table hides the column that decides the row — here Booked
          against capacity, the last of six — and the header that would say
          the column exists is the first thing off screen. The sort
          headers go with the table rather than being fixed; sorting on a phone
          is the filter bar's job. */}
      <StackedCards>
        {rows.map((e, i) => (
          <StackedCard
            key={e.id}
            to={`/events/${e.id}`}
            active={kbd.isActive(i)}
            elRef={kbd.rowRef(i)}
            // The list is ordered by date, so the date leads.
            kicker={e.date}
            title={
              <>
                {e.title}
                {isEventLive(new Date(e.ts), e.endsAt ? new Date(e.endsAt) : null) && (
                  <span className="tag tag-good ml-2 align-middle"><span><span className="animate-pulse">●</span> Live</span></span>
                )}
              </>
            }
            // `e.category || "Uncategorised"`, matching the facet rail above:
            // the column is nullable and the service normalises it to "", which
            // `??` does not catch. Named here as well as guarded in the card,
            // because "Uncategorised" is a better qualifier than no qualifier.
            qualifiers={[e.location, CATEGORY_LABEL[e.category] ?? (e.category || "Uncategorised"), !e.published && "Draft"]}
            figures={[
              { value: e.price, label: "Price" },
              // Booked AGAINST capacity on the phone too: "12" tells an
              // organiser nothing, "12 / 40" tells them whether to worry.
              { value: e.capacity != null ? `${e.booked} / ${e.capacity}` : e.booked > 0 ? `${e.booked} / —` : "—", label: "Booked" },
            ]}
            status={<span className="tag">{e.status}</span>}
          />
        ))}
      </StackedCards>

      {/* `print:block` — paper gets the table, whatever the sheet width makes
          `lg:` resolve to. See StackedCards. */}
      <div className="hidden lg:block print:block">
      <div className={`${COLS} items-center mx-7 border-b border-border py-0 pointer-fine:py-2.5`}>
        <SortHeader col="title" label="Event" />
        <SortHeader col="date" label="Date" />
        <span className="col-head">Category</span>
        <span className="col-head text-right">Price</span>
        <span className="col-head text-right">Booked</span>
        <span className="col-head text-right">Status</span>
      </div>

      {rows.map((e, i) => (
        <Link
          key={e.id}
          to={`/events/${e.id}`}
          data-row
          ref={kbd.rowRef(i)}
          onMouseEnter={() => kbd.setHi(i)}
          aria-current={kbd.isActive(i) || undefined}
          className={`group ${COLS} items-baseline mx-7 border-b border-border py-3 text-ui-sm text-foreground no-underline transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
        >
          <div className="min-w-0">
            <span className="block truncate font-semibold text-foreground group-hover:text-primary">
              {e.title}
              {isEventLive(new Date(e.ts), e.endsAt ? new Date(e.endsAt) : null) && <span className="tag tag-good ml-2 align-middle"><span><span className="animate-pulse">●</span> Live</span></span>}
            </span>
            <span className="mono block truncate text-ui-xs text-foreground-subtle">
              {e.location}
              {e.capacity != null ? ` · ${e.capacity} places` : ""}
              {e.published ? "" : " · DRAFT"}
            </span>
          </div>
          <span className="text-ui-xs text-foreground-muted">{e.date}</span>
          <span className="text-ui-xs text-foreground-muted">{CATEGORY_LABEL[e.category] ?? e.category}</span>
          <span className="mono text-right text-ui-xs">{e.price}</span>
          {/* Booked AGAINST capacity, never alone: "12" tells an organiser
              nothing, "12 / 40" tells them whether to worry. An uncapped event
              shows the count against an em dash for the limit that isn't set. */}
          <span className="mono tnum text-right text-ui-xs text-foreground-muted">
            {e.capacity != null ? `${e.booked} / ${e.capacity}` : e.booked > 0 ? `${e.booked} / —` : "—"}
          </span>
          <span className="text-right">
            {/* A tense is not a success. "Upcoming" says WHEN the event is, not
                how it is going, so it takes the neutral tag; green is for states
                that are actually good news. */}
            <span className="tag">{e.status}</span>
          </span>
        </Link>
      ))}
      </div>

      {/* The empty state belongs to NEITHER layout, so it is stated once. Put
          inside both, it renders twice — invisibly, because one copy is hidden
          by breakpoint, and a `getByText` looking for it hits two nodes and
          fails strict mode. Two drawings of a list is the price of §91; two
          copies of a sentence is not. */}
      {rows.length === 0 && (
        <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No events match this filter.</div>
      )}
    </ListLayout>
  );
}
