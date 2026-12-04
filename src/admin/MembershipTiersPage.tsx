import { useCallback, useEffect, useRef, useState } from "react";

import { Dialog } from "./Dialog";
import { PoundsInput } from "./PoundsInput";
import { ReorderableList } from "./ReorderableList";
import { SaveButton } from "./SaveButton";
import { SettingsSubPage } from "./SectionNav";
import { usePeopleRail } from "./SectionRails";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import { penniesToPounds, poundsToPennies } from "./settingsFields";
import { useSettings } from "./useSettings";
import { moduleOn } from "../lib/modules";
import { tierPrice } from "../lib/format";
import {
  FREE_FIRST_YEAR_MONTHS,
  directoryListingFact,
  freeTierFact,
  introductoryPeriodLabel,
  membershipPageAbsence,
  tierIsOnMembershipPage,
  tierMembersFact,
  tierSlugFromName,
  tierStripeCatalogueFact,
  type AdminMembershipTier,
  type TierArchivePlan,
} from "../lib/membership-tiers";

// People → Membership tiers. Add a tier, edit one, put them in order, see how
// many people are on each, retire an empty one and bring it back.
// docs/membership-tiers.md.
//
// The UKCP registration fee shares the page because it is the other membership
// number the office owns. It is the one thing here saved through
// /api/settings; the tiers have their own endpoints.

// 🛑 THE LAST COLUMN IS A FIXED WIDTH, NOT `auto`. The header row and every
// tier row share this template, so an `auto` track would size itself from its
// own contents: wide under two arrows and an Edit, near-zero under the
// header's screen-reader label, and zero on an archived row that has neither.
// The fractional columns would then take up the slack differently in each, and
// PRICE would sit an inch to the right of the prices it labels.
//
// The first track is the grip's, at the row's leading edge — where every other
// reorderable list in the admin puts one (ReorderableList).
//
// The track holds two arrows, Edit and Archive on a live row, and Bring back on
// an archived one, so it is measured against the widest of those.
//
// 🛑 AND IT IS A `lg:` TEMPLATE, because at 390 six tracks sharing the width
// with a 196px fixed one squeeze rather than overflow: the tier NAME gets
// nothing, TIER and PRICE print over each other, "Per year" wraps into the
// tags, and Edit and Archive fall off the right-hand edge. There is no
// horizontal scroll, so a scrollWidth sweep passes it.
//
// Below `lg` each tier is a card, the shape the whole navigation took in #433:
// the name over its slug, its tags, then one line of facts, then the controls.
const GRID =
  "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 lg:grid-cols-[26px_minmax(0,1.7fr)_0.6fr_0.7fr_0.7fr_0.5fr_196px] lg:items-center lg:gap-x-3";

/** Below `lg` each cell states its own row and column; above it they flow. */
const CELL = {
  grip: "col-start-1 row-start-1 flex items-center lg:col-start-auto lg:row-start-auto",
  name: "col-start-2 row-start-1 min-w-0 lg:col-start-auto lg:row-start-auto",
  // 🛑 ONE LINE ON A CARD, FOUR COLUMNS ON A ROW — `lg:contents` is what does it.
  // Above `lg` the wrapper stops existing for layout and the four facts become
  // grid items in their own tracks; below it they are one wrapped line, which is
  // the only way "£35 · Per year · Public · 34 members" reads as a sentence
  // about the tier rather than as four orphaned figures under vanished headings.
  facts: "col-start-2 row-start-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 pt-1.5 text-ui-sm lg:contents",
  // Every fact but the first carries its own separator, and only on a card. The
  // wrapper is `contents` above `lg`, so a middot written between the spans
  // would become a grid item of its own.
  sep: "max-lg:before:mr-2 max-lg:before:text-foreground-subtle max-lg:before:content-['·']",
  controls: "col-start-2 row-start-3 flex flex-wrap items-center gap-1 pt-2 lg:col-start-auto lg:row-start-auto lg:flex-nowrap lg:justify-end lg:pt-0",
};

const billingLabel = (interval: string | null): string => (interval ? `Per ${interval}` : "Granted");

/** Who may buy this tier: anyone on the public site, or only the office. The
 *  two words the mock uses for `public_joinable`. */
const joinableLabel = (t: AdminMembershipTier): string => (t.joinable ? "Public" : "Office");

