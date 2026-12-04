import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { Status } from "./Status";
import { TypeAhead } from "./TypeAhead";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import { NAV_MAX_ITEMS, NAV_CODED_ROUTES, isRequiredFooterPage, navRootLabel, type NavTreeEntry } from "../lib/site-nav";
import { UTILITY_GROUP, utilityRuns } from "../lib/site-page-tree";
import { addressAt, placesFor } from "./WebsiteMenu";

/**
 * "Where it sits": the page's place in the site's navigation, and the one
 * control that changes it. The row's old "Move to…" and "Add to menu…" are this,
 * on the page's own screen (the editor, or the small screen of a page edited
 * elsewhere): the same places (`placesFor`), the same address it would get
 * (`addressAt`) and the same writes, so the rules did not change when the
 * control moved.
 *
 * 🛑 IT READS THE TREE ITSELF, because a page's own screen has no tree. One read
 * on arrival and one after each change; the Pages list reads its own again on
 * return.
 *
 * 🛑 ABSENT WHERE THE ROW'S MENU HAD NOTHING TO OFFER (a control that opens onto
 * nothing is a dead one): a page with children has nowhere that is not inside
 * itself, a draft cannot be put in a menu, Privacy and Terms are footer-only, and
 * a code route the menu cannot hold has no row to put. The line itself stays.
 */
