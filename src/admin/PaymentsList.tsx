import { useContext, useEffect, useMemo, useState } from "react";

import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Chip } from "./Chip";
import { chipGapCls } from "./field-styles";
import type { AdminContribution } from "./data";
import { FacetGroup, FacetHeader, ListLayout, toggleIn } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { downloadCsv } from "./download";
import { MeContext } from "./me-context";
import { StackedCard, StackedCards } from "./StackedCard";
import { pounds } from "../lib/format";
import { REFUND_STATE_LABEL } from "../lib/refund-state";
import { isMoneyKind, MONEY_KINDS, netPennies, type MoneyKind } from "../lib/contributions";
import { inReportPeriod } from "../lib/reports";
import { roleCan } from "../lib/capabilities";
import { SortHeader as SortHead } from "./SortHeader";

// Payments — Harbour's ONE money list, with a kind filter.
//
// 🛑 The donations-only view is one setting of the kind filter, not a screen
// of its own. Design §128 routes both member-record totals here — "Payments →
// all payments for this member in the payments report; Donations → the same
// report with the donations filter set" — and "the payments report" is THIS
// list, not a second entry under Reports. One money list, or the same £25 is
// stated in two places, which is the whole reason §45 and §128 exist.
//
// The URL is `/admin/donations`: that is the `donations` section's route, the
// Sales report drills into it, and the member record links to it. A URL is
// not copy.
//
// 🛑 ONE PERSON'S LIST, FOR A ROLE WITHOUT THE WHOLE ONE. The Membership
// secretary reads a person's payments on their record but holds no `donations`
// section, so their totals bring her here with `?member=`: the server answers
// that person's rows only, the person cannot be cleared away, the way back is
// the record, and there is no export (the whole list's CSV is the Treasurer's).
//
// Styled like the People list: free-text search, sortable columns, a faceted
// sidebar, a filter-aware total, CSV export of whatever's on screen. Rows open
// the payment record and link to a member where there is one.
//
// Five columns, and they only ever render from `lg` up (§91) — below that the
// rows are StackedCards. Not a sideways-scrolling table: that hides the column
// that decides the row, which here is the amount.
const COLS = "grid grid-cols-[0.8fr_1.3fr_1.2fr_0.7fr_0.7fr] gap-4";

const STATUS_CLS: Record<string, string> = {
  Succeeded: "tag-good",
  Pending: "tag-warn",
  Refunded: "",
  Failed: "tag-bad",
  "Refund owed": "tag-warn",
  "Refund failed": "tag-bad",
  "Refund unconfirmed": "tag-warn",
};

// The status column says what needs somebody: a refund waiting reads as such,
// on the row and in the Status filter. The money rule still reads `status`.
const shownStatus = (d: AdminContribution): string => (d.refund ? REFUND_STATE_LABEL[d.refund] : d.status);

const gbp = pounds;

type GiftAid = "Gift Aid" | "No Gift Aid";
type Payer = "Member" | "Non-member";
type Filters = { kind: MoneyKind[]; status: string[]; fund: string[]; giftAid: GiftAid[]; year: string[]; payer: Payer[]; q: string };
// Everything but `kind`, because `kind` is held separately — it is the one facet
// the URL also carries, and it has its own setter. See the note in the component.
const EMPTY: Omit<Filters, "kind"> = { status: [], fund: [], giftAid: [], year: [], payer: [], q: "" };
const gaOf = (d: AdminContribution): GiftAid => (d.giftAid ? "Gift Aid" : "No Gift Aid");
// A member WHEN THEY PAID (services/donations.ts `paidAsMember`), not "has a
// person record": a guest's booking and a signed-out gift have one too.
const payerOf = (d: AdminContribution): Payer => (d.paidAsMember ? "Member" : "Non-member");
const yearOf = (d: AdminContribution): string => d.ts.slice(0, 4);

type SortKey = "date" | "payer" | "amount";
type Sort = { key: SortKey; dir: "asc" | "desc" };

