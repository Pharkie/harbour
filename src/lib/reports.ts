// The reports catalogue — pure (no db/env), so the service layer and the admin SPA
// share one definition of what a report IS. Same shape as lib/facets.ts and the
// system-email catalogue: a closed union plus a `Record<ReportKey, …>`, so adding a
// key without defining it (or defining one that isn't declared) is a compile error
// rather than a blank screen.
//
// The point of a catalogue rather than four bespoke pages: these questions are all
// the same shape — count or sum something, grouped by a dimension, over a period.
// Four hand-built pages is how the numbers start disagreeing with each other. One
// primitive means a fifth report is a definition, not a feature, and every report
// gets the period picker, CSV and drill-through for free.

import { can, type Capability, type Who } from "./capabilities.js";
import { csvCell } from "./csv.js";
import { londonDayKey } from "./format.js";
import { moduleOn, NEWSLETTER, type ModuleName } from "./modules.js";
import { ORG_SHORT_NAME } from "./org.js";

export const REPORT_KEYS = ["sales", "gift-aid", "donations-by-place", "membership-breakdown", "membership-over-time", "members-by-country", "unplaced-addresses", "renewals-due", "events", "email-campaigns", "cpd", "ukcp-register", "directory-listings", "directory-broken-links", "equality-monitoring", "conference-tickets"] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];

export const isReportKey = (s: string): s is ReportKey => (REPORT_KEYS as readonly string[]).includes(s);

/** How a cell's value should be rendered and aligned. `money` is pennies. */
export type CellKind = "text" | "number" | "money";

export type ReportColumn = {
  key: string;
  label: string;
  kind: CellKind;
};

/**
 * Where clicking a row takes you.
 *
 * This is the feature that makes the section worth building. The reason these
 * questions take the office "two or three hours" isn't that the counts are hard — it's
 * that the count lives in one place and the people live in another, so every answer
 * turns into a manual reconstruction. A row that opens the people behind it closes
 * that loop, and the People filters already exist to land on.
 */
export type Drill =
  /** A filtered LIST — params are that list's own filter keys. */
  | { to: "people" | "donations"; params: Record<string, string> }
  /** A single record. Some reports are usefully a list of things rather than a
   *  table of counts ("who is due to renew" is a list of people, not a number), and
   *  those rows should open the record itself. */
  | { to: "member" | "event" | "campaign"; params: { id: string } };

/**
 * Something a row (or the whole table) can DO, for the one report whose rows
 * are work rather than figures — "Addresses that could not be placed", where
 * every row carries Retry and the table carries Retry all.
 *
 * Kept generic and tiny on purpose: a label, an endpoint to POST to, the body
 * to send, and what the button reads while it waits. The view knows nothing
 * else, reloads the table when the POST returns, and — when the response names
 * a background `jobId` — polls the same endpoint until that job finishes.
 * `EXTERNAL_REPORTS` is the alternative (Broken links is one), but this report
 * is otherwise the uniform shape — the stats, the CSV and the member drill are
 * exactly what the catalogue gives for free — and a second table renderer for
 * one button would drift from the first the moment either changed.
 */
export type ReportAction = {
  label: string;
  /** Where the POST goes. Relative to the site root, e.g. "/api/reports/unplaced-addresses/retry". */
  endpoint: string;
  body?: Record<string, unknown>;
  /** What the control reads while the action runs. Defaults to the label. */
  busyLabel?: string;
};

export type ReportRow = {
  cells: (string | number | null)[];
  /** Events report only: how many payments made the row's income, for a reader
   *  who must not see a small figure (the Committee overview). Not a column. */
  payments?: number;
  drill?: Drill;
  /** A per-row action, rendered as a small button in a trailing column. Not a
   *  column: the CSV does not carry it, and a row without one leaves the cell
   *  empty. Clicking it must not trigger the row's `drill`. */
  action?: ReportAction;
  /**
   * A BREAKDOWN of the row above it — Members by country's four nations under
   * the United Kingdom — rather than a row of its own. Rendered indented, and
   * left out of the column totals: a subtotal counted again is the "£25 said
   * twice" that docs/reports.md exists to stop, and the totals sweep in
   * tests/integration/reports.integration.test.ts skips these for that reason.
   * The CSV keeps them, with the parent named in the first column.
   */
  subrow?: boolean;
  /** An `id` on the row, so an instrument above the table can link to it. */
  anchor?: string;
};

/** The uniform result every report returns, so ONE admin view renders all of them. */
/** A headline figure — the answer before the table, so the page opens with the
 *  number someone came for rather than making them add a column up. */
