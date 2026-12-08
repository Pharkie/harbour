import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import {
  SYSTEM_EMAIL_CATEGORIES,
  SYSTEM_EMAIL_CATEGORY_LABELS,
  SYSTEM_EMAIL_SUBGROUP_LABELS,
  systemEmailPath,
  UKCP_LIST_ORDER,
  type SystemEmailCategory,
  type SystemEmailSubgroup,
} from "../lib/system-email-templates";
import { EMAIL_STATE_LABEL, SENT_BY_LABEL, emailState, testersLabel, usageLine, type EmailPreference, type EmailState, type EmailUsage, type SendStatus, type SentBy } from "../lib/system-email-status";
import { inputRowCls } from "./field-styles";
import { FacetGroup, FacetHeader, toggleIn } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";

// Where the index was when you left it. Both are best-effort: storage throws in
// a locked-down browser, and a lost scroll position is not worth a broken tab.
const GROUP_KEY = "harbour.systemEmails.group";
const SCROLL_KEY = "harbour.systemEmails.scroll";

function restoreGroup(): SystemEmailCategory | null {
  try {
    const v = localStorage.getItem(GROUP_KEY);
    return SYSTEM_EMAIL_CATEGORIES.find((c) => c === v) ?? SYSTEM_EMAIL_CATEGORIES[0];
  } catch {
    return SYSTEM_EMAIL_CATEGORIES[0];
  }
}
function rememberGroup(c: SystemEmailCategory | null): void {
  try {
    if (c) localStorage.setItem(GROUP_KEY, c);
    else localStorage.removeItem(GROUP_KEY);
  } catch {
    /* a browser with storage off still gets a working screen */
  }
}
/** Read-and-clear: the position belongs to the trip back, not to every later
 *  arrival at the tab. Left behind, it drags the index down a screen for the
 *  rest of the session. */
function takeScroll(): number | null {
  try {
    const v = sessionStorage.getItem(SCROLL_KEY);
    sessionStorage.removeItem(SCROLL_KEY);
    return v == null ? null : Number(v) || 0;
  } catch {
    return null;
  }
}
function rememberScroll(y: number): void {
  try {
    sessionStorage.setItem(SCROLL_KEY, String(y));
  } catch {
    /* as above */
  }
}

// Emails → System emails: the INDEX of the automated/transactional mail the
// platform sends itself. One row per template, opening its own page
// (SystemEmailPage.tsx is the record): a list, then a record, as People and
// Events are. Beside a fixed editor, choosing a template at the foot of forty
// means scrolling back to the top to see it, and a sticky right-hand column
// works only while the editor is shorter than the screen.

export type SystemEmail = {
  key: string;
  name: string;
  when: string;
  editable: boolean;
  fixedWording?: boolean;
  category: SystemEmailCategory;
  subgroup: SystemEmailSubgroup | null;
  alwaysSends: boolean;
  status: SendStatus;
  sentBy: SentBy;
  preference: EmailPreference;
  usage: EmailUsage;
};

export type EmailSort = "section" | "most" | "least";
const SHOWS: EmailState[] = ["sending", "testers", "off", "never"];
const SORTS: { key: EmailSort; label: string }[] = [
  { key: "section", label: "By section" },
  { key: "most", label: "Most sent first" },
  { key: "least", label: "Least sent first" },
];

/** Ticked statuses are a union; none ticked is everything. */
export const emailShown = (e: SystemEmail, show: EmailState[]): boolean => show.length === 0 || show.includes(emailState(e.status, e.usage));

/** The sending status, the one pill on a row: the same words and colours on
 *  the list and the edit screen. */
const STATE_TAG: Record<EmailState, string> = { sending: "tag tag-good", testers: "tag tag-warn", off: "tag tag-warn", never: "tag" };
export function EmailStateTag({ e }: { e: Pick<SystemEmail, "status" | "usage"> }) {
  const st = emailState(e.status, e.usage);
  return (
    <span className={STATE_TAG[st]}>
      <span aria-hidden="true" className="mr-1">●</span>
      {e.status.sends && e.status.testers ? testersLabel(e.status.testers.count) : EMAIL_STATE_LABEL[st]}
    </span>
  );
}

/** The status and what goes with it, as one unit: why it is not sending, or
 *  how often it has gone out (`withCount`; the edit card has a row for that).
 *  Never sent stands alone. */
