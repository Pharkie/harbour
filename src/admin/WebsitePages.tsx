import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";

import { Dialog } from "./Dialog";
import { SITE_MODES, SITE_MODE_LABEL, SITE_OFFLINE_CONSEQUENCE, SITE_SIGNED_IN_ONLY_CONSEQUENCE, SITE_SIGNED_IN_ONLY_LABEL, type SiteMode } from "../lib/site-offline";
import { ChoiceField } from "./settingsFields";
import { Status } from "./Status";
import { ListLayout } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { WebsiteSidebar } from "./WebsiteNav";
import { WebsiteNavEditor } from "./WebsiteMenu";
import { GROUP_HEADING, Headings, PlainRow, type EditPlace } from "./WebsiteNavTree";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import {
  PAGE_STATUS_LABELS,
  PAGE_STATUS_TAG,
  SITE_UNPUBLISH_LABEL,
  type PageStatus,
} from "../lib/site-blocks";
import { DEVELOPER_PAGES, EDITED_ELSEWHERE, PAGES_LIST_HIDDEN, GENERATED_PAGES, isJournalPage, nameFromSlug, reservedAddressRefusal } from "../lib/site-routes";
import { HOME_GROUP, ORPHAN_GROUP, UTILITY_GROUP, defaultPlacement, groupPagesByTree, navPlacements, pageScreenPath, suggestAddress, utilityRuns } from "../lib/site-page-tree";
import { navSectionOf, pageMenuName, type NavTreeEntry } from "../lib/site-nav";
import { APP_SECTIONS_HERE, APP_SECTIONS_INFO, type AppSectionKey } from "../lib/site-sections";
import { holdsRole, roleCan } from "../lib/capabilities";
import type { Me } from "./data";
import { ORG_DOMAIN } from "../lib/org";

// Website → Pages. Every public page, on ONE list: Home first, then every page
// in the site's menu order, nested as the menus nest them, then the pages no
// menu holds. Each row says what the page is called and where it lives, its
// status, where it is edited (here, in another section, or not at all), Open,
// and its actions.
//
// 🛑 ONE LIST THAT FOLLOWS THE TOP MENU (ruling of 30 Nov): Home, then the top
// menu's sections, each shut until opened, at every level (WebsiteNavTree),
// then ONE heading, "Footer and utility navigation", over the pages the top
// menu does not hold, in the order the site shows them: Header, Header button,
// Footer, Other pages (`utilityRuns`). A page is in the list once; where it is
// edited is a column, not a section.
//
// 🛑 NO JOURNEY STEPS (`PAGES_LIST_HIDDEN`): "Setting up your account" is a
// step of a member's sign-up, not a page anybody edits or opens from here, and
// nor is /join (reached only from Membership) or /brand (the logo files).
//
// 🛑 NOT THE FOOTER: page editing belongs in one place. The footer is
// Website → Footer, a list of links. A page only the footer links to
// (Privacy, Terms) sits at the foot of this list.
//
// 🛑 PAGES AND NAVIGATION ARE ONE SCREEN, because they are one tree: a page
// is opened and ordered in the same place. The tree (`WebsiteNavEditor`) is
// the middle of this list.
//
// 🛑 ONE TREE, ONE FETCH. The editor reads `/api/website/nav` and hands the
// tree back through `onTree`; this screen reads it for the New page dialog's
// places, for which pages are in no menu, and for what the search matches.
// A second read could say a page was homeless a moment after the tree beside
// it had been given a row for it.

export type PageRow = { id: string; slug: string; title: string; heading: string; status: PageStatus; publishedAt: string | null; updatedAt: string };

type Row =
  | { kind: "editable"; slug: string; name: string; status: PageStatus; id: string }
  | { kind: "developer"; slug: string; name: string };

/** Whole sections the office never edits here: one row each under "Built in
 *  code", never a row for each of their own pages. */