export type ReportStat = {
  label: string;
  value: number;
  kind: CellKind;
  /** Optional context shown under the number (e.g. "across 14 countries"). */
  hint?: string;
  /**
   * The denominator this figure only means anything against, and the word for
   * it: `473` of `530` `asked`. Rendered as one tile with a bar and the
   * percentage, because the numerator, the denominator and the rate are ONE
   * piece of information.
   */
  of?: number;
  ofLabel?: string;
};

/** An optional over-time series, drawn by the shared chart module. Generic on purpose:
 *  any report that has a monthly shape gets the chart without new UI code. */
export type ReportTrend = { label: string; value: number; kind: CellKind };

/**
 * Columns drawn above the table when the series is not one value a month:
 * events side by side, renewals a month ahead split by how they renew,
 * conferences year on year. Built from the same rows as the table, so the
 * picture and the figures cannot disagree. Drawn by the shared ColumnChart.
 */
export type ReportChart = {
  /** What the chart shows, for a screen reader and the kicker above it. */
  title: string;
  /** One per column, short enough for an axis ("Feb 2026"). */
  labels: string[];
  /** The tooltip's heading per column, when the axis label is not enough
   *  to say what it is (an event's title under its date). */
  titles?: string[];
  series: { key: string; label: string; values: number[] }[];
  stacked?: boolean;
  kind: CellKind;
};

/** A card's headline figure over time, drawn as a sparkline on the index. */
export type ReportSpark = { label: string; values: number[]; kind: CellKind };

/**
 * A filter a report offers over its own data — one group of tickable values with
 * live counts, rendered by the same `FacetGroup` the People rail uses.
 *
 * Generic like everything else here. Two reports have any: Equality
 * monitoring, whose whole point is being sliced, and the UKCP register, filtered
 * to the five-year re-accreditations approved in a round. Another report wanting
 * filters defines them and gets the panel, the URL round-trip and the CSV for
 * free; the API route passes each its own `f.` parameters.
 *
 * `count: null` means the count is WITHHELD, not zero — a report may refuse to
 * publish a small one (see the denominator floor in
 * `src/lib/equality-monitoring.ts`). The panel shows a dash and the option still
 * ticks.
 */
export type ReportFacetOption = { value: string; label: string; count: number | null; selected: boolean };
export type ReportFacetGroup = { key: string; label: string; options: ReportFacetOption[] };

/**
 * One small chart above the table: a dimension, and the published shares of it.
 *
 * 🛑 IT IS A PICTURE OF THE TABLE AND NOTHING ELSE. Every segment is a figure
 * the table already prints, and the bar is scaled to the SUM OF THE SEGMENTS
 * rather than to the dimension's total. That is the whole safety argument: a bar
 * scaled to the total would leave a gap exactly the width of the suppressed
 * cells, and a gap is a number. Scaled to what it draws, there is no gap and no
 * geometry to subtract.
 *
 * 🛑 AND A SUPPRESSED CELL IS NOT A SEGMENT. The service builds these from the
 * same suppressed aggregate the rows come from, so a cell too small to print is
 * too small to draw, by construction rather than by remembering.
 *
 * `anchor` is the row the instrument stands for, so the chart and its own
 * figures are one keyboard press apart: the table IS the text equivalent.
 */
export type ReportInstrument = {
  key: string;
  label: string;
  /** Published answers, largest first, each carrying its own figure and its
   *  share of the responses in view. Every one is LABELLED: identity is text,
   *  never a shade, so the chart needs no legend and no categorical palette. */
  segments: { label: string; value: number; percent: number }[];
  /** How many groups in this dimension were too small to publish. */
  withheldGroups: number;
  /** The `id` of the first table row this dimension owns. */
  anchor: string;
};

/**
 * The report refuses to answer, in ONE line.
 *
 * Not an empty table and not an error: the numbers exist and the report has
 * decided they may not be shown at this size. Every figure (stats, charts,
 * counted rows, totals) is absent when this is set, because a headline figure
 * beside the refusal is the disclosure the refusal is for. Rows that carry no
 * figure, Equality monitoring's typed answers, may still be listed under it.
 *
 * 🛑 ONE LINE, AND NOTHING UNDER IT: no sentence explaining the rule or telling
 * the reader to widen the filters, which are on the screen where the reader can
 * see them. See docs/copy-style.md.
 */
export type ReportWithheld = string;