export function EmailStatusLine({ e, withCount = true }: { e: Pick<SystemEmail, "status" | "usage">; withCount?: boolean }) {
  const detail = !e.status.sends ? e.status.why : withCount ? usageLine(e.usage) : null;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
      <EmailStateTag e={e} />
      {detail && (
        <>
          <span aria-hidden="true" className="text-ui-xs text-foreground-subtle">·</span>
          <span className="text-ui-xs text-foreground-muted">{detail}</span>
        </>
      )}
    </span>
  );
}

/** The status block of a list row: the pill, and under it why the email is
 *  not sending or how often it has gone out, so the two read as one unit.
 *  Never sent stands alone. */
function EmailStatusBlock({ e }: { e: Pick<SystemEmail, "status" | "usage"> }) {
  const detail = !e.status.sends ? e.status.why : usageLine(e.usage);
  return (
    <span className="flex flex-col items-start gap-1">
      <EmailStateTag e={e} />
      {detail && <span className="text-ui-xs leading-[1.4] text-foreground-muted">{detail}</span>}
    </span>
  );
}

/** A fact about the email: the admin's kicker as its label, then the value in
 *  quiet text. Never a pill: only the status is one (docs/conventions.md). */
function EmailFact({ label, children }: { label: string; children: string }) {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <span className="kicker">{label}</span>
      <span className="text-ui-xs leading-[1.4] text-foreground-muted">{children}</span>
    </span>
  );
}

/** The trigger and the opt-out, as facts. */
function EmailTriggerLine({ e, className = "" }: { e: Pick<SystemEmail, "sentBy" | "preference">; className?: string }) {
  return (
    <span className={`${className} flex flex-wrap gap-x-4 gap-y-0.5`}>
      <EmailFact label="Trigger">{SENT_BY_LABEL[e.sentBy]}</EmailFact>
      {e.preference && <EmailFact label="Opt-out">{e.preference.label}</EmailFact>}
    </span>
  );
}

const SUBGROUPS = Object.keys(SYSTEM_EMAIL_SUBGROUP_LABELS) as SystemEmailSubgroup[];

/**
 * Whether a template answers the filter: its name, its "when" line, or the
 * heading it sits under, group or subsection, so "Conference" finds every
 * conference email. Each is matched on its own, never run together.
 * `needle` is already trimmed and lower-cased.
 */
export function systemEmailMatches(e: Pick<SystemEmail, "name" | "when" | "category" | "subgroup">, needle: string): boolean {
  const fields = [e.name, e.when, SYSTEM_EMAIL_CATEGORY_LABELS[e.category], e.subgroup ? SYSTEM_EMAIL_SUBGROUP_LABELS[e.subgroup] : ""];
  return fields.some((f) => f.toLowerCase().includes(needle));
}

/** The emails and the rail's two choices, held by the page so the rail can sit in the section's left column. */
export function useSystemEmails(enabled: boolean) {
  const [emails, setEmails] = useState<SystemEmail[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<EmailState[]>([]);
  const [sort, setSort] = useState<EmailSort>("section");
  useEffect(() => {
    if (!enabled) return;
    fetch("/api/system-emails", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { emails: SystemEmail[] }) => setEmails(d.emails))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load system emails"));
  }, [enabled]);
  return { emails, error, show, setShow, sort, setSort };
}
export type SystemEmailsData = ReturnType<typeof useSystemEmails>;

/** The left rail: the Status filter. Sort sits above the list. */
export function SystemEmailsRail({ data }: { data: SystemEmailsData }) {
  const { emails, show, setShow } = data;
  const all = emails ?? [];
  return (
    <>
      <FacetHeader hasFilters={show.length > 0} onClear={() => setShow([])} />
      <FacetGroup
        title="Status"
        items={SHOWS.map((st) => ({ id: st, label: EMAIL_STATE_LABEL[st], checked: show.includes(st), count: all.filter((e) => emailState(e.status, e.usage) === st).length, onToggle: () => setShow(toggleIn(show, st)) }))}
      />
    </>
  );
}