type Draft = {
  name: string;
  slug: string;
  /** Pounds, as typed. Decision 10: "Free" is what a price is DISPLAYED as; the
   *  input is a value being entered, so it holds the plain number. */
  price: string;
  interval: string;
  /** Whether this tier gives a first-time member their first year free.
   *
   *  🛑 A TICK-BOX, NOT A NUMBER. A months box would ask the office to know that
   *  twelve is a year and that a blank means none — a control that needs a
   *  sentence under it to be usable, which docs/copy-style.md forbids. The
   *  column behind it is months (`FREE_FIRST_YEAR_MONTHS`); see there for why. */
  freeFirstYear: boolean;
  blurb: string;
  active: boolean;
  publicJoinable: boolean;
  featured: boolean;
  asksTraining: boolean;
  listed: boolean;
};

const draftFrom = (t: AdminMembershipTier): Draft => ({
  name: t.name,
  slug: t.slug,
  price: penniesToPounds(t.pricePennies),
  interval: t.billingInterval ?? "",
  freeFirstYear: (t.introductoryFreeMonths ?? 0) > 0,
  blurb: t.blurb ?? "",
  active: t.active,
  publicJoinable: t.publicJoinable,
  featured: t.featuredOnMembershipPage,
  asksTraining: t.asksStillTraining,
  listed: t.directoryListingIncluded,
});

// 🛑 A NEW TIER IS NOT FEATURED, AND GIVES NOTHING AWAY. Adding a tier and
// changing the public page are two acts. A new tier has no Stripe Price until
// it is saved either, so a card that appeared on its own would be an offer
// nobody could take up — and a free first year that arrived ticked would be a
// year of membership given away by pressing Add.
const BLANK: Draft = {
  name: "",
  slug: "",
  price: "",
  interval: "year",
  freeFirstYear: false,
  blurb: "",
  active: true,
  publicJoinable: true,
  featured: false,
  // 🛑 ON, unlike the two above it. A Find a therapist listing is what ordinary
  // membership of this Society carries; the tier that withholds one is the
  // exception, and a new tier defaulting to excluded would be quietly kept out
  // of the directory with nothing on any screen saying why.
  asksTraining: false,
  listed: true,
};