export type ReportTable = {
  key: ReportKey;
  title: string;
  /** Headline figures, rendered as tiles above the table. */
  stats?: ReportStat[];
  trend?: ReportTrend[];
  /** How the trend is drawn: columns (amounts per month, the default) or a
   *  line (a level moving over time, such as the headcount). */
  trendForm?: "line";
  chart?: ReportChart;
  /**
   * Draw the table on a map as well, offered as a Map / Table switch: the
   * figure in column `value` of each top-level row, at the country its first
   * column names. Counts and sums only: the map shows what the rows show.
   */
  map?: { value: string };
  /** When set, the first column repeats down the table and is shown once per
   *  group — a month heading rather than "June 2026" on every second line. */
  groupFirstColumn?: boolean;
  /** On a phone each row reads as two lines, its labels and then its figures,
   *  under a header of the figure columns alone, so a table too wide for a
   *  phone never scrolls sideways. Not for a table with row actions. */
  stackOnPhone?: boolean;
  columns: ReportColumn[];
  rows: ReportRow[];
  /** Column-aligned totals; null in a cell means "no total for this column". */
  totals?: (string | number | null)[];
  /** Anything the reader needs in order to trust the numbers (see MONEY_RULE). */
  notes?: string[];
  period?: { from: string; to: string };
  /** The day a report with no period worked its figures out ("2026-10-12"),
   *  for one whose figures move with the date. Printed where a period would be. */
  asAt?: string;
  /**
   * One short line where the table starts, about the FIGURES in it.
   *
   * 🛑 A CAPTION, NOT A STANDFIRST, AND THE DIFFERENCE IS ENFORCED BY THE WORD
   * "figures". It renders as the table's own `<caption>`, so a screen reader
   * reads it with the table and a printout carries it. One clause. Anything
   * about the REPORT rather than its numbers goes in `notes`, below, or nowhere,
   * and anything about ONE row goes in that row's own cell.
   */
  caption?: string;
  /** Tickable filters over this report's own data, above the figures. */
  facets?: ReportFacetGroup[];
  /** How many the filters match, for the phone filter sheet's button ("Show 12
   *  responses"). Left out where the view withholds counts: the sheet says
   *  Done, and nothing says how many. */
  matching?: { count: number; noun: [string, string] };
  /** Small charts across the top of the results, drawn from the rows below. */
  instruments?: ReportInstrument[];
  /** Set when the report declines to show anything at this filter. */
  withheld?: ReportWithheld;
  /** A whole-table action ("Retry all"), rendered beside the CSV control. */
  action?: ReportAction;
};

/**
 * Reports are grouped by the kind of question they answer, because the index is
 * scanned rather than read: someone arriving with a money question shouldn't have to
 * read past the membership ones.
 */
// "Directory" is its own group rather than a third Membership report: the
// question is how the PUBLIC SITE is performing for members, not what the
// membership looks like, and the index is scanned rather than read.
// "Website" is its own group and not a seventh Directory report: Broken links
// is not a question about the membership or about how the site PERFORMS, it is
// a question about whether the site is sound. It is also the only group whose
// reader is the website editor rather than the office.
// "System" is Harbour itself: who did what (Activity) and who may do what
// (Staff access). Both are the superadmin's.
export const REPORT_GROUPS = ["Membership", "Directory", "Website", "Money", "Events", "Journal", "Emails", "Committee", "System"] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

/**
 * How the groups are HEADED on the index, which is not one heading per group.
 *
 * Lives HERE, beside `REPORT_GROUPS`, and not in the component that renders it:
 * it is a hand-kept list that has to stay in step with a closed union, and a
 * group no heading covers simply does not appear on the index.
 * `tests/unit/reports.test.ts` fails on such a group.
 *
 * Events, Journal and Emails have one report each, so a heading apiece would
 * mean three near-empty rows carrying a single card; the artboard puts them under
 * one. The data model keeps its groups — a report still belongs to one group —
 * this is only how they stack.
 */
export const REPORT_DISPLAY_GROUPS: [string, readonly ReportGroup[]][] = [
  ["Membership", ["Membership"]],
  // The heading is the product name; the group VALUE stays "Directory" — it is
  // a closed union the report defs and tests key on, not something a reader sees.
  ["Find a therapist", ["Directory"]],
  // 🛑 A NEW GROUP NEEDS A HEADING OR ITS REPORTS VANISH — the trap this list
  // exists to close, and the reason it lives here rather than in the component
  // (see the note above).
  ["Website", ["Website"]],
  ["Money", ["Money"]],
  ["Events · journal · emails", ["Events", "Journal", "Emails"]],
  ["Committee", ["Committee"]],
  ["System", ["System"]],
];

/**
 * A shared heading as a reader sees it: only the groups that have a report on
 * their index. Otherwise the Treasurer's one Events report would sit under
 * "Events · journal · emails", naming two groups it has nothing in.
 * A single-group heading is its own words ("Find a therapist"); a shared one is
 * rebuilt from the groups present, in the heading's own order and case.
 */
export function displayGroupHeading(heading: string, groups: readonly ReportGroup[], present: ReadonlySet<ReportGroup>): string {
  const shown = groups.filter((g) => present.has(g));
  if (groups.length === 1 || shown.length === groups.length) return heading;
  return shown.map((g, i) => (i === 0 ? g : g.toLowerCase())).join(" · ");
}