export function PageSits({
  pageId,
  slug,
  label,
  onSite,
  onChanged,
}: {
  pageId: string | null;
  slug: string;
  label: string;
  /** Whether the page is on the site: the tree cannot hold a draft. */
  onSite: boolean;
  /** Called after a change has been saved, so a screen showing the page's
   *  address can read it again (a move can change it). */
  onChanged?: () => void;
}) {
  const [all, setAll] = useState<NavTreeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [detaching, setDetaching] = useState<NavTreeEntry | null>(null);
  const changeRef = useRef<HTMLButtonElement>(null);

  const load = async () => {
    try {
      const d = await api<{ tree: NavTreeEntry[] }>("GET", "/api/website/nav");
      setAll(d.tree ?? []);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, [pageId, slug]);

  if (all === null) return <Status message={error} className="text-ui-sm text-bad" />;

  const menu = all.filter((e) => e.root === "menu");
  const footer = all.filter((e) => e.root === "footer");
  const mine = (e: NavTreeEntry) => (pageId ? e.pageId === pageId : e.pageId === null && e.slug === slug);
  // The first row that is this page's: a page the menu links from two places
  // sits where its first link is, as its row in the list does.
  const entry = menu.find(mine) ?? null;
  const full = menu.filter((e) => e.parentId === null).length >= NAV_MAX_ITEMS;

  // Where it sits, in words: its parents' names, "Top menu" for the top level,
  // or the part of the site's chrome that carries it.
  const parentNames = (e: NavTreeEntry): string[] => {
    const names: string[] = [];
    let cursor = e.parentId ? menu.find((m) => m.id === e.parentId) : undefined;
    while (cursor && names.length < 6) {
      names.unshift(cursor.label);
      cursor = cursor.parentId ? menu.find((m) => m.id === cursor!.parentId) : undefined;
    }
    return names;
  };
  const chrome = utilityRuns([{ slug }], footer)[0]?.place ?? "Other pages";
  const where = entry ? (entry.parentId ? parentNames(entry).join(" › ") : navRootLabel("menu")) : chrome;

  const canChange = entry
    ? placesFor(menu, entry, full).length > 0
    : onSite && !isRequiredFooterPage(slug) && (pageId !== null || NAV_CODED_ROUTES.includes(slug)) && placesFor(menu, null, full).length > 0;

  const places = placesFor(menu, entry, full);
  const placeId = (p: { root: string; parentId: string | null; detach?: true }) => (p.detach ? "none" : `${p.root}:${p.parentId ?? ""}`);

  const save = async (send: () => Promise<unknown>) => {
    setError(null);
    try {
      await send();
      await load();
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
      await load();
    }
  };

  const pick = (id: string) => {
    const place = places.find((p) => placeId(p) === id);
    setPicking(false);
    if (!place) return;
    // 🛑 NOWHERE ASKS FIRST, ONE TICK LATER: the picker closes and the confirm
    // opens in one commit, and `Dialog` focuses itself in a layout effect while
    // it returns focus to its opener in a passive cleanup, so without the tick
    // focus goes straight back to Change behind the confirm.
    if (place.detach) {
      if (entry) setTimeout(() => setDetaching(entry), 0);
      return;
    }
    // `keepalive`: the next click may be a navigation, which would cancel an
    // ordinary fetch and throw away a moved address and its redirect (#705).
    void save(() =>
      entry
        ? api("PATCH", "/api/website/nav-entries", { id: entry.id, root: place.root, parentId: place.parentId }, { keepalive: true })
        : api("POST", "/api/website/nav-entries", { root: place.root, parentId: place.parentId, pageId, slug: pageId ? null : slug }, { keepalive: true }),
    );
  };

  const detachingFrom = detaching ? (detaching.parentId ? menu.find((e) => e.id === detaching.parentId)?.label : null) ?? "the top menu" : null;
  const lastPlace = !!detaching && !menu.some((e) => e.id !== detaching.id && mine(e));

  return (
    <div className="flex flex-col gap-1" data-page-sits>
      <span className={lbl}>Where it sits</span>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm text-foreground">{where}</span>
        {canChange && (
          <button
            ref={changeRef}
            type="button"
            className="inline-flex min-h-11 items-center text-ui-xs text-primary hover:underline pointer-fine:min-h-0"
            aria-label={`Change where ${label} sits`}
            onClick={() => setPicking(true)}
          >
            Change
          </button>
        )}
      </div>
      <Status message={error} className="text-ui-sm text-bad" />

      <Dialog
        open={picking}
        onClose={() => setPicking(false)}
        title={`Move “${label}” to…`}
        size="confirm"
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => setPicking(false)}>
            {entry ? "Leave it where it is" : "Don’t add it"}
          </button>
        }
      >
        {full && !(entry && entry.parentId === null) && <p className="mb-3 text-ui-sm text-foreground-subtle">The top menu is full at {NAV_MAX_ITEMS}. Take one out to add another.</p>}
        <TypeAhead
          items={places.map((p) => ({ id: placeId(p), label: p.label, sub: addressAt(menu, { id: entry?.id ?? null, pageId, slug }, p) }))}
          onPick={(item) => pick(item.id)}
          minChars={0}
          suggestOnEmpty={8}
          focusOnMount
          placeholder={entry ? "A section, a group, or nowhere…" : "A section or a group…"}
          ariaLabel={`Where to move ${label}`}
          inputClassName={`${inputCls} w-full`}
          menuClassName="max-h-[280px] w-[420px] max-w-[calc(100vw-3rem)]"
        />
      </Dialog>

      {/* 🛑 TAKING A PAGE OUT OF A MENU IS A MOVE TO NOWHERE, and the one
          destination that asks first. It names what it costs, and that the page
          itself stays on the site. */}
      <Dialog
        open={detaching !== null}
        onClose={() => setDetaching(null)}
        title={detaching ? `Take “${detaching.label}” out of the navigation?` : ""}
        size="confirm"
        actions={
          <>
            <button
              type="button"
              className="btn btn-destructive-solid"
              onClick={() => {
                const e = detaching;
                setDetaching(null);
                if (e) void save(() => api("DELETE", `/api/website/nav-entries/${e.id}`));
              }}
            >
              Take it out
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setDetaching(null)}>
              Leave it in
            </button>
          </>
        }
      >
        {detaching && (
          <ul className="flex list-disc flex-col gap-1 pl-5 text-ui-sm text-foreground">
            <li>
              {detaching.root === "menu" && detaching.parentId === null
                ? `${detaching.label} leaves the top menu, so nothing links to it from the header.`
                : `${detaching.label} comes out of ${detachingFrom}.`}
            </li>
            {detaching.slug !== null && (
              <li>
                The page stays on the site at <span className="mono">/{detaching.slug}</span>, and anything linking to it goes on working.
              </li>
            )}
            {lastPlace && <li>It moves down to “{UTILITY_GROUP}”, where Change puts it back.</li>}
          </ul>
        )}
      </Dialog>
    </div>
  );
}
