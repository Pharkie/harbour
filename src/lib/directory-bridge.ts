// The contract between the directory's two halves.
//
// /find-a-therapist is one view built from two things that cannot share state: the rows
// are server-rendered HTML (deliberately — the map is client:only, and this is
// the page that should rank for "existential therapist <place>"), and the map is
// a React island. They talk over custom events on `window`.
//
// The legs are named here, once, with their payloads. Both ends import this
// module; neither writes an event name as a string, so a leg with a missing end
// cannot hide. Adding a leg means adding it to LEGS, which makes it obvious in
// review that its other end is missing.

/** Every message the two halves may exchange, and which way it travels. */
export const DIRECTORY_EVENTS = {
  /** LIST → MAP. A row is hovered or focused; emphasise that member's pins. */
  hover: "directory:hover",
  /** MAP → LIST. A pin or a CLUSTER is hovered; highlight those members' rows.
   *  Plural because a pin on this map is often several people at one address,
   *  and a single-id payload would make a clustered pin highlight nobody. */
  pinHover: "directory:pin-hover",
  /** MAP → LIST. A pin is clicked; bring that member's row into view. */
  select: "directory:select",
  /** MAP → LIST. A CLUSTER was TAPPED; narrow the list to the people in it.
   *
   *  The touch half of `pinHover`. A phone has no hover, so the gesture that
   *  answers "who is in that pin" is a tap — and markercluster's default answer
   *  to a tap is to zoom in, which breaks the group apart and names nobody. On a
   *  coarse pointer the map lists the occupants instead (design Rev B §10).
   *  null = the reader asked for everyone back. */
  clusterSelect: "directory:cluster-select",
  /** LIST → MAP. The reader asked for everyone back from a cluster list. The
   *  return leg keeps the map's own full-screen sheet and the page's list showing
   *  the same thing: without it, "Show all" on the page would clear the rows while
   *  the map still believed a pin was chosen. */
  clusterClear: "directory:cluster-clear",
  /** MAP → LIST. Who is inside the current viewport. null = no constraint. */
  inView: "directory:inview",
  /** MAP → LIST. Who can be pinned at all, so the rest survive a pan. */
  mapped: "directory:mapped",
  /** LIST → MAP. A tick swapped the results in place; draw these pins. The
   *  view moves only if the search itself changed. */
  results: "directory:results",
} as const;

export type DirectoryEventName = (typeof DIRECTORY_EVENTS)[keyof typeof DIRECTORY_EVENTS];

/** The payload each leg carries. The whole point is that this is written down. */
export type DirectoryEventDetail = {
  [DIRECTORY_EVENTS.hover]: { id: string | null };
  /** null means "nothing hovered". One id for a single pin, several for a cluster. */
  [DIRECTORY_EVENTS.pinHover]: { ids: string[] | null };
  [DIRECTORY_EVENTS.select]: { id: string };
  /** null means "show everyone again". `label` names the pin when its occupants
   *  agree on a town, so the list can say where it has taken the reader. */
  [DIRECTORY_EVENTS.clusterSelect]: { ids: string[] | null; label: string | null };
  /** No payload — "everyone, please" says itself. */
  [DIRECTORY_EVENTS.clusterClear]: Record<string, never>;
  /** null `ids` means "no constraint" — show everything the server sent. */
  [DIRECTORY_EVENTS.inView]: { ids: string[] | null };
  [DIRECTORY_EVENTS.mapped]: { ids: string[] };
  /** The map's own props, as the server rendered them for the new results.
   *  `members` is the island's ExploreMember[]; typed loosely here so this
   *  client-safe module does not import the island. */
  [DIRECTORY_EVENTS.results]: {
    members: unknown[];
    center: { lat: number; lng: number } | null;
    fitBox: { south: number; west: number; north: number; east: number } | null;
    origin: { lat: number; lng: number; label: string } | null;
  };
};

/** Which half sends each leg, and whether it is STICKY: a report of how things
 *  are, handed to a listener that arrives after it was sent (see "Late
 *  listeners" below). Documentation the compiler can't check, but a reader can
 *  — and the tests assert every leg appears here exactly once, and which ones
 *  are sticky. */