export type ReportDef = {
  key: ReportKey;
  title: string;
  group: ReportGroup;
  /** One line, shown under the title — what question this answers. */
  summary: string;
  /**
   * WHAT THE REPORT SHOWS, AS CAPABILITIES, AND SO WHO MAY OPEN IT: a role
   * holding every one of them, whole (`can`, which answers no to a scoped
   * grant). The one gate the index, the route guard and `runReport` all ask
   * (`canOpenReport`).
   *
   * 🛑 A REPORT THAT NAMES PEOPLE NAMES THE ROWS OF THE MATRIX IT SHOWS
   * (docs/staff-permissions.md, "The agreed matrix: sections and reports"),
   * and the whole list as well where it lists the membership, so that holding
   * one row of every person (the Registration officer's membership, the
   * Treasurer's payments) does not open a list of all of them. A report that
   * only COUNTS names its own `reports.*` capability instead, because a count
   * is not personal data and opens wider (decision 8).
   *
   * Not the section owning the data: the Conference organiser holds Events for
   * conferences only, the Treasurer reads the counts without People, and the
   * Events and Emails admins hold no whole People read, so no section describes
   * the reader. A non-empty list, so an empty one cannot open a report for
   * everybody.
   */
  needs: readonly [Capability, ...Capability[]];
  /** Whether the report takes a date range (some are a snapshot of "now"). */
  period: boolean;
  /** The optional module the report belongs to (lib/modules.ts): hidden,
   *  and refused, while that module is off here. */
  module?: ModuleName;
  /** A report of the UKCP renewal feature itself, shut while the UKCP
   *  renewals switch hides the feature from the reader (lib/ukcp-renewals.ts,
   *  services/reports.ts `visibleReports`). */
  ukcpRenewals?: true;
  /** The summary for a reader the UKCP renewals switch hides renewals from,
   *  on a report that drops its renewal columns for them. */
  summaryWithoutRenewals?: string;
  /**
   * 🛑 SET ONLY ON A REPORT THAT NAMES NOBODY: counts and totals, and Equality
   * monitoring's typed answers, which carry no name (lib/api-key-routes.ts
   * `countsOnlyReport`): an API key reading any other has each person it names
   * counted toward its cap.
   * tests/unit/api-key-routes.test.ts pins the set.
   */
  countsOnly?: true;
};

