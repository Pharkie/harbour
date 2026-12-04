import { useEffect, useRef, useState, type ReactNode } from "react";

import { Status } from "./Status";
import { api } from "./apiFetch";
import { NAV_DEPTH_MAX, navEntryHolds, navRootLabel, navTrail, type NavTreeEntry } from "../lib/site-nav";
import { ORPHAN_GROUP } from "../lib/site-page-tree";
import { planAddresses } from "../lib/page-address";
import { WebsiteNavTree, descendantsOf, type EditPlace } from "./WebsiteNavTree";

// The navigation editor: the menu across the top of the public site, with both
// section rails nested under the items that own them. Where a row's page sits is changed on the page's own
// screen (`PageSits`); this tree reorders.
//
// 🛑 NOT THE FOOTER. The footer is a list of links on its own screen
// (`WebsiteFooter.tsx`), and this editor keeps the `menu` root and nothing
// else — see `publish`.
//
// 🛑 NOT A SCREEN OF ITS OWN: it is the middle of `WebsitePages`, because
// ordering a page and opening it are one interface. It keeps the tree, the
// writes and every dialog, and the screen around it adds the search, New page,
// the pages the tree does not hold, and the danger zone. Kept as its own file
// rather than folded in, because what it owns — a queue, a settle window, two
// dialogs — is the navigation's business and not the list's.
//
// 🛑 "IN THE MENU" AND "ON THE SITE" LIVE TOGETHER BECAUSE THEY ARE ONE
// DECISION TO THE PERSON MAKING IT: the screen that looks like the place to
// stop showing a section has to be the place that can.
//
// 🛑 AND THEY ARE STILL TWO CONTROLS, NOT ONE. "In the menu" and "on the site"
// are genuinely different: UKCP registration is on the site deliberately and
// deliberately out of the menu. A single switch doing both would make that
// inexpressible.
//
// 🛑 NO SAVE BUTTON, ANYWHERE. A screen where a drag below the fold takes
// effect and a drag above it waits for a button would be two save models in
// one list. Every act is its own request.

/**
 * Where a "Move to…" would put something: a root's own level, an entry, or
 * NOWHERE.
 *
 * 🛑 "NOT IN ANY MENU" IS A DESTINATION. Taking a row out of a menu is a move
 * to nowhere rather than a hide, so "Hide", "Show", "Remove from menu" and
 * "Put back in the menu" are all this one picker — and the page lands in the
 * group of that name at the foot of the screen, with "Add to menu…" beside it.
 */
type Place = { root: "menu" | "footer"; parentId: string | null; label: string; detach?: true };

const placeId = (p: { root: string; parentId: string | null; detach?: true }): string =>
  p.detach ? "none" : `${p.root}:${p.parentId ?? ""}`;

/** How many levels an entry occupies including itself — 1 for a leaf. */
function heightOf(tree: readonly NavTreeEntry[], id: string): number {
  const kids = tree.filter((e) => e.parentId === id);
  return kids.length ? 1 + Math.max(...kids.map((k) => heightOf(tree, k.id))) : 1;
}

function depthOf(tree: readonly NavTreeEntry[], entry: NavTreeEntry): number {
  let depth = 1;
  let cursor: NavTreeEntry | undefined = entry;
  while (cursor?.parentId) {
    cursor = tree.find((e) => e.id === cursor!.parentId);
    depth += 1;
  }
  return depth;
}

/** "Top menu → About → Governance", so a place in a list of thirty is the place
 *  somebody means rather than a word that appears three times.
 *
 *  🛑 IN THE LIB, NOT HERE. The page editor names the same places when it says
 *  what the site's navigation loses if a page goes (`pageNavPlacements`), and two
 *  screens spelling one place differently is worse than either spelling. */
const trailOf = navTrail;

/**
 * Everywhere this entry could go: the two roots' own levels and every entry
 * that could hold it.
 *
 * 🛑 THE LIST IS FILTERED, NOT THE ANSWER REFUSED AFTERWARDS. Offering
 * somewhere the service will reject — inside itself, or a depth the rail cannot
 * draw — is a picker that wastes the click. The service holds the same rules
 * anyway, because a picker is not a guard.
 *
 * 🛑 `entry` IS NULL FOR A PAGE THAT IS IN NO MENU AT ALL. "Add to menu…" on the
 * merged screen asks the same question "Move to…" asks, of a page with no row in
 * the tree to move — so there is nothing to exclude, nothing it is already
 * inside, and it occupies one level wherever it lands. One function, because two
 * would be two lists of places that could disagree about the same tree.
 */