export function MembershipTiersPage() {
  const rail = usePeopleRail();
  const [tiers, setTiers] = useState<AdminMembershipTier[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  /** The tier being edited, or "new" for the add form, or null for neither. */
  const [editing, setEditing] = useState<AdminMembershipTier | "new" | null>(null);
  /** The tier being retired. */
  const [archiving, setArchiving] = useState<AdminMembershipTier | null>(null);
  /** Whether Stripe has keys. One fact about the screen, not a column — see the
   *  per-row `fact` below and `tiersScreenState` in services/membership-tiers.ts. */
  const [stripeDormant, setStripeDormant] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  /**
   * The control that opened the tier dialog — "Add a tier", or the Edit button
   * on one row of a list that can be twenty long.
   *
   * 🛑 FOCUS GOES BACK TO THAT CONTROL, not to "Add a tier" for every dialog. A
   * keyboard user pressing Esc on "Edit UK member" would otherwise land at the
   * bottom of the page and have to walk back up to the row they were on.
   *
   * Captured from the click rather than left to `document.activeElement`, which
   * is what Dialog falls back to and is `<body>` in Safari after a click on a
   * button (see the note by `openerRef` in Dialog.tsx).
   */
  const dialogOpenerRef = useRef<HTMLElement | null>(null);

  /**
   * Where focus goes when the control that opened a dialog is TAKEN AWAY by
   * what the dialog did.
   *
   * Dialog hands focus back to its opener and skips a detached one, which is
   * right for a record erased from under its own dialog and wrong for these
   * two: archiving a tier unmounts the row's Archive button, and bringing one
   * back unmounts its Bring back button and hides the archived group it sat in.
   * Focus would land on `<body>` both times, which for a keyboard user is the
   * top of the document.
   *
   * A pending target rather than a swapped opener, because the successor does
   * not exist yet: Dialog restores focus in its unmount cleanup, and the list
   * it would restore into is still the OLD list — the reload that creates
   * "Show archived tiers (1)" has not come back. So this waits for the tiers to
   * arrive and focuses then; the effect below deliberately does NOT give up
   * when the element is missing, because missing is the ordinary first pass.
   */
  const archivedToggleRef = useRef<HTMLButtonElement>(null);
  const editRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const [pendingFocus, setPendingFocus] = useState<{ kind: "archived-toggle" } | { kind: "edit"; tierId: string } | null>(null);

  const load = useCallback(
    () =>
      api<{ tiers: AdminMembershipTier[]; stripeDormant: boolean }>("GET", "/api/membership-tiers/manage")
        .then((d) => {
          setTiers(d.tiers);
          setStripeDormant(d.stripeDormant);
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn’t load the tiers")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  // Keyed on `tiers` as well as on the request: the successor control is
  // rendered from the reloaded list, so the first run of this effect — the one
  // in the commit that set the request — usually finds nothing. Clearing on a
  // miss would throw the request away one render before it could be met.
  useEffect(() => {
    if (!pendingFocus) return;
    const el = pendingFocus.kind === "archived-toggle" ? archivedToggleRef.current : (editRefs.current.get(pendingFocus.tierId) ?? null);
    if (!el?.isConnected) return;
    el.focus();
    setPendingFocus(null);
  }, [pendingFocus, tiers]);

  const all = tiers ?? [];
  const live = all.filter((t) => !t.archivedAt);
  const archived = all.filter((t) => t.archivedAt);
  const shown = showArchived ? all : live;

  /**
   * Put the tiers in the order the screen now shows. Drag the grip, hold it with
   * the keyboard, or press ↑/↓ — ReorderableList owns all three, and the focus
   * care at the ends of the list.
   *
   * 🛑 THE WHOLE ORDER GOES TO THE SERVER, not a pair of positions — see
   * `reorderTiers`; two crossing "move up" requests would leave two tiers
   * sharing a number, and `sort_order` is what /membership reads.
   *
   * Archived tiers keep their place WHILE THEY ARE HIDDEN: they are not on
   * screen, so nothing anybody did says where they should go. With "Show
   * archived" on they are rows like any other and a tier dragged past one has
   * genuinely passed it.
   *
   * Returns the promise so ReorderableList can hold the new order on screen
   * until the save settles — and put the row back if it is refused.
   */
  const reorderTiers = async (next: AdminMembershipTier[]) => {
    const shownIds = next.map((t) => t.id);
    const ids = showArchived
      ? shownIds
      : (() => {
          const q = [...shownIds];
          return all.map((t) => (t.archivedAt ? t.id : q.shift()!));
        })();

    // 🛑 NO `busy` FLAG ON A REORDER. `ReorderableList` holds the order it is
    // showing and queues its own saves, because greying the grip for the length
    // of a save throws a keyboard user back to the top of the page after every
    // move. A flag nothing reads is a control somebody adds back.
    setError(null);
    try {
      const d = await api<{ tiers: AdminMembershipTier[] }>("PUT", "/api/membership-tiers", { ids });
      setTiers(d.tiers);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t save");
    }
  };

  /** Bring an archived tier back, off sale. No dialog: archiving it again is the
   *  way back. Focus goes to the Edit of the row that reappears. */
  const restoreTier = async (t: AdminMembershipTier) => {
    setError(null);
    try {
      await api("POST", `/api/membership-tiers/${t.id}/restore`);
      setShowArchived(false);
      setPendingFocus({ kind: "edit", tierId: t.id });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t bring this tier back");
    }
  };

  return (
    <SettingsSubPage backTo="/" backLabel="People" title="Membership tiers" rail={rail} railFromLg>
      {error && (
        <div className="mb-3 rounded border border-border bg-accent px-3 py-2 text-ui-xs text-foreground">
          {error}{" "}
          <button type="button" onClick={() => setError(null)} className="ml-1 text-primary underline-offset-2 hover:underline">
            dismiss
          </button>
        </div>
      )}

      <div className="overflow-hidden rounded border border-border">
        {/* 🛑 THE HEADINGS GO WITH THE COLUMNS (§91). A ~16px heading over a card
            heads nothing, and it is a §61 breach nobody can hit. */}
        <div className={`${GRID} max-lg:hidden border-b border-border bg-recessed px-3 py-2 col-head`}>
          {/* 🛑 THE sr-only SPAN IS WRAPPED, and the wrapper is the grid cell.
              `sr-only` is `position: absolute`, so an sr-only element used
              directly as a grid item is out of flow and consumes NO track — the
              five headers after it would slide one column left and PRICE would
              sit over the tier names. The trailing "Order and edit" gets away
              with it by being last. */}
          <span>
            <span className="sr-only">Reorder</span>
          </span>
          <span>Tier</span>
          <span>Price</span>
          <span>Billing</span>
          <span>Joinable</span>
          {/* "CURRENT": `liveMembership(now)` over distinct members, minus
              archived and erased records. The People rail's Membership-tier
              facet counts former members too, so this one needs its word. */}
          <span className="text-right">Current</span>
          <span>
            <span className="sr-only">Order and edit</span>
          </span>
        </div>

        {tiers === null && <div className="px-3 py-3 text-ui-xs text-foreground-subtle">Loading…</div>}
        {tiers !== null && shown.length === 0 && <div className="px-3 py-3 text-ui-sm text-foreground-subtle">No tiers yet.</div>}

        {/* `data-tier-row` carries the NAME because this table is one grid of
            divs — there is no row role to ask for, and the name is what an
            assertion about ORDER is actually about. */}
        <ReorderableList
          items={shown}
          keyOf={(t) => t.id}
          nameOf={(t) => t.name}
          onReorder={reorderTiers}
          movable={(t) => !t.archivedAt}
          // 🛑 NO `disabled={busy}` HERE. Greying the grip and the arrows for the
          // length of the save drops keyboard focus to `<body>` after every move and
          // throws away the second of two quick presses. `ReorderableList` queues its
          // own saves and holds the order it is showing until they land.
          rowAs="div"
          rowClassName="border-b border-border px-3 py-2.5 last:border-0"
          rowAttrs={(t) => ({ "data-tier-row": t.name })}
        >
          {(t, ctl) => {
          const isArchived = Boolean(t.archivedAt);
          /* ONE fact per row, and only where the row would otherwise be silent
             about something surprising.
             1. A tier the office has featured that draws no card anyway — the
                tick is set and the page does not show it, which is the one
                state nothing else on this screen accounts for.
             2. Or the other way round: a featured tier that DOES draw a card
                and costs nothing, so the card says "Free" and every join on it
                is refused (`tierIsBillable`). Decision 10 tells the office to
                type 0, so this is a state they can reach by following the
                instructions.
             3. Otherwise the tier nobody can buy yet. A granted tier and a tier
                taken off sale are not in that state (they are not meant to be
                joinable), so `joinable` is the test and the Stripe Price is the
                only thing missing.

             🛑 AND NOT WHILE STRIPE IS DORMANT. With no keys EVERY billable row
             would carry fact 3, and the screen would read as a column of
             identical errors rather than one state of the world.
             The screen states it once, below the list; the per-row line comes
             back the moment keys are set, when it is genuinely about that row. */
          const fact =
            membershipPageAbsence(t) ??
            freeTierFact(t) ??
            (!stripeDormant && t.joinable && !t.stripePriceId ? "This tier cannot be joined yet — no Stripe Price." : null);
          return (
            <>
              <div className={GRID}>
                <span className={CELL.grip}>{ctl.grip}</span>
                <span className={CELL.name}>
                  <span className={`block truncate text-ui-sm ${isArchived ? "text-foreground-subtle" : "text-foreground"}`}>{t.name}</span>
                  <span className="mono block truncate text-ui-xs text-foreground-subtle">{t.slug}</span>
                  {/* Which tiers the public page offers, at a glance. Only where
                      it is TRUE: a tier that is not featured is absent because
                      somebody chose that, and the tick-box in Edit is where the
                      choice lives. A featured tier that draws no card gets the
                      line below instead, which says why. */}
                  {tierIsOnMembershipPage(t) && <span className="tag mt-1">Membership page</span>}
                  {/* The doc's "└ first year free" line, as a tag beside the
                      other one. It is here rather than only in Edit for the
                      same reason "Membership page" is: a tier that gives a year
                      away is the thing anybody scanning this page would want to
                      see, and four dialogs is not a way to find out. */}
                  {(t.introductoryFreeMonths ?? 0) > 0 && (
                    <span className="tag ml-1 mt-1">First {introductoryPeriodLabel(t.introductoryFreeMonths!)} free</span>
                  )}
                </span>
                <span className={CELL.facts}>
                  <span className="text-ui-sm text-foreground">{tierPrice(t.pricePennies)}</span>
                  <span className={`text-ui-sm text-foreground-muted ${CELL.sep}`}>{billingLabel(t.billingInterval)}</span>
                  <span className={`text-ui-sm text-foreground-muted ${CELL.sep}`}>{isArchived ? "Archived" : joinableLabel(t)}</span>
                  {/* 🛑 THE FIGURE CARRIES ITS OWN LABEL ON A CARD, which has no
                      column heading over it — the §91 anatomy the events and
                      issues cards follow. A bare "398" beside "Public" says
                      nothing about what it counts. */}
                  {/* 🛑 THE FIGURE IS ITS OWN ELEMENT, and the word beside it is
                      another. As one span with the word nested inside, the
                      cell's text would be "398 members", and the tiers spec
                      asks for the count with `getByText("0", { exact: true })`.
                      A figure a test can read exactly is worth one more span. */}
                  <span className={`text-ui-sm text-foreground lg:text-right ${CELL.sep}`}>
                    <span>{t.memberCount}</span>
                    <span className="text-foreground-muted lg:hidden"> {t.memberCount === 1 ? "member" : "members"}</span>
                  </span>
                </span>
                <span className={CELL.controls}>
                  {isArchived ? (
                    // The only action an archived row carries.
                    <button
                      type="button"
                      onClick={() => void restoreTier(t)}
                      className="btn btn-ghost px-2 py-1 text-ui-xs"
                      aria-label={`Bring back ${t.name}`}
                    >
                      Bring back
                    </button>
                  ) : (
                    <>
                      {ctl.arrows}
                      <button
                        type="button"
                        // Kept by id so Bring back can hand focus to the Edit of
                        // the row that has just reappeared.
                        ref={(el) => {
                          editRefs.current.set(t.id, el);
                        }}
                        onClick={(e) => {
                          dialogOpenerRef.current = e.currentTarget;
                          setEditing(t);
                        }}
                        className="btn btn-ghost px-2 py-1 text-ui-xs"
                        aria-label={`Edit ${t.name}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          dialogOpenerRef.current = e.currentTarget;
                          setArchiving(t);
                        }}
                        className="btn btn-ghost px-2 py-1 text-ui-xs"
                        aria-label={`Archive ${t.name}`}
                      >
                        Archive
                      </button>
                    </>
                  )}
                </span>
              </div>

              {fact && <p className="mt-1 text-ui-xs text-foreground-subtle">{fact}</p>}
            </>
          );
          }}
        </ReorderableList>
      </div>

      {/* The one line the per-row fact above stands down for. It is a fact about
          the Society's payments, not about any tier, and it is as true after
          cut-over as before if the keys are ever unset. */}
      {stripeDormant && live.some((t) => t.joinable && !t.stripePriceId) && (
        <p className="mt-2 text-ui-xs text-foreground-subtle">Payments are not live, so no tier can be joined yet.</p>
      )}

      <div className="mt-3 flex items-center justify-between gap-3">
        {archived.length > 0 ? (
          <button
            ref={archivedToggleRef}
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            aria-expanded={showArchived}
            className="btn btn-ghost px-2 py-1 text-ui-xs"
          >
            {showArchived ? "Hide" : "Show"} archived tiers ({archived.length})
          </button>
        ) : (
          <span />
        )}
        <button
          ref={addRef}
          type="button"
          onClick={() => {
            dialogOpenerRef.current = addRef.current;
            setEditing("new");
          }}
          className="btn btn-primary px-3 py-2 text-ui-sm"
        >
          Add a tier
        </button>
      </div>

      {editing && (
        <TierDialog
          tier={editing === "new" ? null : editing}
          stripeDormant={stripeDormant}
          returnFocusRef={dialogOpenerRef}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}

      {archiving && (
        <ArchiveTierDialog
          tier={archiving}
          returnFocusRef={dialogOpenerRef}
          onClose={() => setArchiving(null)}
          onDone={() => {
            setArchiving(null);
            // The row's Archive button is about to go; "Show archived tiers (N)"
            // is where the tier now is, and it is the control the count has
            // just changed on.
            setPendingFocus({ kind: "archived-toggle" });
            void load();
          }}
        />
      )}

      {moduleOn("ukcp") && <UkcpFee />}
    </SettingsSubPage>
  );
}

/** Add or edit one tier. The same fields either way — the doc's ⋯ Edit carries
 *  the ones that do not belong in a row (slug, Stripe Price id, the line on the
 *  Membership page), so there is no second form for them. */
function TierDialog({
  tier,
  stripeDormant,
  onClose,
  onSaved,
  returnFocusRef,
}: {
  tier: AdminMembershipTier | null;
  stripeDormant: boolean;
  onClose: () => void;
  onSaved: () => void;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const [d, setD] = useState<Draft>(() => (tier ? draftFrom(tier) : BLANK));
  /** Whether the slug has been typed into. Until it has, it follows the name —
   *  the same derivation the server re-runs, from lib/membership-tiers.ts. */
  const [slugTyped, setSlugTyped] = useState(Boolean(tier));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const set = (patch: Partial<Draft>) => setD((c) => ({ ...c, ...patch }));
  const slugEditable = tier === null || tier.slugEditable;
  const slug = slugTyped ? d.slug : tierSlugFromName(d.name);

  // 🛑 CHANGING THE PRICE CHANGES WHAT A NEW JOINER PAYS, NOT WHAT AN EXISTING
  // SUBSCRIPTION IS BILLED: Stripe Prices are immutable. `stillOnOldPrice` says
  // so while the box holds an unsaved amount; `bun run stripe:reprice` moves
  // them from their next renewal. Counted off the membership rows, not the
  // Price id, so it survives a tier losing its Price.
  const subscribers = tier?.stripeSubscriberCount ?? 0;
  /* Who is on the tier and how many of them Stripe is billing — one sentence,
     true with keys and without. Null for a tier nobody is on, and for a tier
     that does not exist yet. */
  const membersFact = tier ? tierMembersFact(tier.memberCount, subscribers) : null;
  /* What Stripe holds for this tier, stated. `d.interval`/`d.price` are not
     consulted: this describes the objects that EXIST, and they follow the saved
     row rather than what is currently typed into the box above. */
  const catalogueFact = tierStripeCatalogueFact(tier, stripeDormant);
  /* What the Find a therapist box currently means for the people already on the
     tier. `d.listed` and not the saved row: the sentence has to change as the
     box is ticked, because it is the consequence of the box. */
  const listingFact = tier ? directoryListingFact(tier.listedMemberCount, d.listed) : null;
  /** A granted tier — Life — is awarded, never sold. It has no billing interval,
   *  which is the whole of what `tierIsJoinable` refuses it on. */
  const granted = d.interval === "";
  const stillOnOldPrice = tier && subscribers > 0 && poundsToPennies(d.price) !== tier.pricePennies ? subscribers : 0;

  const submit = async () => {
    if (!d.name.trim()) return setErr("Give the tier a name.");
    if (!d.price.trim()) return setErr("Give the tier a price — 0 for a free tier.");
    const body = {
      name: d.name.trim(),
      slug,
      pricePennies: poundsToPennies(d.price),
      billingInterval: d.interval === "" ? null : d.interval,
      // Ticked keeps whatever the tier already grants and gives twelve months to
      // a tier that grants nothing; unticked writes null, the column's only
      // "none" (its CHECK forbids zero, so there is no second spelling of it).
      // A tick-box that flattened a six-month offer to a year on any save would
      // be an edit nobody made — see FREE_FIRST_YEAR_MONTHS.
      introductoryFreeMonths: d.freeFirstYear ? (tier?.introductoryFreeMonths ?? FREE_FIRST_YEAR_MONTHS) : null,
      blurb: d.blurb,
      active: d.active,
      publicJoinable: d.publicJoinable,
      featuredOnMembershipPage: d.featured,
      asksStillTraining: d.asksTraining,
      directoryListingIncluded: d.listed,
    };
    setErr(null);
    setBusy(true);
    try {
      if (tier) await api("PATCH", `/api/membership-tiers/${tier.id}`, body);
      else await api("POST", "/api/membership-tiers", body);
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "That didn’t save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="inventory"
      title={tier ? tier.name : "Add a tier"}
      initialFocusRef={nameRef}
      returnFocusRef={returnFocusRef}
      actions={
        <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? "Saving…" : tier ? "Save tier" : "Add tier"}
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            {tier ? "Leave it as it is" : "Don’t add it"}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {err && <p className="text-ui-sm text-danger">{err}</p>}

        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Name</span>
          <input ref={nameRef} className={inputCls} value={d.name} onChange={(e) => set({ name: e.target.value })} />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Slug</span>
          <input
            className={`${inputCls} font-mono`}
            value={slug}
            disabled={!slugEditable}
            onChange={(e) => {
              setSlugTyped(true);
              set({ slug: e.target.value });
            }}
          />
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Price (£)</span>
            <input className={inputCls} inputMode="decimal" placeholder="50" value={d.price} onChange={(e) => set({ price: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Billing</span>
            {/* 🛑 GRANTED TAKES THE TIER OFF SALE IN THE SAME BREATH. A granted
                tier has no billing interval, and `tierIsJoinable` needs one, so
                "On sale to the public" left ticked under "Granted — no billing"
                would be a dead tick, and a second answer to "can the public buy
                this?" beside the row's "Office". Writing it here rather than
                only disabling the box below is what makes the row and the
                dialog agree once the tier is saved. */}
            <select
              className={inputCls}
              value={d.interval}
              onChange={(e) => set(e.target.value === "" ? { interval: "", publicJoinable: false } : { interval: e.target.value })}
            >
              <option value="year">Per year</option>
              <option value="">Granted — no billing</option>
            </select>
          </label>
        </div>

        {/* 🛑 ONE FACT, KEYED ON THE COUNT. How many people are on a tier and
            how many of them Stripe is billing are one fact about one tier;
            `tierMembersFact` says it in every environment, with no branch on
            the environment. Two sentences each behind its own condition
            (`stripeDormant`, `subscribers > 0`) say nothing in one environment
            and the same thing twice in another. */}
        {membersFact && <p className="-mt-2 text-ui-sm text-foreground">{membersFact}</p>}

        {/* What pressing Save would do to the people already billed: absent
            unless the box holds an amount the tier has not been saved with. */}
        {stillOnOldPrice > 0 && (
          <p className="-mt-2 text-ui-sm text-foreground">{stillOnOldPrice === 1 ? "1 member is" : `${stillOnOldPrice} members are`} still on the old price.</p>
        )}

        {/* 🛑 A FACT, NOT A FIELD. Harbour defines the tier and Stripe holds
            a copy: saving a billable tier creates or replaces its Product and
            Price (services/stripe-catalogue.ts), so this shows what exists.
            One bare line: the ids, or their absence. Absent altogether for a
            granted tier, which has no Stripe object and never will. */}
        {catalogueFact && (
          <div className="flex flex-col gap-1.5">
            <span className={lbl}>Stripe</span>
            <p className="mono text-ui-sm text-foreground-subtle">
              {catalogueFact}
            </p>
          </div>
        )}

        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Line on the Membership page</span>
          <input className={inputCls} value={d.blurb} onChange={(e) => set({ blurb: e.target.value })} />
        </label>

        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={d.active} onChange={(e) => set({ active: e.target.checked })} />
            <span>Switched on</span>
          </label>
          {/* Off and unavailable while the tier is granted — see the note on
              the Billing select. The label greys with the box so the pair reads
              as one disabled control rather than as a live label over a dead
              tick. */}
          <label className={`flex items-center gap-2 text-ui-sm ${granted ? "text-foreground-subtle" : ""}`}>
            <input
              type="checkbox"
              checked={d.publicJoinable && !granted}
              disabled={granted}
              onChange={(e) => set({ publicJoinable: e.target.checked })}
            />
            <span>On sale to the public</span>
          </label>
          {/* Which tiers /membership offers a card for. Separate from "on sale"
              because a tier can be buyable at a link the office hands out
              without being one of the rates the page leads on — and because
              archiving a tier has to take its card away without anybody
              remembering to come back here and untick this. */}
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={d.featured} onChange={(e) => set({ featured: e.target.checked })} />
            <span>Feature on the Membership page</span>
          </label>
          {/* 🛑 THE OFFER IS THE OFFICE'S TO SWITCH ON, AND IT IS OFF. A
              tick-box on every tier: the office decides which, if any, carries
              it, and no tier is seeded with it ticked.

              🛑 THE TIER KEEPS ITS REAL PRICE either way. Pricing a tier at zero
              for a year is the trap `tierNeverExpires` documents: a tier that
              bills nothing is exempt from lapsing and from the 24-month
              auto-archive, so every student on it would become permanent. The
              price above is what they pay from year two.

              "first-time member" is the rule, in the label, because it IS the
              rule: it is granted once, to somebody who has never been a member,
              and stamped on the membership when the office approves it. A note
              under the box saying so would be the helper copy the style guide
              bans. */}
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={d.freeFirstYear} onChange={(e) => set({ freeFirstYear: e.target.checked })} />
            <span>Free first year for a first-time member</span>
          </label>
          {/* The still-training question, as a fact about the tier rather than
              the slug `student` typed into two services. The label carries the
              whole rule — what is asked, of whom, and how often — so there is
              nothing to write under it (docs/copy-style.md). */}
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={d.asksTraining} onChange={(e) => set({ asksTraining: e.target.checked })} />
            <span>Asks each year whether the member is still training</span>
          </label>
          {/* 🛑 THE SIZE OF THE ACT, AS A BARE FACT, AND IT READS THE BOX. It is
              the one consequence nothing else on this screen states, and it is
              invisible: the members stay on the tier, keep their switch and lose
              their entry. A count and nothing else — no warning, no advice on
              what to do about it (docs/copy-style.md). Absent at zero rather
              than reading "0 members", which is a sentence about nothing.

              🛑 ABOVE THE CONTROL, AND SAYING WHAT THE BOX CURRENTLY MEANS. A
              count of listed members under an unticked box is a true sentence
              about the members that the reader takes as a claim about the
              directory, so it says the opposite of what the screen is doing.
              Copy under a control is the style guide's standing complaint in
              any case. */}
          {listingFact && <p className="ml-6 text-ui-xs text-foreground-subtle">{listingFact}</p>}
          {/* Whether members on this tier may be in Find a therapist at all
              (students may not list themselves until qualified). Unticked,
              every entry on the tier comes off the public directory the moment
              this saves, and their own switch and the welcome wizard's listing
              pages go with it. Nothing writes a member row, so ticking it back
              on restores all of them. */}
          <label className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={d.listed} onChange={(e) => set({ listed: e.target.checked })} />
            <span>Included in Find a therapist</span>
          </label>
        </div>
      </div>
    </Dialog>
  );
}

/** Retire an empty tier. A tier with members on it is refused, and the dialog
 *  says so instead of offering the button. */
function ArchiveTierDialog({
  tier,
  returnFocusRef,
  onClose,
  onDone,
}: {
  tier: AdminMembershipTier;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [plan, setPlan] = useState<TierArchivePlan | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{ plan: TierArchivePlan }>("GET", `/api/membership-tiers/${tier.id}/archive`)
      .then((d) => setPlan(d.plan))
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Couldn’t check this tier"));
  }, [tier.id]);

  const archive = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("POST", `/api/membership-tiers/${tier.id}/archive`);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn’t archive this tier");
      setBusy(false);
    }
  };

  const ready = Boolean(plan && !plan.blocked);
  // Null when there is nothing to say, so Dialog draws no empty body band.
  const said = loadError ?? err ?? plan?.blocked ?? (plan ? null : "Checking…");
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Archive ${tier.name}`}
      consequence={ready ? "Joins and renewals stop." : undefined}
      returnFocusRef={returnFocusRef}
      actions={
        <>
          {ready && (
            <button type="button" className="btn btn-destructive-solid" disabled={busy} onClick={() => void archive()}>
              {busy ? "Archiving…" : "Archive tier"}
            </button>
          )}
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            {ready ? "Keep the tier" : "Close"}
          </button>
        </>
      }
    >
      {said && <p className={`text-ui-sm ${loadError || err ? "text-danger" : "text-foreground"}`}>{said}</p>}
    </Dialog>
  );
}

/**
 * The UKCP registration fee. A setting rather than a column default, so a fee
 * change needs no migration and no deploy. Leaving it blank is allowed and
 * errors at point of sale — better than quietly charging a stale figure. A
 * member already part-way through their cycle keeps the fee that was recorded
 * when they started.
 *
 * Its own save, and its own fetch, because /api/settings is superadmin while
 * the tiers above are read by anyone who can open People.
 */
function UkcpFee() {
  const { settings: s, setSettings, error, saving, saved, msg, save } = useSettings();
  if (error || s === null) return null;
  return (
    <div className="mt-8 max-w-[420px] border-t border-border pt-6">
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>UKCP registration fee (£)</span>
        <PoundsInput
          className={`${inputCls} max-w-[10rem]`}
          pennies={s.membership.ukcpRegistrationFeePennies}
          placeholder="55"
          onPennies={(p) =>
            setSettings({
              ...s,
              membership: { ...s.membership, ukcpRegistrationFeePennies: p },
            })
          }
        />
      </label>
      <div className="mt-3 flex items-center gap-3">
        {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
        <SaveButton saving={saving} saved={saved} onClick={() => save(s)}>
          Save fee
        </SaveButton>
      </div>
    </div>
  );
}