export const LEGS: { name: DirectoryEventName; from: "map" | "list"; sticky: boolean }[] = [
  { name: DIRECTORY_EVENTS.hover, from: "list", sticky: false },
  { name: DIRECTORY_EVENTS.pinHover, from: "map", sticky: false },
  { name: DIRECTORY_EVENTS.select, from: "map", sticky: false },
  { name: DIRECTORY_EVENTS.clusterSelect, from: "map", sticky: true },
  { name: DIRECTORY_EVENTS.clusterClear, from: "list", sticky: false },
  { name: DIRECTORY_EVENTS.inView, from: "map", sticky: true },
  { name: DIRECTORY_EVENTS.mapped, from: "map", sticky: true },
  { name: DIRECTORY_EVENTS.results, from: "list", sticky: false },
];

/** Where the events travel. Injectable so this is testable without a DOM. */
type Bus = Pick<EventTarget, "addEventListener" | "removeEventListener" | "dispatchEvent">;

const defaultBus = (): Bus => window;

// ── Late listeners ──────────────────────────────────────────────────────────
//
// 🛑 A REPORT IS KEPT; A GESTURE IS NOT. The island hydrates as soon as the
// parser reaches it, above ~500 rows of HTML. The page's script is a module, so
// it runs only once the whole document has been parsed, and on a slow load the
// island sends its reports seconds before the page is listening (#781). An
// event nobody is listening for is simply gone: `mapped` would stay empty, every
// row count as "no pin", and panning or zooming never narrow the list again.
//
// So a sticky leg keeps its last payload, and `onDirectory` hands it to a
// listener that arrives late. Only the legs that say how things ARE are sticky:
// who can be pinned, what is in view, which pin is chosen. A gesture (a hover,
// a pin click, "Show all") means nothing once it has passed, and replaying one
// would scroll the list to something the reader stopped pointing at long ago.
//
// NO STALE REPORT AFTER A NEWER ONE. The payload is kept BEFORE it is
// dispatched, so a listener added while a report is being delivered is handed
// that report and not the one before it. And the hand-over is synchronous, with
// the listener already on the bus, so nothing can arrive between the two: the
// listener gets the last report first, then every later one live, in order.
//
// KEPT ON THE BUS, under a registered symbol, not in this module. The island and
// the page are separate bundles, and whether they share one copy of this module
// is the bundler's choice. A second copy would start with an empty memory of
// its own, and the fix would stop working without a sound.
const STICKY: ReadonlySet<DirectoryEventName> = new Set(LEGS.filter((l) => l.sticky).map((l) => l.name));
const LAST = Symbol.for("harbour.directory-bridge.last");
type Remembering = Bus & { [LAST]?: Map<DirectoryEventName, unknown> };
const lastOn = (bus: Bus): Map<DirectoryEventName, unknown> => ((bus as Remembering)[LAST] ??= new Map());

export function emitDirectory<K extends DirectoryEventName>(name: K, detail: DirectoryEventDetail[K], bus: Bus = defaultBus()): void {
  if (STICKY.has(name)) lastOn(bus).set(name, detail);
  bus.dispatchEvent(new CustomEvent(name, { detail }));
}

/**
 * Listen to one leg. Returns the unsubscribe, so a React effect can just return
 * it and no call site hand-writes a matching removeEventListener.
 *
 * 🛑 ON A STICKY LEG THE HANDLER CAN RUN BEFORE THIS RETURNS, with the last
 * report sent (see "Late listeners"). Whatever it reads has to exist by then.
 */
export function onDirectory<K extends DirectoryEventName>(
  name: K,
  handler: (detail: DirectoryEventDetail[K]) => void,
  bus: Bus = defaultBus(),
): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<DirectoryEventDetail[K]>).detail;
    if (detail != null) handler(detail);
  };
  bus.addEventListener(name, listener);
  if (STICKY.has(name)) {
    const last = lastOn(bus).get(name) as DirectoryEventDetail[K] | undefined;
    if (last != null) handler(last);
  }
  return () => bus.removeEventListener(name, listener);
}