const APP_SLUGS = ["find-a-therapist", "events", "journal"];
const inAppSection = (slug: string): boolean => APP_SLUGS.some((a) => slug === a || slug.startsWith(`${a}/`));

/** A page's state, as the house pill. The classes are `PAGE_STATUS_TAG`'s, so
 *  this screen and the page editor cannot colour one state two ways. */
const StatusTag = ({ status }: { status: PageStatus }) => (
  <span className={PAGE_STATUS_TAG[status]}>{PAGE_STATUS_LABELS[status]}</span>
);

export function WebsitePages({ me }: { me: Me }) {
  const [pages, setPages] = useState<PageRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // 🛑 ORDER IS RARE, SO IT IS A MODE, NOT A COLUMN (ruling of 2 Dec): the grips
  // and arrows are drawn only between "Reorder" and "Done". The ordering rules
  // and the keyboard reach are the tree's own and did not change.
  const [reordering, setReordering] = useState(false);
  // Which of the three sections are off the site. Read and written here, with
  // the kill switch below, because the rows' Publish and Unpublish are drawn
  // here too (`visibilityOf`): the tree holds no copy of its own.
  const [offline, setOffline] = useState<AppSectionKey[]>([]);
  // The kill switch, kept apart from `offline` because it is a different
  // decision with a different permission — see the danger zone at the foot.
  // Who the whole site serves (lib/site-offline.ts `SiteMode`): Public,
  // Signed-in only or Unpublished, one control in the danger zone.
  const [siteMode, setSiteMode] = useState<SiteMode | null>(null);
  const siteOff = siteMode === null ? null : siteMode === "offline";
  // The state a change is being confirmed for. Public needs no confirm.
  const [modeConfirm, setModeConfirm] = useState<Exclude<SiteMode, "public"> | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void api<{ offline: AppSectionKey[]; mode: SiteMode }>("GET", "/api/website/sections")
      .then((d) => {
        setOffline(d.offline ?? []);
        setSiteMode(d.mode);
      })
      // Fails OPEN on screen too: if we cannot read it, do not draw a control
      // implying the site is down. The server is the authority and it fails
      // open as well (services/settings.ts).
      .catch(() => setSiteMode("public"));
  }, []);

  const changeSiteMode = async (mode: SiteMode) => {
    setSaving(true);
    try {
      const d = await api<{ mode: SiteMode }>("POST", "/api/website/sections", { mode });
      setSiteMode(d.mode);
      setModeConfirm(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // The navigation tree, as the editor last published it.
  // 🛑 NULL UNTIL IT ARRIVES, AND THE CREATE BUTTON WAITS FOR IT. An empty
  // array would be a tree with no sections in it, and "the first section" is
  // then the TOP MENU, so a fast Create (as `admin-website.spec.ts` types)
  // would put the new page in the site's header. A default computed from an
  // empty list is a choice made before the choices were known.
  const [tree, setTree] = useState<NavTreeEntry[] | null>(null);
  /** The footer, read only for the order of the second list (`utilityRuns`). */
  const [footer, setFooter] = useState<NavTreeEntry[]>([]);

  // `parent` is empty until somebody chooses: the tree arrives after the first
  // render, so a default fixed at mount would be a place chosen before the
  // places were known.
  const [form, setForm] = useState({ heading: "", slug: "", parent: "", addressTouched: false });
  const [busy, setBusy] = useState(false);
  // docs/keyboard.md names ListSearchBar as the house pattern for a list, and
  // this one is fifty rows and growing. Matches the name AND the address,
  // because half the time somebody knows the URL and not the title.
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const headingRef = useRef<HTMLInputElement>(null);
  const newBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    api<{ pages: PageRow[] }>("GET", "/api/website/pages")
      .then((d) => setPages(d.pages))
      .catch((e: Error) => setError(e.message));
  }, []);

  const places = navPlacements(tree ?? []);
  const chosen = form.parent || defaultPlacement(places);
  const place = places.find((p) => p.id === chosen) ?? places[0];
  // The address a person has not overridden. Recomputed as they type the name
  // and as they change where it goes, and left alone the moment they edit it —
  // a field that overwrites what somebody typed is the postcode-lookup bug in
  // another shirt.
  //
  // 🛑 "EDIT" STARTS AT FOCUS, NOT AT THE FIRST KEYSTROKE. The places load after
  // the dialog opens, and until they do the suggestion has no section in front
  // of it; re-rendering it under somebody who has selected it to type over
  // loses the selection and appends their typing to the new value. So the
  // field is theirs from the moment they enter it, and never changes while
  // they are in it.
  const address = form.addressTouched ? form.slug : suggestAddress(place?.path ?? null, form.heading);
  // The one refusal the screen can make before the round trip, and it is worth
  // making: the server's answer empties the box, so somebody typing an address
  // under /journal loses what they typed to find out. The sentence is the
  // service's own (`reservedAddressRefusal`, which `assertSlugFree` throws).
  const clean = address.trim().replace(/^\/+|\/+$/g, "");
  const reserved = clean ? reservedAddressRefusal(clean) : null;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const page = await api<PageRow>("POST", "/api/website/pages", {
        heading: form.heading,
        slug: clean,
        title: form.heading,
        navParent: chosen,
      });
      setCreating(false);
      setForm({ heading: "", slug: "", parent: "", addressTouched: false });
      navigate(`/website/pages/${page.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pageById = useMemo(() => new Map((pages ?? []).map((p) => [p.id, p])), [pages]);
  /** Every word a page answers to, for the search: its heading as well as the
   *  name its row shows, since the menu calls /about "About" and its heading is
   *  a sentence, and somebody typing either means the same row. */
  const nameOf = (p: PageRow): string => p.heading || p.title || nameFromSlug(p.slug);
  /**
   * 🛑 THE NAME A ROW SHOWS, WHICHEVER GROUP IT IS IN: one name per page. The
   * tree calls a page `pageMenuName`, so the groups under it do too, or /donate
   * would be "Support the Society" here beside a Website → Footer that says
   * Donate.
   */
  const rowNameOf = (p: PageRow): string => pageMenuName(p.title, p.heading, p.slug);

  // ── What the tree's rows say about their PAGES ─────────────────────────────
  //
  // The tree holds entries; a status is a fact about a page. The join is here
  // because it needs the page list, the signed-in role (an "Edit in Membership
  // tiers" link a role cannot follow is worse than none) and the generated and
  // coded tables — none of which is the tree's business.
  const statusOf = (entry: NavTreeEntry): ReactNode => {
    if (entry.kind === "heading") return null;
    // A section that is off says so in a page's word, beside the Publish that
    // puts it back.
    const section = navSectionOf(entry);
    if (section && offline.includes(section)) return <StatusTag status="offline" />;
    if (entry.pageId) {
      const page = pageById.get(entry.pageId);
      return page ? <StatusTag status={page.status} /> : null;
    }
    // A code route is on the site whenever the code serves it.
    return entry.slug !== null ? <StatusTag status="published" /> : null;
  };
  /** Where a row is edited: the page's own editor, the section that owns it,
   *  or why nobody can. */
  const editOf = (entry: NavTreeEntry): EditPlace | null => {
    if (entry.kind === "heading" || entry.slug === null) return null;
    if (entry.pageId) {
      const page = pageById.get(entry.pageId);
      return page ? editWhere(page, me) : null;
    }
    return notEditable(entry.slug, me);
  };
  const reloadPages = async () => setPages((await api<{ pages: PageRow[] }>("GET", "/api/website/pages")).pages);

  /** A page's own screen, which its row's name opens. */
  const nameToPage = (page: PageRow | undefined, slug: string): string =>
    page && !isJournalPage(slug) ? `/website/pages/${page.id}` : pageScreenPath(slug);
  const nameToOf = (entry: NavTreeEntry): string | null => {
    if (entry.kind === "heading" || entry.slug === null) return null;
    return nameToPage(entry.pageId ? pageById.get(entry.pageId) : undefined, entry.slug);
  };

  // ── The search ─────────────────────────────────────────────────────────────
  //
  // 🛑 A SET OF IDS FOR THE TREE, NOT A PREDICATE. A row matches if a
  // DESCENDANT matches — "advertising" has to leave About and Publications on
  // screen or the result is a row with no place — so the ancestors are added
  // once here and the tree draws what it is told (`NavTreeHandlers.visible`).
  // A page entry matches on the page's heading as well as on its menu name:
  // the menu calls /about "About" and its heading is a whole sentence, and
  // somebody typing either means the same row.
  const needle = query.trim().toLowerCase();
  const visible = useMemo((): ReadonlySet<string> | null => {
    if (!needle || !tree) return null;
    const hit = new Set<string>();
    for (const e of tree) {
      const page = e.pageId ? pageById.get(e.pageId) : undefined;
      const words = [e.label, e.slug !== null ? `/${e.slug}` : "", page ? nameOf(page) : ""].join(" ").toLowerCase();
      if (words.includes(needle)) hit.add(e.id);
    }
    const byId = new Map(tree.map((e) => [e.id, e]));
    for (const id of [...hit]) {
      let cursor = byId.get(id);
      while (cursor?.parentId) {
        hit.add(cursor.parentId);
        cursor = byId.get(cursor.parentId);
      }
    }
    return hit;
  }, [needle, tree, pageById]);

  // ── The pages the tree does NOT hold ───────────────────────────────────────
  //
  // `groupPagesByTree` files every row under the tree and keeps what is left
  // over: the homepage (the front door, reached by the lockup on every page,
  // and not an orphan), and the orphans — a real page at a real address that
  // no menu links to. The office's own pages among those are "Not in
  // any menu"; the code routes are "Built in code".
  const rows: Row[] = [];
  const matches = (row: Row, also = "") => !needle || `${row.name} /${row.slug} ${also}`.toLowerCase().includes(needle);
  const add = (row: Row, also = "") => {
    if (matches(row, also)) rows.push(row);
  };
  for (const p of pages ?? []) add({ kind: "editable", slug: p.slug, name: rowNameOf(p), status: p.status, id: p.id }, nameOf(p));
  // The app sections get one row each below, not a row for each of their pages.
  for (const slug of DEVELOPER_PAGES) {
    if (inAppSection(slug) || PAGES_LIST_HIDDEN.includes(slug)) continue;
    add({ kind: "developer", slug, name: nameFromSlug(slug) });
  }
  const groups = groupPagesByTree(rows, tree ?? []);
  const home = groups.find((g) => g.key === HOME_GROUP)?.rows.map((r) => r.row) ?? [];
  const left = groups.find((g) => g.key === ORPHAN_GROUP)?.rows.map((r) => r.row) ?? [];
  const inMenu = new Set((tree ?? []).map((e) => e.slug));
  // 🛑 A SECTION IS LISTED ONCE. Find a therapist, Events and the Journal are
  // rows of the menu, where they are published and unpublished; they get a row
  // of their own below only when no menu holds them, so the Journal is never
  // both a menu row and a "built in code" row.
  const sectionRows = APP_SECTIONS_HERE.filter((s) => !inMenu.has(s.path.replace(/^\//, "")))
    .map((s): Row => ({ kind: "developer", slug: s.path.replace(/^\//, ""), name: s.label }))
    .filter((r) => matches(r));
  // The pages no menu holds, in address order: the office's own pages, then the
  // code routes nothing links to, as one run at the foot of the list.
  const unplaced = [...left, ...sectionRows].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  /** Is this row a section that is off the site? */
  const offSection = (slug: string): boolean => APP_SECTIONS_INFO.some((s) => s.path === `/${slug}` && offline.includes(s.key));

  const nothingMatches = needle && tree !== null && pages !== null && visible?.size === 0 && !home.length && !unplaced.length;

  return (
    <ListLayout tools={<WebsiteSidebar />}>
      <div className="flex items-center justify-between border-b border-border px-7 py-5">
        <h1 className="font-serif text-ui-page font-semibold">Pages</h1>
        <span className="flex items-center gap-2">
          <button
            type="button"
            className="btn btn-secondary"
            aria-pressed={reordering}
            disabled={!reordering && needle !== ""}
            onClick={() => setReordering((r) => !r)}
          >
            {reordering ? "Done" : "Reorder"}
          </button>
          {/* 🛑 IT YIELDS TO THE DANGER ZONE. While the site is switched off,
              "Publish the whole site" is further down the same screen, and a
              routine "New page" in the identical marine would say the two were
              equally important. Adding a page to a site nobody can see is not the
              errand. */}
          <button
            ref={newBtnRef}
            type="button"
            className={`btn ${siteOff ? "btn-secondary" : "btn-primary"}`}
            onClick={() => setCreating(true)}
          >
            New page
          </button>
        </span>
      </div>

      <ListSearchBar value={query} onChange={setQuery} label="Search pages" placeholder="Search pages by name or address…" />

      <div className="px-7 py-6">
        <Status message={creating ? null : error} className="text-ui-sm text-bad" />
        {nothingMatches && <p className="mb-6 text-ui-sm text-foreground-subtle">No page matches “{query}”.</p>}

        {/* 🛑 ONE LIST. Home, then the tree (the top menu with the rails nested
            under their sections), then the pages no menu holds. Every write, every
            dialog and the loading line of the tree are the editor's own. */}
        <section className="mb-9" data-pages-list>
          <Headings slim reorder={reordering} />
          {pages !== null && tree !== null && home.length > 0 && <PageRows rows={home} me={me} nameToOf={nameToPage} pageById={pageById} reorder={reordering} />}

          <WebsiteNavEditor
            visible={visible}
            statusOf={statusOf}
            nameToOf={nameToOf}
            editOf={editOf}
            reordering={reordering}
            onTree={(next, nextFooter) => {
              // A move can change pages' ADDRESSES (lib/page-address.ts), and the list
              // below and the search read them from the page list. The first tree is the
              // screen loading, which has its own read.
              if (tree !== null) void reloadPages().catch(() => undefined);
              setTree(next);
              setFooter(nextFooter);
            }}
          />

          {/* 🛑 THE ORPHAN DETECTOR, kept: a page here is a real page at a real
              address the top menu does not link to. The header and the footer may
              (Search, Membership, Donate, Contact, Privacy, Terms), and they come
              first, in the site's order; "Other pages" is what nothing links to.
              "Add to menu…" is the way out, the tree's own place picker asked of a
              page with no row; only for a page on the site, because the tree cannot
              hold a draft. Not for Privacy and Terms: they are footer-only, and
              adding one under a section would move its address, which the footer
              and the join wizard find it by (`assertAddressesFree`). The same
              Publish and Unpublish as every row, except those two. */}
          {pages !== null && tree !== null && unplaced.length > 0 && (
            <h2 className={`${GROUP_HEADING} mt-9 border-b border-border pb-2`} data-utility-list>
              {UTILITY_GROUP}
            </h2>
          )}
          {pages !== null &&
            tree !== null &&
            utilityRuns(unplaced, footer).map((run) => (
              <div key={run.place} data-utility-place={run.place}>
                <h3 className={`${lbl} mt-5 border-b border-border pb-2`}>{run.place}</h3>
                <PageRows rows={run.rows} me={me} offSection={offSection} nameToOf={nameToPage} pageById={pageById} reorder={reordering} />
              </div>
            ))}
        </section>

        {/* 🛑 THE DANGER ZONE, and the separation is the design. Everything
            above this line changes a page or a section; this takes the
            Society's entire public presence down. It is at the very bottom,
            boxed, in coral, behind its own heading, so that nobody arrives at
            it — you have to have gone looking.

            Superadmin only, and the server enforces that (services/settings.ts)
            rather than trusting this to hide it. A website_editor's job is the
            Society's copy, not deciding the site should stop existing.

            Shown only once `siteOff` has loaded: a control whose label depends
            on state it does not have yet would offer "Unpublish the whole site"
            for a moment on a site that is already off. */}
        {!needle && holdsRole(me.roles, "superadmin") && siteOff !== null && (
          <div className={`max-w-2xl rounded border p-4 ${siteMode !== "public" ? "border-bad bg-bad-wash" : "border-border"}`} data-site-mode={siteMode}>
            <h2 className="font-serif text-ui-lg font-semibold text-bad">Danger zone</h2>
            {/* 🛑 THE HEADING AND ONE CONTROL, NOTHING ELSE. A sentence under a
                control is the copy rule broken. What each state does is the
                confirm dialog's to say; that the site is not public is the coral
                box and the checked state.

                Three states, one control: Public, Signed-in only, Unpublished.
                Public needs no confirm; the other two ask in their own words,
                and the radios stay where they were until the yes. */}
            <div className="mt-3">
              <ChoiceField<SiteMode>
                label="Who can see the site"
                name="site-mode"
                value={siteMode ?? "public"}
                options={SITE_MODES.map((m) => ({ value: m, label: SITE_MODE_LABEL[m] }))}
                onChange={(m) => {
                  if (saving || m === siteMode) return;
                  if (m === "public") void changeSiteMode(m);
                  else setModeConfirm(m);
                }}
              />
            </div>
          </div>
        )}
      </div>

      <Dialog
        open={modeConfirm !== null}
        onClose={() => setModeConfirm(null)}
        title={modeConfirm === "signed_in_only" ? `${SITE_SIGNED_IN_ONLY_LABEL}?` : `${SITE_UNPUBLISH_LABEL}?`}
        size="confirm"
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" disabled={saving} onClick={() => modeConfirm && void changeSiteMode(modeConfirm)}>
              {modeConfirm === "signed_in_only" ? SITE_SIGNED_IN_ONLY_LABEL : saving ? "Unpublishing…" : SITE_UNPUBLISH_LABEL}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setModeConfirm(null)}>
              {siteMode === "public" ? "Keep the site public" : "Keep it as it is"}
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-ui-sm">
          <span className={lbl}>What this does</span>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-foreground">
            {(modeConfirm === "signed_in_only" ? SITE_SIGNED_IN_ONLY_CONSEQUENCE : SITE_OFFLINE_CONSEQUENCE).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      </Dialog>
      <Dialog
        open={creating}
        onClose={() => setCreating(false)}
        title="New page"
        size="confirm"
        initialFocusRef={headingRef}
        returnFocusRef={newBtnRef}
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || tree === null || !form.heading.trim() || !clean || !!reserved}
              onClick={create}
            >
              Create
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setCreating(false)}>
              Don’t create it
            </button>
          </>
        }
      >
        {/* Inside the dialog, not on the page behind the modal scrim, where a
            rejected address (reserved, malformed, taken) would look like a
            dead Create button. */}
        <Status
          message={creating ? (reserved ?? error) : null}
          className="text-ui-sm text-bad"
        />
        <label className="flex flex-col gap-1">
          <span className={lbl}>Page name</span>
          <input ref={headingRef} className={inputCls} value={form.heading} onChange={(e) => setForm((f) => ({ ...f, heading: e.target.value }))} />
        </label>
        {/* 🛑 WHERE IT GOES IS A QUESTION, NOT A GUESS. A bare address lands
            wherever that puts it, which in practice means an ORPHAN: a real
            page at a real URL that nothing on the site links to, and that
            nobody would find.

            🛑 AND THE CHOICES ARE THE TREE'S: a page can be created anywhere
            the tree can hold one (docs/site-navigation.md, decision 5), and
            the entry it creates is real: the page is in the navigation the
            office sees and in none the visitor sees, until somebody presses
            Publish.

            "Other pages" is one of the answers, for a page only the footer
            links to: chosen, and listed under that heading, which is not the
            orphan nobody knew about. */}
        <label className="mt-3 flex flex-col gap-1">
          <span className={lbl}>Where it goes</span>
          <select className={inputCls} value={chosen} onChange={(e) => setForm((f) => ({ ...f, parent: e.target.value }))}>
            {places.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {/* THE WHOLE ADDRESS, suggested from the place by the rule Move to…
            follows (lib/page-address.ts: an address follows where the page
            sits), and still editable here. */}
        <label className="mt-3 flex flex-col gap-1">
          <span className={lbl}>Web address</span>
          <div className="flex items-center gap-1">
            <span className="mono text-ui-xs text-foreground-subtle">{ORG_DOMAIN}/</span>
            <input
              className={`${inputCls} flex-1`}
              value={address}
              onFocus={() => setForm((f) => (f.addressTouched ? f : { ...f, slug: address, addressTouched: true }))}
              onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value, addressTouched: true }))}
              placeholder="about/what-we-fund"
            />
          </div>
        </label>
      </Dialog>
    </ListLayout>
  );
}

/**
 * Rows for pages the tree does not hold (the homepage, the pages in no menu, the
 * code routes), drawn on the tree's own grid (`PlainRow`) so the columns line up
 * with the rows above. Not drawn at all when there is nothing in it.
 */
function PageRows({
  rows,
  me,
  offSection,
  nameToOf,
  pageById,
  reorder,
}: {
  rows: readonly Row[];
  me: Me;
  offSection?: (slug: string) => boolean;
  nameToOf: (page: PageRow | undefined, slug: string) => string;
  pageById: ReadonlyMap<string, PageRow>;
  reorder: boolean;
}) {
  if (!rows.length) return null;
  return (
    <ul className="m-0 list-none p-0">
      {rows.map((row) => (
        <PlainRow
          key={row.slug}
          fold="leaf"
          name={row.name}
          slug={row.slug}
          openHref={null}
          slim
          reorder={reorder}
          nameTo={nameToOf(row.kind === "editable" ? pageById.get(row.id) : undefined, row.slug)}
          status={
            row.kind === "editable" ? (
              <StatusTag status={row.status} />
            ) : (
              <StatusTag status={offSection?.(row.slug) ? "offline" : "published"} />
            )
          }
          edit={row.kind === "editable" ? editWhere({ id: row.id, slug: row.slug }, me) : notEditable(row.slug, me)}
          attrs={{ "data-page-row": row.slug }}
        />
      ))}
    </ul>
  );
}

/**
 * Where a page the office edits is edited. The journal's own pages are
 * edited under Journal by journal admins, not under Website (ruling of 27 Nov), and
 * the service refuses a Website editor's change to one (services/site-pages.ts
 * `assertPageAccess`): a role without Journal is told where, with nowhere to go.
 */
export function editWhere(page: { id: string; slug: string }, me: Me): EditPlace {
  if (isJournalPage(page.slug)) return { label: "Edit in Journal", to: roleCan(me.roles, "journal", "write") ? `/journal/pages/${page.id}` : null, here: false };
  return { label: "Edit here", to: `/website/pages/${page.id}`, here: true };
}

/**
 * What a page that is not editable HERE actually is: edited somewhere else in
 * Harbour, generated from other content, or built in code. A role that cannot
 * reach the section that edits it is told where, without a link it would
 * bounce off.
 */
export function notEditable(slug: string, me: Me): EditPlace {
  const owner = EDITED_ELSEWHERE[slug];
  if (owner) return { label: `Edit in ${owner.label}`, to: roleCan(me.roles, owner.section, "read") ? owner.to : null, here: false };
  if (GENERATED_PAGES[slug]) return { label: "Generated", to: null, here: false };
  return { label: "Built in code", to: null, here: false };
}
