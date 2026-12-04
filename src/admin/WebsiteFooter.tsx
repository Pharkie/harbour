import { useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { ListLayout } from "./ListLayout";
import { ReorderableList } from "./ReorderableList";
import { Status } from "./Status";
import { TypeAhead } from "./TypeAhead";
import { WebsiteSidebar } from "./WebsiteNav";
import { api } from "./apiFetch";
import { inputCls } from "./field-styles";
import { PAGE_STATUS_LABELS, PAGE_STATUS_TAG } from "../lib/site-blocks";
import { type NavTarget, type NavTreeEntry } from "../lib/site-nav";
import { pathIsOffline, type AppSectionKey } from "../lib/site-sections";

// Website → Footer. The footer's links, in the order the site draws them.
//
// 🛑 ITS OWN SCREEN, AND LINKS ONLY: page editing belongs in one place, on
// Website → Pages. Add a link, take one out, put them in order; nothing here
// publishes, edits or moves a page, and taking a link out leaves its page
// exactly as it was.
//
// 🛑 THE PHONE FOOTER IS NOT HERE, AND NOT BECAUSE IT IS HIDDEN. A phone draws
// this same list, in two columns (Footer.astro). There is nothing to set for a
// phone.
//
// Writes go through the navigation tree's own endpoints — the footer is the
// tree's `footer` root, one level deep — so this screen adds no API and no rule:
// the service refuses what it always refused (Privacy and Terms out of the
// footer, a link twice), and says so.

/** One of the footer's links, as this screen draws it. */
type FooterLink = NavTreeEntry & { root: "footer" };

const isFooterLink = (e: NavTreeEntry): e is FooterLink => e.root === "footer" && e.parentId === null && e.kind !== "heading";
const targetKey = (t: { pageId: string | null; slug: string | null }): string => t.pageId ?? `/${t.slug ?? ""}`;

/**
 * A card below `lg`, a row above it, one set of cells: grip · name and address
 * · a state · the arrows · the one act.
 *
 * 🛑 FIXED TRACKS BUT THE NAME. The last is "Remove from footer" or "Always in
 * the footer", whichever the row has, and a track sized to one of them would
 * leave the other's arrows out of line. 12rem holds the button on one line:
 * Source Sans 600 at 14px, with its padding, fits it with room to spare.
 */
const GRID = "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 lg:grid-cols-[auto_minmax(0,1fr)_7rem_3.5rem_12rem] lg:items-center lg:gap-x-3";
const CELL = {
  grip: "col-start-1 row-start-1 flex items-center lg:col-start-auto lg:row-start-auto",
  name: "col-start-2 row-start-1 min-w-0 lg:col-start-auto lg:row-start-auto",
  state: "col-start-3 row-start-1 flex justify-end text-ui-xs lg:col-start-auto lg:row-start-auto lg:justify-start lg:text-ui-sm",
  controls: "col-start-2 row-start-2 flex flex-wrap items-center gap-x-1 gap-y-1 pt-2 lg:contents",
  order: "flex items-center",
  act: "flex items-center lg:justify-end",
};

export function WebsiteFooter() {
  const [tree, setTree] = useState<NavTreeEntry[] | null>(null);
  const [targets, setTargets] = useState<NavTarget[]>([]);
  const [offline, setOffline] = useState<AppSectionKey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  /**
   * Where focus goes once a removal has landed.
   *
   * 🛑 "REMOVE FROM FOOTER" UNMOUNTS ITSELF, which is the bug class
   * docs/keyboard.md names: the row goes, the button with it, and focus drops
   * to `<body>`. So it moves to the same act on the link that took the row's
   * place, and to "Add link…" when there is none.
   */
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  /** One request at a time: each answer is the whole tree, and two in flight
   *  would let the slower overwrite the newer. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const load = async () => {
    try {
      const [nav, sections] = await Promise.all([
        api<{ targets: NavTarget[]; tree: NavTreeEntry[] }>("GET", "/api/website/nav"),
        api<{ offline: AppSectionKey[] }>("GET", "/api/website/sections"),
      ]);
      setTargets(nav.targets);
      setTree(nav.tree ?? []);
      setOffline(sections.offline ?? []);
    } catch (e) {
      setError((e as Error).message);
      setTree([]);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const write = (send: () => Promise<{ tree: NavTreeEntry[] }>): Promise<void> => {
    const done = queue.current.then(async () => {
      setError(null);
      try {
        setTree((await send()).tree);
      } catch (e) {
        setError((e as Error).message);
        await load();
      }
    });
    queue.current = done.catch(() => undefined);
    return done;
  };

  const links = (tree ?? []).filter(isFooterLink).sort((a, b) => a.position - b.position);

  useEffect(() => {
    if (focusAfter === null) return;
    const next = focusAfter ? document.querySelector<HTMLElement>(`[data-footer-remove="${focusAfter}"]`) : null;
    (next ?? addRef.current)?.focus();
    setFocusAfter(null);
    // Once the tree the removal answered with is on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree]);

  const remove = (link: FooterLink) => {
    const at = links.findIndex((l) => l.id === link.id);
    const after = links[at + 1] ?? links[at - 1];
    // The neighbour may be Privacy or Terms, which have no button to land on;
    // the effect falls through to "Add link…" for those.
    setFocusAfter(after && !after.required ? after.id : "");
    void write(() => api<{ tree: NavTreeEntry[] }>("DELETE", `/api/website/nav-entries/${link.id}`));
  };

  const inFooter = new Set(links.map(targetKey));
  const options = targets
    .filter((t) => !inFooter.has(targetKey(t)))
    .map((t) => ({ id: targetKey(t), label: t.name, sub: `/${t.slug}` }));

  /** Is the link drawn? A page that is not published, or a part of the site
   *  that is switched off, is dropped from the footer by the site itself
   *  (`chromeLinkIsLive`), so the list says so rather than showing a link the
   *  footer does not have. */
  const unpublished = (link: FooterLink): boolean =>
    (link.pageId !== null && !link.published) || (link.slug !== null && pathIsOffline(link.slug, offline));

  return (
    <ListLayout tools={<WebsiteSidebar />}>
      <div className="flex items-center justify-between border-b border-border px-7 py-5">
        <h1 className="font-serif text-ui-page font-semibold">Footer</h1>
        <button ref={addRef} type="button" className="btn btn-primary" onClick={() => setAdding(true)} disabled={tree === null}>
          Add link…
        </button>
      </div>

      <div className="px-7 py-6">
        <Status message={error} className="mb-4 text-ui-sm text-bad" />
        {tree === null ? (
          <p className="text-ui-sm text-foreground-subtle">Loading…</p>
        ) : (
          <ul className="m-0 max-w-4xl list-none p-0">
            <ReorderableList
              items={links}
              keyOf={(l) => l.id}
              nameOf={(l) => l.label}
              onReorder={(next) =>
                write(() => api<{ tree: NavTreeEntry[] }>("PUT", "/api/website/nav-entries", { root: "footer", parentId: null, ids: next.map((l) => l.id) }))
              }
              rowAs="li"
              rowClassName="border-b border-border py-2 last:border-b-0"
              rowAttrs={(l) => ({ "data-footer-link": l.slug ?? "" })}
            >
              {(link, controls) => (
                <div className={GRID}>
                  <span className={CELL.grip}>{controls.grip}</span>
                  <span className={CELL.name}>
                    <span className="block truncate text-ui-sm text-foreground">{link.label}</span>
                    {link.slug !== null && <span className="mono block truncate text-ui-xs text-foreground-subtle">/{link.slug}</span>}
                  </span>
                  <span className={CELL.state}>
                    {unpublished(link) && <span className={PAGE_STATUS_TAG.offline}>{PAGE_STATUS_LABELS.offline}</span>}
                  </span>
                  <span className={CELL.controls}>
                    <span className={CELL.order}>{controls.arrows}</span>
                    <span className={CELL.act}>
                      {/* 🛑 PRIVACY AND TERMS STAY: footer-only is a promise about
                          reachability, and the service refuses their removal. An absent
                          button with nothing saying why reads as a bug; a button that exists
                          to be refused is a click spent finding out. */}
                      {link.required ? (
                        <span className="inline-flex min-h-11 items-center text-ui-xs text-foreground-subtle pointer-fine:inline pointer-fine:min-h-auto">Always in the footer</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          aria-label={`Remove ${link.label} from the footer`}
                          data-footer-remove={link.id}
                          onClick={() => remove(link)}
                        >
                          Remove from footer
                        </button>
                      )}
                    </span>
                  </span>
                </div>
              )}
            </ReorderableList>
          </ul>
        )}
      </div>

      {/* A TYPEAHEAD IN A DIALOG, the way "Add to menu…" asks on Pages: every
          published page and every part of the site built in code, wherever it
          sits in the menus or none, less what the footer already links to. */}
      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add a link to the footer"
        size="confirm"
        returnFocusRef={addRef}
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => setAdding(false)}>
            Don’t add one
          </button>
        }
      >
        {adding && (
          <TypeAhead
            items={options}
            onPick={(item) => {
              const target = targets.find((t) => targetKey(t) === item.id);
              setAdding(false);
              if (!target) return;
              void write(() =>
                api<{ tree: NavTreeEntry[] }>("POST", "/api/website/nav-entries", {
                  root: "footer",
                  parentId: null,
                  pageId: target.pageId,
                  slug: target.pageId ? null : target.slug,
                }),
              );
            }}
            minChars={0}
            suggestOnEmpty={8}
            focusOnMount
            placeholder="A page or section…"
            ariaLabel="The page to link to from the footer"
            inputClassName={`${inputCls} w-full`}
            // A width, not `w-full`: the list portals out of the dialog and
            // `w-full` would measure the admin root.
            menuClassName="max-h-[280px] w-[420px] max-w-[calc(100vw-3rem)]"
          />
        )}
      </Dialog>
    </ListLayout>
  );
}