export const REPORTS: Record<ReportKey, ReportDef> = {
  sales: {
    key: "sales",
    title: "Sales",
    group: "Money",
    // The journal's and UKCP's kinds only where their module runs.
    summary: `Income by type over the period, then month by month: subscriptions, tickets, ${moduleOn("journal") ? "journal purchases, " : ""}donations${moduleOn("ukcp") ? ", registration fees" : ""}.`,
    needs: ["money"],
    period: true,
    countsOnly: true,
  },
  "gift-aid": {
    key: "gift-aid",
    title: "Gift Aid",
    group: "Money",
    // DECLARED IS NOT CLAIMED, and the summary says so because the two numbers
    // are one word apart and thousands of pounds apart.
    summary: "Declarations donors have made, what they are worth to reclaim, and how much has actually been filed.",
    needs: ["money"],
    period: false,
    countsOnly: true,
  },
  "donations-by-place": {
    key: "donations-by-place",
    title: "Donations by place",
    group: "Money",
    summary: "Donations and Gift Aid over the period, by country and region.",
    // Counts and sums per place, no names. Money, like Sales and Gift Aid: the
    // figures are the Society's income. Counts only, as Members by country is
    // with the same places down to the region.
    needs: ["money"],
    period: true,
    countsOnly: true,
  },
  "membership-breakdown": {
    key: "membership-breakdown",
    title: "Membership breakdown",
    group: "Membership",
    summary: "How many members sit in each tier and status, right now.",
    needs: ["reports.membership-figures"],
    period: false,
    countsOnly: true,
  },
  "equality-monitoring": {
    key: "equality-monitoring",
    title: "Equality monitoring",
    // Membership, beside the breakdown, as design §82 draws it. NOT a new group
    // — a new group needs a REPORT_DISPLAY_GROUPS heading or its reports vanish
    // from the index.
    group: "Membership",
    // 🛑 The suppression belongs in the summary rather than a footnote, because
    // somebody reading a column of "fewer than 10" needs to know it is the rule
    // working and not the data missing.
    summary: "Who the Society's members are, as totals. Any group of fewer than ten is shown as “fewer than 10”.",
    needs: ["reports.equality"],
    period: false,
    countsOnly: true,
  },
  "membership-over-time": {
    key: "membership-over-time",
    title: "Membership over time",
    group: "Membership",
    summary: "How many members there were, month by month.",
    needs: ["reports.membership-figures"],
    // The range is its own control (12 months / 2 / 5 / 10 years), not the shared
    // from–to picker: this asks "how far back", and a start date that could land
    // mid-month would make the first bar a partial month pretending to be a whole
    // one.
    period: false,
    countsOnly: true,
  },
  "members-by-country": {
    key: "members-by-country",
    title: "Members by country",
    group: "Membership",
    summary: "Where the membership is, ranked.",
    needs: ["reports.membership-figures"],
    period: false,
    countsOnly: true,
  },
  "unplaced-addresses": {
    key: "unplaced-addresses",
    title: "Addresses that could not be placed",
    group: "Membership",
    // The members whose address could not be placed on the map, derived from the
    // columns the geocode writes (placed_attempted_at / placed_failure), with
    // Retry on every row and one for all, so the office can ask the providers
    // again after correcting an address, or after the postcode service has caught
    // up.
    summary: "Members whose postcode or town could not be put on the map, and why.",
    // Every row is a member and where their address failed to place, and the
    // fix is on their record: the membership listed, and Home address and phone.
    needs: ["people.list", "person.contact"],
    // A snapshot: each row carries the date it was last tried.
    period: false,
  },
  "renewals-due": {
    key: "renewals-due",
    title: "Renewals due",
    group: "Membership",
    summary: "Who renews when, and which of them the office has to chase by hand.",
    // The membership listed by renewal date, with how each renews and whose
    // card is failing (Payments, row 6). The list as well as the rows, so the
    // Registration officer, who reads a person's membership, does not get a
    // list of everybody's.
    needs: ["people.list", "person.membership", "person.payments"],
    period: true,
  },
  "email-campaigns": {
    key: "email-campaigns",
    title: "Email campaigns",
    group: "Emails",
    summary: "What each campaign was sent to, and how it landed.",
    needs: ["emails"],
    period: true,
    countsOnly: true,
  },
  cpd: {
    key: "cpd",
    title: "CPD",
    group: "Membership",
    summary: "Hours logged per member against the annual minimum, and who is short.",
    needs: ["person.ukcp-file"],
    ukcpRenewals: true,
    module: "ukcp",
    period: false,
  },
  "ukcp-register": {
    key: "ukcp-register",
    title: "UKCP register",
    group: "Membership",
    summary: "Every registrant: round, first registration, five-year re-accreditation years and latest renewal.",
    summaryWithoutRenewals: "Every registrant: round, first registration and five-year re-accreditation years.",
    // The UKCP file, as CPD: the Registration officer's reconciliation with
    // UKCP's own records each February. It names every registrant, and the
    // officer holds no People list, so this list is the file's, not People's.
    needs: ["person.ukcp-file"],
    module: "ukcp",
    // A snapshot as at today: the five-year years move on at each round's deadline.
    period: false,
  },
  "directory-listings": {
    key: "directory-listings",
    title: "Find a therapist listings",
    group: "Directory",
    // Most AND least seen in one table: the ranked list read from the bottom is
    // the half the office actually acts on, since a listing nobody opens is the
    // one worth a conversation.
    summary: "How often each listing is opened and followed, most seen first.",
    // Each row is a member's listing, named: the membership listed, and the
    // Find a therapist listing (row 4).
    needs: ["people.list", "person.listing"],
    period: true,
  },
  "directory-broken-links": {
    key: "directory-broken-links",
    title: "Broken links on Find a therapist",
    group: "Directory",
    summary: "Listed members whose own website address fails the monthly check, and whether they have been told.",
    // The Membership secretary's, NOT the Website editor's:
    // the rows are members to write to, and the drill is the person record. A
    // `website_editor` reaches no member record at any level (docs/roles.md)
    // and sees these addresses, without the people, on the Broken links report
    // instead.
    needs: ["people.list", "person.listing"],
    // A snapshot: the check runs monthly and each row carries its own date.
    period: false,
  },
  events: {
    key: "events",
    title: "Events",
    group: "Events",
    summary: "Tickets, attendance and income for each event.",
    // Counts and money per event, no names. Its own capability, because no
    // section describes its readers: the Treasurer reads it and holds no Events
    // (decision 3), and the Conference organiser, whose Events is conferences
    // only, must not (it carries every event's income).
    needs: ["reports.events"],
    period: true,
    countsOnly: true,
  },
  "conference-tickets": {
    key: "conference-tickets",
    title: "Conference tickets",
    group: "Events",
    summary: "Tickets sold for each conference, year on year: members, non-members and concessions.",
    // Events data, opened by its own capability: the Conference organiser's
    // Reports tab is this. Counts
    // only; no row names a person.
    needs: ["reports.conferences"],
    // Every conference, newest first: the comparison IS the report, so there
    // is no range to pick.
    period: false,
    countsOnly: true,
  },
};