// One predicate for the rows AND the facet counts, so they always agree.
const matches = (d: AdminContribution, f: Filters): boolean => {
  const needle = f.q.trim().toLowerCase();
  return (
    (f.kind.length === 0 || (d.kind !== null && f.kind.includes(d.kind))) &&
    (f.status.length === 0 || f.status.includes(shownStatus(d))) &&
    // A row with no fund (anything that is not a gift) matches no fund, which is
    // why picking one necessarily narrows the list to donations. That is what a
    // fund IS, so it is the honest behaviour rather than a surprise.
    (f.fund.length === 0 || (d.fund !== null && f.fund.includes(d.fund))) &&
    (f.giftAid.length === 0 || f.giftAid.includes(gaOf(d))) &&
    (f.year.length === 0 || f.year.includes(yearOf(d))) &&
    (f.payer.length === 0 || f.payer.includes(payerOf(d))) &&
    (needle === "" || `${d.donor} ${d.email ?? ""}`.toLowerCase().includes(needle))
  );
};

/** `?kind=donation` / `?kind=membership,events` → the facet's state. Unknown
 *  values are dropped rather than emptying the list: a stale bookmark should
 *  show everything, not nothing. */
const kindsFromUrl = (raw: string | null): MoneyKind[] => (raw ?? "").split(",").map((s) => s.trim()).filter(isMoneyKind);

/** Same kinds, whatever order — the URL's copy and the component's, compared. */
const sameKinds = (a: MoneyKind[], b: MoneyKind[]): boolean => a.length === b.length && a.every((k) => b.includes(k));

// Fund and Gift Aid are properties of a GIFT, so they are only offered where
// gifts are in view. Gift Aid is the stricter of the two: it is offered only on
// the donations-ONLY view, because "No Gift Aid" beside a membership payment is
// a category error rather than a fact — Gift Aid cannot attach to one at all
// (services/gift-aid.ts refuses it, and db/schema/billing.ts says why).
//
// Read in two places on purpose: the rail asks whether to draw the group, and
// `setKind` asks whether to keep what was ticked in it.
const fundOffered = (kind: MoneyKind[]): boolean => kind.length === 0 || kind.includes("donation");
const giftAidOffered = (kind: MoneyKind[]): boolean => kind.length === 1 && kind[0] === "donation";