export function SystemEmails({ data }: { data: SystemEmailsData }) {
  const navigate = useNavigate();
  const { emails, error, show, sort: sortBy, setSort } = data;
  const [q, setQ] = useState("");
  // ONE group open at a time, and the last one you opened is the one you come
  // back to — because coming back is the common case: you open a template, read
  // it, and return to the group you were working through.
  const [openGroup, setOpenGroup] = useState<SystemEmailCategory | null>(restoreGroup);


  const needle = q.trim().toLowerCase();
  const filtering = needle !== "" || show.length > 0;

  // Group → its templates, in the catalogue's own order (UKCP has a sequence of
  // its own: the renewal cycle, not the order the keys were added).
  const groups = useMemo(() => {
    const all = emails ?? [];
    return SYSTEM_EMAIL_CATEGORIES.map((c) => {
      const list = all.filter((e) => e.category === c && (needle === "" || systemEmailMatches(e, needle)) && emailShown(e, show));
      // 🛑 FROM THE SHARED LIST, GROUPED BY SUBJECT, not by whether a template
      // happens to be editable: iterating SYSTEM_EMAIL_CATEGORIES means a new
      // email lands wherever its own `category` says.
      const byCount = (dir: 1 | -1) => (a: SystemEmail, b: SystemEmail) => (a.usage.year - b.usage.year) * dir;
      const ordered = sortBy === "most" ? [...list].sort(byCount(-1)) : sortBy === "least" ? [...list].sort(byCount(1)) : c === "ukcp" ? [...list].sort((a, b) => UKCP_LIST_ORDER.indexOf(a.key) - UKCP_LIST_ORDER.indexOf(b.key)) : list;
      // The group's own emails first, then each subsection under its heading.
      // A subsection a filter has emptied is not drawn, as an emptied group is not.
      const sections = [
        { subgroup: null, label: null, rows: ordered.filter((e) => !e.subgroup) },
        ...SUBGROUPS.map((s) => ({ subgroup: s, label: SYSTEM_EMAIL_SUBGROUP_LABELS[s], rows: ordered.filter((e) => e.subgroup === s) })),
      ].filter((s) => s.rows.length > 0);
      return {
        category: c,
        label: SYSTEM_EMAIL_CATEGORY_LABELS[c],
        sections,
        // Every row, in the order the sections draw them: what the count counts
        // and what ↓ browses.
        rows: sections.flatMap((s) => s.rows),
      };
    });
  }, [emails, filtering, needle, show, sortBy]);

  // A filter opens every group that still has a match and hides the rest — a
  // group whose contents are all filtered out is noise, and a closed group
  // hiding a match is a filter that appears not to work.
  const isOpen = (c: SystemEmailCategory) => (filtering ? true : openGroup === c);
  // A group with nothing in it is not drawn: one a filter has emptied, or the
  // UKCP group while the UKCP renewals switch hides it (api/system-emails.ts).
  const shownGroups = groups.filter((g) => g.rows.length > 0);

  // What ↓ browses: the rows actually on screen, in the order they are drawn.
  const rows = useMemo(
    () => shownGroups.flatMap((g) => (isOpen(g.category) ? g.rows : [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownGroups, openGroup, filtering, show, sortBy],
  );

  const open = (e: SystemEmail) => {
    rememberScroll(window.scrollY);
    navigate(systemEmailPath(e.key));
  };
  // 🛑 `resetKey` CARRIES THE OPEN GROUP, NOT JUST THE QUERY. The hook holds the
  // highlight as an INDEX into `rows`, and on every other admin list `rows` only
  // changes when the search does — so the default resetKey (the query) is
  // enough there. Here the visible rows also change when a group opens: with
  // the third row of Account highlighted, opening Journal leaves the highlight
  // on index 2 of a different list, and ↵ opens a template nobody chose.
  const kbd = useRowKeyboard(rows, { onEnter: open, query: q, setQuery: setQ, resetKey: `${needle}|${show.join(",")}|${sortBy}|${openGroup ?? ""}` });

  const toggleGroup = (c: SystemEmailCategory) => {
    setOpenGroup((cur) => {
      const next = cur === c ? null : c;
      rememberGroup(next);
      return next;
    });
  };

  // Back from a template lands where you left the index. The rows have to be on
  // screen first, so this waits for the fetch rather than running on mount.
  useLayoutEffect(() => {
    if (!emails) return;
    const y = takeScroll();
    if (y != null) window.scrollTo(0, y);
  }, [emails]);

  if (error) return <p className="py-6 text-ui-sm text-danger">Couldn’t load system emails: {error}</p>;
  if (emails === null) return <p className="py-6 text-ui-sm text-foreground-subtle">Loading…</p>;

  return (
    <div className="mt-2">
      {/* Full column-width, like every other admin list (-mx-7 cancels the
          page padding so its own px-7 aligns to the column edge). */}
      <div className="-mx-7">
        <ListSearchBar
          value={q}
          onChange={setQ}
          onKeyDown={kbd.onSearchKey}
          label="Filter templates"
          placeholder="⌕  Filter by name…"
        />
      </div>

      {/* Sort sits above the list it orders; the rail holds the filters
          (docs/conventions.md, "Faceted filtering"). */}
      <div className="mt-3 flex justify-end">
        <label className="flex items-center gap-2">
          <span className="kicker">Sort</span>
          <select aria-label="Sort system emails" value={sortBy} onChange={(ev) => setSort(ev.target.value as EmailSort)} className={`${inputRowCls} w-auto text-ui-xs`}>
            {SORTS.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {rows.length === 0 && filtering ? (
        <p className="py-6 text-ui-sm text-foreground-subtle">{needle ? `No templates match “${q}”.` : "None."}</p>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          {shownGroups.map((g) => {
            const on = isOpen(g.category);
            const panelId = `system-emails-${g.category}`;
            return (
              <div key={g.category} className="overflow-hidden rounded border border-border">
                <button
                  type="button"
                  onClick={() => toggleGroup(g.category)}
                  aria-expanded={on}
                  aria-controls={panelId}
                  // 44px (§61): a group heading is the most-tapped control here.
                  className="flex min-h-11 w-full items-center gap-2 bg-recessed px-4 py-2.5 text-left transition-colors hover:text-primary"
                >
                  <span aria-hidden="true" className="text-ui-xs text-foreground-subtle">{on ? "▾" : "▸"}</span>
                  <span className="kicker flex-1">{g.label}</span>
                  {/* 🛑 THE SPACE IS LOAD-BEARING — the same trap HarbourTabs
                      carries. Margin separates the count on screen but not in
                      the ACCESSIBLE NAME, so this group announced itself as
                      "Account12", welding the number to the label and leaving no
                      word boundary for a `/^Account\b/` locator to find. */}
                  {" "}
                  <span className="mono text-ui-xs text-foreground-subtle">{g.rows.length}</span>
                </button>
                {on && (
                  <div id={panelId}>
                    {g.sections.map((s) => (
                      <div key={s.subgroup ?? ""} role={s.label ? "group" : undefined} aria-label={s.label ?? undefined}>
                        {/* A subsection's heading is the group heading's label
                            and count, a level down, on the panel's own ground. */}
                        {s.label && (
                          <div className="flex items-center gap-2 border-t border-border px-4 pb-1.5 pt-3">
                            <span className="kicker flex-1">{s.label}</span>{" "}
                            <span className="mono text-ui-xs text-foreground-subtle">{s.rows.length}</span>
                          </div>
                        )}
                        {s.rows.map((e) => {
                          const i = rows.indexOf(e);
                          return (
                            <Link
                              key={e.key}
                              to={systemEmailPath(e.key)}
                              onClick={() => rememberScroll(window.scrollY)}
                              data-row
                              ref={kbd.rowRef(i)}
                              aria-current={kbd.isActive(i) || undefined}
                              onMouseEnter={() => kbd.setHi(i)}
                              className={`group block border-t border-border px-4 py-2.5 no-underline transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
                            >
                              {/* One layout that gives a column up as it narrows:
                                  from sm, what the email is on the left and its
                                  status block on the right; below, one column,
                                  the status block last. */}
                              <span className="grid gap-x-6 gap-y-2 sm:grid-cols-[minmax(0,1fr)_14rem]">
                                <span className="min-w-0">
                                  <span className="block text-ui-sm font-medium text-foreground group-hover:text-primary">{e.name}</span>
                                  <span className="mt-0.5 block text-ui-xs leading-[1.4] text-foreground-subtle">{e.when}</span>
                                  <EmailTriggerLine e={e} className="mt-1" />
                                </span>
                                <EmailStatusBlock e={e} />
                              </span>
                            </Link>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