/**
 * Reports that live in the Reports section but render their OWN page.
 *
 * Readership and campaign reporting belong here rather than buried in Journal
 * and Emails, though those sections link to them.
 *
 * Kept as a separate list rather than forced into `ReportKey`, because these do NOT
 * return the uniform {columns, rows} shape — journal readership is a funnel plus
 * three ranked tables. Pretending they're generic would mean a `runReport` case that
 * can't actually run, which is worse than admitting there are two kinds. They still
 * declare what they show (`needs`), so the same role check applies.
 */
export type ExternalReport = {
  key: string;
  title: string;
  summary: string;
  group: ReportGroup;
  needs: ReportDef["needs"];
  module?: ModuleName;
  path: string;
};

export const EXTERNAL_REPORTS: ExternalReport[] = [
  {
    key: "journal-readership",
    title: "Journal readership",
    summary: "Page views, full-text reads and the most-read articles, issues and authors.",
    group: "Journal",
    needs: ["journal"],
    module: "journal",
    path: "/reports/journal-readership",
  },
  {
    // The key and the path say "donations" while the title says Payments: the key
    // is what `sectionForPath` matches on, and the path is a URL the member record
    // and the Sales report's drill-through point at. The TITLE is what a reader
    // sees.
    key: "donations",
    title: "Payments",
    summary: "Every payment and who made it, filtered by kind. Sales totals them; this lists them.",
    group: "Money",
    needs: ["money"],
    path: "/donations",
  },
  {
    // A bespoke page, for the reason `EXTERNAL_REPORTS` exists: the uniform
    // shape is a table you read, and this is a table you ACT on. Every row
    // carries the office's mark and the page carries "Check now", neither of
    // which a `{columns, rows}` renderer can express.
    key: "broken-links",
    title: "Broken links",
    summary: `Every link in the ${ORG_SHORT_NAME}'s content, and what it does when you follow it.`,
    group: "Website",
    // `website`, so the person who can fix a link can read the report. It
    // reaches journal, events and email content too — the one place the
    // "what it shows" rule bends, argued in docs/reports.md.
    needs: ["website"],
    path: "/reports/broken-links",
  },
  {
    // The Society's figures as totals and trends, and no person: the one page
    // of the Committee overview role, held beside the superadmin. Its own
    // capability, because it counts across every section and no section
    // describes its reader. Small counts are withheld as the page is built
    // (services/committee-overview.ts).
    key: "committee-overview",
    title: "Committee overview",
    summary: "Members, renewals, income, events and journal readership as totals and trends, with no names.",
    group: "Committee",
    needs: ["reports.committee-overview"],
    path: "/reports/committee-overview",
  },
  {
    // The staff-action trail. `settings`, the capability its service asks
    // (`auditPage`, services/audit.ts), which only the superadmin holds.
    key: "activity",
    title: "Activity",
    summary: "Each change made in Harbour, newest first: who made it, when, and to what.",
    group: "System",
    needs: ["settings"],
    path: "/reports/activity",
  },
  {
    // What each role can see and change, and who holds each role: names, and
    // the sign-in and staff access row, which only the superadmin holds, as
    // `staffHolders` (services/staff-roles.ts) asks.
    key: "staff-access",
    title: "Staff access",
    summary: "What each staff role can see and change, and who holds it.",
    group: "System",
    needs: ["person.basic", "person.signin"],
    path: "/reports/staff-access",
  },
];

/**
 * Files the Reports index offers as a straight download, with no page behind
 * them: the card IS the link to the file. Same `needs` rule as every report.
 */
export type ReportDownload = {
  key: string;
  title: string;
  summary: string;
  group: ReportGroup;
  needs: ReportDef["needs"];
  module?: ModuleName;
  /** The API route that returns the file. */
  href: string;
};

/**
 * The name and postal address of every active member, for the mailing house
 * that posts the newsletter.
 *
 * 🛑 THE ONE REPORT THAT NAMES PEOPLE ON A CAPABILITY OF ITS OWN
 * (`reports.postal-list`), not the People rows it shows: the newsletter
 * editor downloads it and reads nothing else about a person, so the
 * rows would open the list and every record to them. The superadmin and the
 * Membership secretary hold it beside the rows.
 */
export const POSTAL_LIST: ReportDownload = {
  key: "postal-list",
  title: `${NEWSLETTER.name} postal list`,
  summary: "Name and postal address of every active member, as a spreadsheet for the mailing house.",
  group: "Membership",
  needs: ["reports.postal-list"],
  module: "circular",
  href: "/api/reports/postal-list",
};

export const REPORT_DOWNLOADS: readonly ReportDownload[] = [POSTAL_LIST];