export function PaymentsList() {
  const navigate = useNavigate();
  const me = useContext(MeContext);
  // Outside a provider it is the whole list: the route's guard and the server
  // still decide.
  const wholeList = me === null || roleCan(me.roles, "donations", "read");
  const [rowsAll, setRowsAll] = useState<AdminContribution[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>({ key: "date", dir: "desc" });
  // A date range carried in the URL, so the Sales report can drill through to the
  // payments behind a month. Kept OUTSIDE `Filters` because the facet rail owns
  // that state and clearing a facet shouldn't silently widen the period too — it's
  // shown as its own dismissible chip instead.
  const [urlParams, setUrlParams] = useSearchParams();
  const period = useMemo(() => {
    const iso = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const from = iso(urlParams.get("from"));
    const to = iso(urlParams.get("to"));
    return from && to ? { from, to } : null;
  }, [urlParams]);
  // 🛑 THROUGH `inReportPeriod`, NOT BY SLICING THE ISO STRING. `d.ts.slice(0, 10)`
  // is the UTC day, and the Sales report this drills from counts by the LONDON
  // day — so a payment at 00:30 BST on 1 July is in the July row and would be
  // missing from the list that row opens. The shared helper is the same rule
  // the query uses, one click apart.
  const inPeriod = useMemo(() => (d: AdminContribution) => !period || inReportPeriod(new Date(d.ts), period), [period]);
  // One person's payments, arrived at from their member record's Payments or
  // Donations total. Same shape as the period above: a URL param with its own
  // dismissible chip, so clearing the facets doesn't silently widen it back to
  // everyone.
  const member = urlParams.get("member");
  const isMember = useMemo(() => (d: AdminContribution) => !member || d.memberId === member, [member]);

  // 🛑 KIND IS THE ONE FACET THAT ALSO LIVES IN THE URL, and it has to: §128's
  // whole point is that a total on the member record is a LINK to this list with
  // the filter already set, and a filter held only in component state cannot be
  // linked to. It behaves as a facet in every other way — it clears with them,
  // and it is not given a chip like the period and the member are.
  //
  // 🛑 STATE IS THE RENDER SOURCE AND THE URL IS THE DURABLE COPY, in that
  // order. Reading `checked` straight off the URL makes the tick lag its own
  // click by a frame, during which React re-renders the box back to CHECKED
  // before the navigation lands, so unticking Donations puts the tick back and
  // then takes it away again. The other five facets are `useState` and commit
  // in the same batch as the click; this one has to look identical.
  const urlKind = useMemo(() => kindsFromUrl(urlParams.get("kind")), [urlParams]);
  const [kind, setKindState] = useState<MoneyKind[]>(urlKind);
  // Follow the URL when it changes from OUTSIDE this component — a link in, or
  // Back/Forward. Compared by value, or this and the setter below chase each
  // other. `sameKinds` because two arrays of the same strings are not `===`.
  useEffect(() => {
    setKindState((prev) => (sameKinds(prev, urlKind) ? prev : urlKind));
  }, [urlKind]);
  const [rest, setRest] = useState<Omit<Filters, "kind">>(EMPTY);
  const f: Filters = useMemo(() => ({ ...rest, kind }), [rest, kind]);

  const patchUrl = (edit: (p: URLSearchParams) => void) => {
    const next = new URLSearchParams(urlParams);
    edit(next);
    setUrlParams(next, { replace: true });
  };
  const setKind = (next: MoneyKind[]) => {
    setKindState(next);
    // 🛑 A FILTER YOU CANNOT SEE IS A FILTER YOU CANNOT CLEAR. Fund and Gift Aid
    // are only OFFERED where gifts are in view (`fundOffered`/`giftAidOffered`),
    // so narrowing the kind away from donations would otherwise leave a ticked
    // fund applied behind a group that is no longer on screen — an empty list
    // with no visible cause. Dropping them is the honest half of hiding them.
    setRest((prev) => ({
      ...prev,
      fund: fundOffered(next) ? prev.fund : [],
      giftAid: giftAidOffered(next) ? prev.giftAid : [],
    }));
    patchUrl((p) => (next.length === 0 ? p.delete("kind") : p.set("kind", next.join(","))));
  };
  const clearMember = () => patchUrl((p) => p.delete("member"));
  const clearPeriod = () => patchUrl((p) => { p.delete("from"); p.delete("to"); });
  const clearAll = () => {
    setRest(EMPTY);
    setKindState([]);
    patchUrl((p) => {
      p.delete("kind");
      p.delete("from");
      p.delete("to");
      // The person is not a filter on one person's list: it is the list.
      if (wholeList) p.delete("member");
    });
  };
  /** Whose payments these are — read off the rows, so no extra fetch. */
  const memberName = useMemo(() => (member ? ((rowsAll ?? []).find((d) => d.memberId === member)?.donor ?? null) : null), [member, rowsAll]);
  const setQ = (q: string) => setRest((p) => ({ ...p, q }));

  const source = wholeList ? "/api/donations" : `/api/donations?member=${encodeURIComponent(member ?? "")}`;
  useEffect(() => {
    fetch(source)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { contributions: AdminContribution[] }) => setRowsAll(d.contributions))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load payments"));
  }, [source]);

  const needle = f.q.trim().toLowerCase();
  const rows = useMemo(() => {
    const filtered = (rowsAll ?? []).filter((d) => matches(d, f) && inPeriod(d) && isMember(d));
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const c =
        sort.key === "amount"
          ? a.amountPennies - b.amountPennies
          : sort.key === "payer"
            ? a.donor.localeCompare(b.donor)
            : a.ts.localeCompare(b.ts);
      return c * dir;
    });
  }, [rowsAll, f, sort, inPeriod, isMember]);

  // 🛑 THE MONEY RULE: net of refunds, not the naive "sum of succeeded" that
  // docs/reports.md names. The two disagree by the value of every PARTIAL
  // refund, and this headline must agree with the Sales report. One rule, in
  // lib/, applied here because only the browser knows what the filter is.
  const shownTotal = useMemo(() => rows.reduce((n, d) => n + netPennies(d), 0), [rows]);

  const kbd = useRowKeyboard(rows, { onEnter: (row) => navigate(`/donations/${row.id}`), query: f.q, setQuery: setQ });

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load payments: {error}</div>;
  if (rowsAll === null) return <div className="p-10 text-ui text-foreground-subtle">Loading payments…</div>;

  // The member chip counts as a filter like the period does — otherwise the page
  // reads "14 payments" over a single row, and the total says "all time" when it
  // is one person's.
  const hasFilters =
    f.kind.length + f.status.length + f.fund.length + f.giftAid.length + f.year.length + f.payer.length > 0 || needle !== "" || period !== null || (member !== null && wholeList);
  const statuses = [...new Set(rowsAll.map(shownStatus))];
  const funds = [...new Set(rowsAll.map((d) => d.fund).filter((x): x is string => x !== null))];
  const years = [...new Set(rowsAll.map(yearOf))].sort((a, b) => b.localeCompare(a));

  const showFund = fundOffered(f.kind);
  const showGiftAid = giftAidOffered(f.kind);

  // Contextual facet counts: the current filters with this facet's own dimension
  // cleared, per option — so counts reflect the filtered view (eBay-style).
  const facetCount = (clear: Partial<Filters>, opt: (d: AdminContribution) => boolean): number =>
    // The URL period and the member chip are part of the predicate: counting
    // facets over ALL payments while the table shows a drilled month, or one
    // person, makes every count a lie.
    (rowsAll ?? []).reduce((n, d) => (matches(d, { ...f, ...clear }) && inPeriod(d) && isMember(d) && opt(d) ? n + 1 : n), 0);

  const sortByCol = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "date" ? "desc" : "asc" }));
  const SortHeader = ({ col, label, align = "left" }: { col: SortKey; label: string; align?: "left" | "right" }) => (
    <SortHead label={label} dir={sort.key === col ? sort.dir : null} onSort={() => sortByCol(col)} align={align} />
  );

  // CSV of exactly what's filtered/sorted on screen — the report you'd hand to
  // finance. The server builds it from these ids, in this order, and records
  // the export (services/donations.ts).
  const exportCsv = () => {
    setExportError(null);
    downloadCsv("/api/exports/payments", { ids: rows.map((d) => d.id) }).catch((e: unknown) =>
      setExportError(e instanceof Error ? e.message : "Export failed"),
    );
  };

  const sidebar = (
    <>
      <FacetHeader hasFilters={hasFilters} onClear={clearAll} />
      {/* Kind leads the rail: it is the axis that decides what the other five
          even mean. */}
      <FacetGroup
        title="Kind"
        items={MONEY_KINDS.map((k) => ({
          id: k.key,
          label: k.label,
          checked: f.kind.includes(k.key),
          // 🛑 FUND AND GIFT AID ARE CLEARED FOR THIS COUNT, and the group
          // disappeared without it. They are donation-only dimensions, so a
          // ticked fund makes every OTHER kind count zero — and a facet group
          // whose options are all zero hides itself (liveFacetOptions), which
          // took the whole Kind axis off the rail the moment you picked a fund,
          // leaving no way back but Clear filters. Asking "how many membership
          // payments went to the bursary fund" is meaningless anyway; the count
          // that matters is what CLICKING would show, and clicking a kind clears
          // those two (see setKind) — so this is also the honest figure.
          count: facetCount({ kind: [], fund: [], giftAid: [] }, (d) => d.kind === k.key),
          onToggle: () => setKind(toggleIn(f.kind, k.key)),
        }))}
      />
      <FacetGroup
        title="Status"
        items={statuses.map((s) => ({
          id: s,
          label: s,
          checked: f.status.includes(s),
          count: facetCount({ status: [] }, (d) => shownStatus(d) === s),
          onToggle: () => setRest((p) => ({ ...p, status: toggleIn(p.status, s) })),
        }))}
      />
      {showFund && (
        <FacetGroup
          title="Fund"
          items={funds.map((fund) => ({
            id: fund,
            label: fund,
            checked: f.fund.includes(fund),
            count: facetCount({ fund: [] }, (d) => d.fund === fund),
            onToggle: () => setRest((p) => ({ ...p, fund: toggleIn(p.fund, fund) })),
          }))}
        />
      )}
      <FacetGroup
        title="Paid by"
        items={(["Member", "Non-member"] as const).map((dt) => ({
          id: dt,
          label: dt,
          checked: f.payer.includes(dt),
          count: facetCount({ payer: [] }, (d) => payerOf(d) === dt),
          onToggle: () => setRest((p) => ({ ...p, payer: toggleIn(p.payer, dt) })),
        }))}
      />
      <FacetGroup
        title="Year"
        items={years.map((y) => ({
          id: y,
          label: y,
          checked: f.year.includes(y),
          count: facetCount({ year: [] }, (d) => yearOf(d) === y),
          onToggle: () => setRest((p) => ({ ...p, year: toggleIn(p.year, y) })),
        }))}
      />
      {showGiftAid && (
        <FacetGroup
          title="Gift Aid"
          items={(["Gift Aid", "No Gift Aid"] as const).map((g) => ({
            id: g,
            label: g,
            checked: f.giftAid.includes(g),
            count: facetCount({ giftAid: [] }, (d) => gaOf(d) === g),
            onToggle: () => setRest((p) => ({ ...p, giftAid: toggleIn(p.giftAid, g) })),
          }))}
        />
      )}
    </>
  );

  return (
    <ListLayout sidebar={sidebar} sheet={{ active: f.kind.length + f.status.length + f.fund.length + f.giftAid.length + f.year.length + f.payer.length, count: rows.length, noun: ["payment", "payments"], onClear: clearAll }}>
      <div className="flex flex-col gap-4 border-b border-border px-7 py-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {/* Payments lives under Reports (it answers the same kind of
              question), so it carries the same back-link as a report does. */}
          {/* 44px (§61). `inline-flex`, not `inline-block`: the height has to
              come from the box rather than from the line, or the text sits at
              the top of a 44px target instead of in the middle of it. */}
          {wholeList ? (
            <Link to="/reports" className="kicker mb-1 inline-flex min-h-11 items-center no-underline hover:text-foreground">
              ← Reports
            </Link>
          ) : (
            <Link to={`/people/${member}`} className="kicker mb-1 inline-flex min-h-11 items-center no-underline hover:text-foreground">
              ← Back to the record
            </Link>
          )}
          <h1 className="font-serif text-ui-page font-semibold">Payments</h1>
          {(member || period) && (
            <div className={`mt-1 flex flex-wrap items-center ${chipGapCls}`}>
              {member && !wholeList && <Chip>{memberName ?? "This member"}</Chip>}
              {member && wholeList && (
                <Chip onRemove={clearMember} removeLabel="Show everyone’s payments">
                  {memberName ?? "This member"}
                </Chip>
              )}
              {period && (
                <Chip onRemove={clearPeriod} removeLabel="Show all dates">
                  {period.from} → {period.to}
                </Chip>
              )}
            </div>
          )}
          <p className="mt-0.5 text-ui-sm text-foreground-subtle">
            {hasFilters ? `${rows.length} of ${rowsAll.length} payments` : `${rowsAll.length} payments`}
          </p>
        </div>
        <div className="flex items-center gap-6">
          <div className="sm:text-right">
            <div className="font-mono text-ui-page leading-none tabular-nums text-primary">{gbp(shownTotal)}</div>
            {/* "net", not "received": the figure is settled money minus refunds,
                and the Sales report calls the same number Net income. */}
            <div className="kicker mt-1">
              {hasFilters ? "net · this view" : "net · all time"}
            </div>
          </div>
          {wholeList && (
            <button type="button" onClick={exportCsv} disabled={rows.length === 0} className="btn btn-ghost px-3 py-1.5 text-ui-xs">
              Export CSV
            </button>
          )}
          {exportError && <span className="text-ui-xs text-danger">{exportError}</span>}
        </div>
      </div>

      <ListSearchBar
        value={f.q}
        onChange={setQ}
        onKeyDown={kbd.onSearchKey}
        label="Filter payments"
        placeholder="⌕  Filter by name or email…"
        hasFilters={hasFilters}
        onClearFilters={clearAll}
      />

      {/* ── The phone list (§91) ──────────────────────────────────────────
          Sorted by date, so the date leads. The AMOUNT is the figure — it is
          the column that decides the row. What it was FOR is a
          qualifier, beside Member/Non-member and Gift Aid: facts about the
          payment rather than second numbers. */}
      <StackedCards>
        {rows.map((d, i) => (
          <StackedCard
            key={d.id}
            to={`/donations/${d.id}`}
            active={kbd.isActive(i)}
            elRef={kbd.rowRef(i)}
            kicker={d.date}
            title={d.donor}
            qualifiers={[d.typeLabel, d.event?.title, d.fund, payerOf(d), d.giftAid && "Gift Aid", d.refundedPennies ? `−${gbp(d.refundedPennies)} back` : null]}
            figures={[{ value: d.amount, label: "Amount" }]}
            status={<span className={`tag ${STATUS_CLS[shownStatus(d)] ?? ""}`}>{shownStatus(d)}</span>}
          />
        ))}
      </StackedCards>

      {/* `print:block` — paper gets the table, whatever the sheet width makes
          `lg:` resolve to. See StackedCards. */}
      <div className="hidden overflow-x-auto lg:block print:block">
      <div className="min-w-[760px] print:min-w-0">
      <div className={`${COLS} items-center mx-7 border-b border-border py-0 pointer-fine:py-2.5`}>
        <SortHeader col="date" label="Date" />
        <SortHeader col="payer" label="Paid by" />
        <span className="col-head">What</span>
        <SortHeader col="amount" label="Amount" align="right" />
        <span className="col-head text-right">Status</span>
      </div>

      {rows.map((d, i) => (
        <Link
          key={d.id}
          to={`/donations/${d.id}`}
          data-row
          ref={kbd.rowRef(i)}
          onMouseEnter={() => kbd.setHi(i)}
          aria-current={kbd.isActive(i) || undefined}
          className={`group ${COLS} items-baseline mx-7 border-b border-border py-3 text-ui-sm text-foreground no-underline transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
        >
          <span className="mono text-ui-xs text-foreground-subtle">{d.date}</span>
          <span className="min-w-0">
            <span className="block truncate font-semibold group-hover:text-primary">{d.donor}</span>
            <span className="mono block truncate text-ui-xs text-foreground-subtle">
              {payerOf(d)}
              {d.giftAid ? " · Gift Aid" : ""}
            </span>
          </span>
          {/* What it was for, and under it the event a ticket was for or the
              fund a gift went to. The fund alone would make every membership
              payment read "General fund". */}
          <span className="min-w-0 text-ui-xs text-foreground-muted">
            <span className="block truncate">{d.typeLabel}</span>
            {d.event && <span className="block truncate text-foreground-subtle">{d.event.title}</span>}
            {d.fund && <span className="block truncate text-foreground-subtle">{d.fund}</span>}
          </span>
          {/* The amount CHARGED, and under it what came back. Without the second
              line a partially refunded row reads "£40 · Refunded" and the £1,073
              headline cannot be reconciled against the column above it — which
              is the disagreement docs/reports.md exists to prevent, in miniature.
              Only where money actually went back. */}
          <span className="mono text-right text-ui-xs">
            <span className="block">{d.amount}</span>
            {d.refundedPennies != null && d.refundedPennies > 0 && (
              <span className="block text-foreground-subtle">−{gbp(d.refundedPennies)} back</span>
            )}
          </span>
          <span className="text-right">
            <span className={`tag ${STATUS_CLS[shownStatus(d)] ?? ""}`}>{shownStatus(d)}</span>
          </span>
        </Link>
      ))}
      </div>
      </div>

      {/* The empty state belongs to NEITHER layout, so it is stated once. */}
      {rows.length === 0 && (
        <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No payments match this filter.</div>
      )}
    </ListLayout>
  );
}