export function placesFor(tree: readonly NavTreeEntry[], entry: NavTreeEntry | null, menuFull = false): Place[] {
  const inside = entry ? new Set([entry.id, ...descendantsOf(tree, entry.id).map((e) => e.id)]) : new Set<string>();
  const height = entry ? heightOf(tree, entry.id) : 1;
  const here = entry ? placeId({ root: entry.root, parentId: entry.parentId }) : null;

  const places: Place[] = [
    // 🛑 THE CAP IS ENFORCED IN THE PICKER, not refused after the click. The top
    // menu holds seven; a full one is not a place, and an option that exists to be
    // rejected is a click somebody spends to find out. An entry already AT menu
    // level is excluded by `here` below, so this never hides the place a row is
    // sitting in.
    ...(menuFull ? [] : [{ root: "menu" as const, parentId: null, label: navRootLabel("menu") }]),
    // 🛑 NOT THE FOOTER. The footer is a list of links kept on Website → Footer,
    // so putting a page in it is "Add link…" there and never a move.
    //
    // 🛑 WITH THE TOP MENU, NOT AT THE END OF FIFTY PLACES. The picker suggests
    // the first eight before anybody types, and a destination ranked
    // fifty-second is one you have to know the name of to find — which is not a
    // destination, it is a secret. The answers to "where does this live" sit
    // together; the specific places follow.
    //
    // Only where taking it out is an act rather than a refusal: a row with
    // anything under it would orphan its children, and a heading has no page to
    // take anywhere. The service holds both rules; offering them here would
    // waste the click.
    //
    // 🛑 A REQUIRED PAGE IS NOT AN EXCEPTION. This tree holds the menu only, so
    // taking Privacy out of a menu leaves its footer link exactly where it is.
    ...(entry !== null && entry.kind !== "heading" && !tree.some((e) => e.parentId === entry.id)
      ? [{ root: entry.root, parentId: null, label: ORPHAN_GROUP, detach: true as const }]
      : []),
  ];
  // 🛑 SHALLOWEST FIRST. The picker ranks by how well a place matches what was
  // typed, and every trail under the Journal contains the word "Journal" — so
  // "Top menu → Journal", the section somebody typing it almost always means,
  // would come seventh out of eight. Offering them in tree order puts the
  // section above the rows inside it.
  const byDepth = [...tree].sort((a, b) => depthOf(tree, a) - depthOf(tree, b) || a.position - b.position);
  for (const e of byDepth) {
    if (inside.has(e.id)) continue;
    // "Read the journal", "All issues": links to the code's pages, not places.
    if (!navEntryHolds(e)) continue;
    if (depthOf(tree, e) + 1 + height - 1 > NAV_DEPTH_MAX) continue;
    places.push({ root: e.root, parentId: e.id, label: trailOf(tree, e) });
  }
  return places.filter((p) => placeId(p) !== here && !(p.parentId === null && entry?.kind === "heading" && p.root === "menu" && !p.detach));
}

/**
 * The address a page will have at a place: the address itself, shown under the
 * place in the picker (a page's address follows where it sits, so where it
 * goes and where it lives are one choice).
 *
 * The rule is `planAddresses`, the same call the service makes, so the address
 * offered is the address the move writes. Null for a code route, whose address
 * never moves.
 */
export function addressAt(tree: readonly NavTreeEntry[], row: { id: string | null; pageId: string | null; slug: string | null }, place: Place): string | null {
  if (!row.pageId || row.slug === null) return null;
  if (place.detach || place.root !== "menu") return `/${row.slug}`;
  const nodes = row.id ? tree : [...tree, { id: "new", root: "menu", parentId: null, kind: "page", pageId: row.pageId, slug: row.slug }];
  const change = planAddresses(
    nodes.map((e) => ({ id: e.id, parentId: e.parentId, kind: e.kind, pageId: e.pageId, slug: e.slug })),
    row.id ?? "new",
    place.parentId,
  ).find((c) => c.pageId === row.pageId);
  return `/${change?.to ?? row.slug}`;
}

/** A page the screen wants put INTO the tree — "Add to menu…" on a row the
 *  tree does not hold. Named the way the Move dialog names a row. `pageId` is
 *  null for a code route, which the tree stores by address. */
export type NavAttach = { pageId: string | null; slug: string; label: string };