/**
 * The Membership report: three reports read as one, under one card on the index
 * and one set of tabs. Each stays its own catalogue entry (its own query, CSV,
 * API and MCP key); this is only how they are shown.
 */
export const MEMBERSHIP_REPORT = {
  title: "Membership",
  tabs: [
    { key: "membership-breakdown", label: "Breakdown" },
    { key: "membership-over-time", label: "Over time" },
    { key: "members-by-country", label: "By country" },
  ],
} as const satisfies { title: string; tabs: readonly { key: ReportKey; label: string }[] };

export const inMembershipReport = (key: string): boolean => MEMBERSHIP_REPORT.tabs.some((t) => t.key === key);

export const allReports = (): ReportDef[] => REPORT_KEYS.map((k) => REPORTS[k]);

/** The report a `/reports/<key>` path opens, uniform or bespoke; undefined for
 *  a key nothing catalogues. The admin's route guard asks `canOpenReport` of it. */
export function reportAtPath(key: string): ReportDef | ExternalReport | undefined {
  return isReportKey(key) ? REPORTS[key] : EXTERNAL_REPORTS.find((r) => r.path === `/reports/${key}`);
}

/**
 * MAY THIS ROLE OPEN THIS REPORT? Only if it holds, whole, every capability
 * the report names (`needs`). The one answer the index, the route guard and
 * `runReport` all ask, so the three cannot disagree.
 *
 * 🛑 A SCOPED GRANT OPENS NOTHING HERE, because `can` answers no to it. The
 * Conference organiser holds Events for conferences only, so the Events report
 * (every event, and every event's income) stays shut to it; the Emails admin's
 * list is scoped to an audience's parts, so no report that lists the
 * membership opens for it. What a role opens is what its capabilities name.
 */
export function canOpenReport(who: Who, def: Pick<ReportDef, "needs" | "module">): boolean {
  // A report of a module that is off here opens for nobody (lib/modules.ts).
  if (!moduleOn(def.module)) return false;
  return def.needs.every((cap) => can(who, cap, "read"));
}

/**
 * MAY THIS ROLE OPEN THE REPORTS INDEX AT ALL? The index is gated on what is
 * ON it: any catalogued report the role may open, the bespoke pages and the
 * downloads included.
 *
 * 🛑 NOT `people`, WHICH IS NOT WHAT IT SHOWS. Without a gate of its own the
 * index would fall through to the admin router's `people` default, and a role
 * with reports but no People — `journal_admin`, whose Journal readership is
 * the report the catalogue exists to serve them — would be bounced off the
 * page listing it. The union of what is on it keeps "a report is guarded by
 * what it shows" and stops the index asserting a permission no report on it
 * needs.
 *
 * A role for whom NOTHING is listed is still refused, and that is the honest
 * answer rather than a gap. The only such role is `member`: every staff role
 * may open at least one report. The Website editor's is Broken links, a
 * bespoke page, which this counts.
 *
 * 🛑 IT DOES NOT MOVE THE NAV (`reportsInNav`, below). This is the ROUTE, which
 * is what a typed URL, a bookmark and a drill-through link all hit.
 */
export function canSeeAnyReport(who: Who): boolean {
  return [...allReports(), ...EXTERNAL_REPORTS, ...REPORT_DOWNLOADS].some((r) => canOpenReport(who, r));
}

/**
 * WHETHER REPORTS SITS IN THE ADMIN NAV, which is narrower than the index's
 * gate on purpose: a role that may open one of the uniform reports or a
 * download. The Journal admin and the Website editor, whose one report each is
 * a bespoke page linked from their own section, get no Reports item. Every
 * other staff role does: the Conference organiser's is its conference counts,
 * the Registration officer's the CPD report, the Treasurer's the money and the
 * counts, and the newsletter editor's the postal list, none of whom
 * has People.
 */
export function reportsInNav(who: Who): boolean {
  return [...allReports(), ...REPORT_DOWNLOADS, ...EXTERNAL_REPORTS.filter((r) => r.key === "committee-overview")].some((r) => canOpenReport(who, r));
}

/**
 * THE MONEY RULE — net = settled minus refunded. Written once, here, on purpose.
 *
 * A refund sets `status = 'refunded'` and records the actual `refund_amount_pennies`
 * (Stripe's figure, which can be a partial). So a naive "sum of succeeded" both
 * omits money that WAS taken and ignores money given back.
 *
 * The reason this is a shared constant rather than a line of SQL in one query: the
 * moment a second surface computes income its own way, the Sales report and the
 * Donations list start disagreeing, and a finance number that disagrees with itself
 * is worse than no number at all. Same reasoning as lib/facets.ts — see CLAUDE.md.
 */
export const MONEY_RULE = "Net of refunds: settled payments minus anything refunded. Pending and failed payments are excluded.";

/** Human label per contribution type — the Sales report's row headings. */
export const CONTRIBUTION_TYPE_LABELS: Record<string, string> = {
  subscription: "Membership subscriptions",
  article_purchase: "Journal articles",
  issue_purchase: "Journal issues",
  event_ticket: "Event tickets",
  donation: "Donations",
  registration_fee: "UKCP registration fees",
};

export const contributionTypeLabel = (t: string): string => CONTRIBUTION_TYPE_LABELS[t] ?? t;

/**
 * The default window: the last 12 complete months plus the current one.
 *
 * Pure and date-injected rather than reading the clock, so it's testable and so the
 * caller decides what "now" means.
 */
export function defaultPeriod(now: Date): { from: string; to: string } {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

/**
 * The default window for FORWARD-looking reports: this month plus the next twelve.
 *
 * Renewals due cannot share the backward default with Sales: its headline
 * numbers would be wrong by construction. On 26 July, someone renewing 3 August
 * is inside "next 30 days" but outside the queried rows entirely, so the office
 * would plan its chasing off an undercount. A renewals question is about what's
 * COMING.
 */
export function defaultPeriodForward(now: Date): { from: string; to: string } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 13, 0));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

/** `2026-07` → `Jul 2026`, for month row labels. Falls back to the raw key. */
export function monthLabel(ym: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return ym;
  const month = Number(m[2]);
  const names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${names[month - 1] ?? ym} ${m[1]}`;
}

/**
 * CSV for any report table. Lives here (pure) so the admin can offer a download
 * without a round trip, and so the server can serve the identical bytes.
 */
export function reportToCsv(table: ReportTable): string {
  // Campaign subjects and event titles are staff-typed text: the shared cell
  // writer neutralises a leading formula character (lib/csv.ts).
  const esc = csvCell;
  const money = (v: string | number | null): string | number | null => (typeof v === "number" ? (v / 100).toFixed(2) : v);
  const line = (cells: (string | number | null)[]): string =>
    cells.map((c, i) => esc(table.columns[i]?.kind === "money" ? money(c) : c)).join(",");

  // 🛑 A WITHHELD REPORT DOWNLOADS ITS REFUSAL, NOT ITS FIGURES. The CSV is
  // generated from the same table the screen renders precisely so the two cannot
  // disagree, and a file of numbers behind a screen that shows none would be the
  // one way round the denominator floor.
  // Rows beside a refusal are the equality report's typed answers, which carry
  // no figure; the file holds both, as the screen does.
  if (table.withheld && table.rows.length === 0) return esc(table.withheld);

  // 🛑 THE CAPTION LEADS THE FILE. A CSV of rounded figures that does not say
  // so is a file somebody will quote as exact six months from now, which is the
  // "£25 said twice" family of defect this catalogue exists to stop. Only the
  // report that HAS a caption gets the extra line, so every other file starts
  // with its header row.
  const lead = table.withheld ?? table.caption;
  const out = [...(lead ? [esc(lead)] : []), table.columns.map((c) => esc(c.label)).join(","), ...table.rows.map((r) => line(r.cells))];
  if (table.totals) out.push(line(table.totals));
  return out.join("\n");
}

/**
 * IS THIS INSTANT INSIDE A REPORT PERIOD? The LIST half of the rule whose QUERY
 * half is `londonDayRange` (lib/format.ts), and it has to be here because the
 * two halves live on opposite sides of the wire.
 *
 * 🛑 A PERIOD DEFINED TWICE IS A NUMBER THAT DISAGREES WITH ITSELF. A Sales
 * month row drills through to the payments behind it (`drillToMoney`), carrying
 * `from`/`to` in the URL — so the report counts the rows in SQL and the list
 * re-decides the same question in the browser. Slicing the UTC day out of the
 * ISO string would disagree with the London-day query: a payment at 00:30 BST
 * on 1 July is counted in July by the report and would be filtered out of the
 * list the row opens.
 *
 * Exactly equivalent to the query's half, not merely close: an instant lies in
 * `[start of London day `from`, start of the London day after `to`)` if and only
 * if its London day key lies in `[from, to]`.
 */
export function inReportPeriod(ts: Date, period: { from: string; to: string }): boolean {
  const day = londonDayKey(ts);
  return day >= period.from && day <= period.to;
}

/**
 * Every `YYYY-MM` between two dates, inclusive.
 *
 * A trend built only from months that HAVE data silently omits the quiet ones, so
 * a chart running Aug, Oct, Nov reads as three consecutive months and hides that
 * September took nothing. A gap is a fact about the year, not an absence of data.
 */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cur <= end && out.length < 120) {
    out.push(`${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, "0")}`);
    cur.setUTCMonth(cur.getUTCMonth() + 1);
  }
  return out;
}