export function WebsiteNavEditor({
  visible,
  statusOf,
  nameToOf,
  editOf,
  reordering,
  onTree,
}: {
  /** The search's answer, or null when nobody is searching. Passed straight to
   *  the tree — see `NavTreeHandlers.visible`. */
  visible: ReadonlySet<string> | null;
  statusOf: (entry: NavTreeEntry) => ReactNode;
  /** Where a row's name goes: the page's own screen (`NavTreeHandlers.nameToOf`). */
  nameToOf: (entry: NavTreeEntry) => string | null;
  /** Where a row is edited (`NavTreeHandlers.editOf`). */
  editOf: (entry: NavTreeEntry) => EditPlace | null;
  /** Reorder mode (`NavTreeHandlers.reordering`). */
  reordering: boolean;
  /**
   * The tree, every time it changes.
   *
   * 🛑 ONE FETCH, NOT TWO. The screen needs the same tree for three things of
   * its own — where a new page may go, which pages are in no menu at all, and
   * what the search matches — and two copies of one tree disagree the moment
   * anything here is saved. This is called from the same handlers that call
   * `setTree`, so both states settle in one render.
   */
  onTree: (tree: NavTreeEntry[], footer: NavTreeEntry[]) => void;
}) {
  const [tree, setTree] = useState<NavTreeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * One request at a time, IN A QUEUE.
   *
   * 🛑 NOT "DROP IT IF ONE IS IN FLIGHT". Every control on this screen saves
   * itself, and a person moves a row and then types in it in less time than a
   * round trip, so dropping would throw the second act away silently.
   *
   * They cannot simply overlap either: each of these returns the whole tree, so
   * two in flight means the slower answer overwrites the newer one. A chain
   * gives both — nothing is lost and the last answer is the last act.
   */
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /**
   * The one place the tree is written, so the screen around this one can never
   * be told a different tree from the one on screen.
   *
   * 🛑 THE `menu` ROOT ONLY. The service answers every write with the whole
   * tree, footer included, and this screen does not draw the footer. Filtering
   * here, once, keeps the footer's rows out of every reader this screen has:
   * the tree, the places "Move to…" offers, the New page dialog, the search,
   * and which pages count as "Other pages". The footer goes back
   * separately, read only for the order of the Pages screen's second list.
   */
  const publish = (next: NavTreeEntry[]) => {
    const menu = next.filter((e) => e.root === "menu");
    setTree(menu);
    onTree(menu, next.filter((e) => e.root === "footer"));
  };

  const load = async () => {
    try {
      const d = await api<{ tree: NavTreeEntry[] }>("GET", "/api/website/nav");
      publish(d.tree ?? []);
    } catch (e) {
      setError((e as Error).message);
      publish([]);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const list = tree ?? [];

  /** Every save on this screen: it clears the last error, swaps the tree for
   *  whatever the server ended up with, and puts the failure on screen. */
  const write = (send: () => Promise<{ tree: NavTreeEntry[] }>): Promise<void> => {
    const done = queue.current.then(async () => {
      setError(null);
      try {
        const d = await send();
        publish(d.tree);
      } catch (e) {
        setError((e as Error).message);
        // The screen is now showing something the server refused, so re-read
        // rather than leave it telling a lie.
        await load();
      }
    });
    // The chain must never hold a rejection, or one failure would stop every
    // save after it. `done` still settles for the caller.
    queue.current = done.catch(() => undefined);
    return done;
  };

  // ── Reordering ────────────────────────────────────────────────────────────
  //
  // 🛑 A BURST OF MOVES IS ONE SAVE, AND THAT IS NOT AN OPTIMISATION. One drop
  // is one request, as it should be — but the ↑/↓ buttons are the same verb, and
  // somebody walking a row to the top of a five-item menu presses one of them
  // four times in about a second. Sent one by one, each answer would replace the
  // whole tree mid-press: the row snaps back past the presses not yet saved,
  // and the keyboard — which rides on the row's own DOM node — is left on a
  // button that has moved out from under it.
  //
  // So a move settles for a moment first. `onReorder`'s promise resolves when
  // the save lands, which is what `ReorderableList` waits on before deferring to
  // the parent again, so the screen holds the order the person can see for the
  // whole of the wait.
  const REORDER_SETTLE_MS = 250;
  const pendingLevels = useRef(new Map<string, { root: "menu"; parentId: string | null; ids: string[] }>());
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingOnSettle = useRef<(() => void)[]>([]);

  const flushReorders = async (): Promise<void> => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = null;
    const levels = [...pendingLevels.current.values()];
    pendingLevels.current.clear();
    const waiting = waitingOnSettle.current;
    waitingOnSettle.current = [];
    try {
      // 🛑 `keepalive`, BECAUSE THIS RUNS FROM `pagehide` TOO. An ordinary fetch
      // started as the document goes is cancelled, so a drag followed within
      // 250 ms by a click on "View site" would be thrown away silently. A list of
      // uuids is nowhere near the 64 KB `keepalive` allows.
      for (const level of levels) {
        await write(() => api<{ tree: NavTreeEntry[] }>("PUT", "/api/website/nav-entries", level, { keepalive: true }));
      }
    } finally {
      for (const resolve of waiting) resolve();
    }
  };

  // A pending move must not be lost to a click on "View site". `pagehide` is
  // the event that still fires when a page goes into the back/forward cache,
  // where `unload` does not.
  useEffect(() => {
    const flush = () => void flushReorders();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reorder = (root: "menu", parentId: string | null, ids: string[]): Promise<void> => {
    pendingLevels.current.set(`${root}:${parentId ?? ""}`, { root, parentId, ids });
    if (settleTimer.current) clearTimeout(settleTimer.current);
    const settled = new Promise<void>((resolve) => waitingOnSettle.current.push(resolve));
    settleTimer.current = setTimeout(() => void flushReorders(), REORDER_SETTLE_MS);
    return settled;
  };

  return (
    <>
      <Status message={error} className="text-ui-sm text-bad" />

      {tree === null && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}

      {tree !== null && (
        <WebsiteNavTree
          tree={list}
          visible={visible}
          statusOf={statusOf}
          nameToOf={nameToOf}
          editOf={editOf}
          reordering={reordering}
          onReorder={reorder}
        />
      )}
    </>
  );
}
