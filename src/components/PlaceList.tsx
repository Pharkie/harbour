import { memberUnplacedLine } from "../lib/placed-country";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { ACCESS_OPTIONS } from "../lib/directory-fields";
import { MAX_WORK_LOCATIONS, practiceLine, removeWouldUnlist } from "../lib/work-locations";
import {
  HOME_ACCESS_PREFIX,
  HOME_ACCESS_SUBMITTED_FIELD,
  HOME_SCOPE,
  LOCATION_ID_FIELD,
  NEW_LOCATION,
  REMOVE_FIELD,
  SUBMIT_FIELD,
  USE_HOME_FIELD,
  USE_HOME_SUBMITTED_FIELD,
  locationAccessName,
  locationField,
} from "../lib/work-location-form";

/**
 * EVERYWHERE A MEMBER CAN BE FOUND, AS ONE LIST OF CARDS: drawn once, mounted
 * three times (the wizard's listing step, `/account/profile`, and the admin
 * island's `MemberWorkLocations`). One component, so a change to one screen is
 * carried to the other two; the placement rules live in `lib/work-locations.ts`.
 *
 * ── THE ANATOMY, and it is the same in all three ────────────────────────────
 *  1. The HOME ADDRESS is always the first card. Its one control is "I see
 *     clients here", INSIDE the card and sized like its peers. When the address
 *     cannot place them, the card says what is missing and links to where it is
 *     fixed, which differs per mount.
 *  2. Each WORK ADDRESS is a card of the same shape: the address, its access
 *     line, Edit and Remove.
 *  3. The LAST item is the add affordance — a dashed empty card of the same
 *     footprint reading "Add another work address", which becomes the form in
 *     place. Its button is "Save this address", the same words as a card's own,
 *     because they do the same thing.
 *
 * ── HOW IT SAVES, and why that is a prop ────────────────────────────────────
 * Two of the mounts are no-JavaScript form pages (the welcome steps must work
 * with scripting off) and the third is a fetch-driven admin island. So `save`
 * is a discriminated union, and everything else is shared.
 *
 * 🛑 IN `form` MODE THIS STILL WORKS WITH JAVASCRIPT OFF. Astro server-renders
 * an island's HTML before it hydrates, every field below carries a real `name`
 * and the page's `form=` id, and the disclosures are native `<details>`.
 * Hydration adds the Cancel button, and nothing else depends on it.
 *
 * 🛑 A COLLAPSED CARD STILL POSTS. `<details>` keeps its children in the DOM, so
 * a closed card's four fields submit their unchanged values, which
 * `services/work-location-save.ts` skips as unchanged. If a card ever stops
 * rendering its inputs when closed, the page silently starts clearing addresses.
 *
 * 🛑 AND THE DISCLOSURES ARE OBSERVED, NEVER OWNED — `useDisclosure` below.
 * React must not pass `open=` to a `<details>` here. The cards work before their
 * JavaScript arrives, so a summary can be clicked before `onToggle` is attached;
 * a controlled `<details>` then has the DOM open and the state closed for the
 * life of the page. Cancel does nothing, the next click closes the card for
 * good, and anything waiting on a field inside it waits for ever.
 */

/**
 * A `<details>` React watches instead of driving: the element owns `open`, the
 * state follows it via the native `toggle` event (including a toggle that
 * happened before hydration, which the mount effect adopts), and closing it
 * programmatically goes through the element rather than through a re-render.
 */
function useDisclosure(): { ref: React.RefObject<HTMLDetailsElement | null>; open: boolean; onToggle: () => void; close: () => void } {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  // Adopt whatever the element is already showing. With scripting off this never
  // runs and nothing needs it; with a slow connection it is how the state catches
  // up with a member who opened the card before React existed.
  useEffect(() => {
    if (ref.current?.open) setOpen(true);
  }, []);
  return {
    ref,
    open,
    onToggle: () => setOpen(!!ref.current?.open),
    close: () => {
      if (ref.current) ref.current.open = false;
    },
  };
}

/** One address's four text fields, as the member typed them. */
export type PlaceDraft = { label: string; addressLine: string; town: string; postcode: string };

/**
 * A blank card, with the label already filled in ("Work address 1", "Work
 * address 2"…). The label is optional: a member with one set of rooms need not
 * invent a name, and one with two can type over it.
 *
 * The number is the lowest one not already taken rather than `count + 1`, so
 * removing "Work address 1" and adding another does not mint a second "Work
 * address 2" beside the one already there.
 */
export function emptyDraftFor(existingLabels: readonly string[] = []): PlaceDraft {
  const taken = new Set(existingLabels.map((l) => l.trim().toLowerCase()));
  let n = 1;
  while (taken.has(`work address ${n}`)) n += 1;
  return { label: `Work address ${n}`, addressLine: "", town: "", postcode: "" };
}

export type PlaceListHome = {
  /**
   * The address as it should READ — the district or the town, never the
   * doorstep. Null when there is nothing on file at all.
   */
  line: string | null;
  /** `isPlaceable`, decided on the server. False means no postcode and no town. */
  placeable: boolean;
  /** Their answer to "I see clients here". */
  seesPeopleHere: boolean;
  /** Access ticks for this address. Omitted where the mount does not ask. */
  access?: string[];
  /** Where this member's own address is edited, for the card to link to. The
   *  three mounts answer differently: a wizard step, the account details form,
   *  the member's record in the admin. */
  fix?: { href: string; label: string };
  /** Stored, but placing nobody — the geocoder could not find it. */
  unplacedReason?: string | null;
};

export type PlaceListWork = PlaceDraft & {
  id: string;
  /** Access ticks for this address. Omitted where the mount does not ask. */
  access?: string[];
  /** No coordinates yet, so it is stored and not yet on the map. */
  unplaced?: boolean;
  /** The admin's "View on map" link for this address
   *  (admin/record/AddressMap). Drawn under the closed card; no other mount
   *  passes it. */
  mapLinks?: ReactNode;
};

export type PlaceListSave =
  | {
      kind: "form";
      /** id of the page's one form element; every control below names it. */
      formId: string;
      /** What a card's own "Save this address" puts in `SUBMIT_FIELD` — the two
       *  form pages want to come back to different places afterwards. */
      stayValue: string;
      /** What the ADD card's button puts there, when it differs from the above.
       *  Defaults to `stayValue`. */
      addValue?: string;
    }
  | {
      kind: "async";
      busy: boolean;
      onToggleHome: (next: boolean) => void;
      /** The home address's access ticks, sent as each is pressed: the home card
       *  has no Save button, as its "sees clients here" toggle has none. */
      onHomeAccess: (next: string[]) => void;
      /** `access` is undefined where the list does not ask (`asksAccess` off),
       *  which leaves the stored ticks alone. */
      onSave: (id: string, draft: PlaceDraft, access: string[] | undefined) => Promise<boolean>;
      onRemove: (id: string) => void;
      onAdd: (draft: PlaceDraft, access: string[] | undefined) => Promise<boolean>;
    };

export type PlaceListProps = {
  home: PlaceListHome;
  places: PlaceListWork[];
  save: PlaceListSave;
  /**
   * Whether to draw the per-address access questions at all. Off for a member
   * who does not see anybody in person ("Online only" is not an accessibility
   * failure), on every mount alike: `seesInPerson` decides it.
   */
  asksAccess?: boolean;
  /** May this viewer change anything? False draws the list read-only, which is
   *  what a staff member without People write gets. */
  canWrite?: boolean;
  /**
   * Whose addresses these are, from the reader's point of view: a member reads
   * "Your home address" and "I see clients here"; a staff member reads "Their home
   * address" and "They see clients here". The only thing that differs between the
   * mounts; both readings live in ONE place so the admin cannot acquire a
   * vocabulary of its own.
   */
  voice?: "own" | "staff";
  /**
   * Is this member actually IN the directory right now — `members.directory_opt_in`.
   *
   * It decides whether "Remove" can unlist them (an unlisted member may tidy their
   * addresses down to none; a listed one may not), and whether the home card may
   * say "Published". Both are the same question, so it is one prop.
   *
   * 🛑 REQUIRED, ALONE AMONG THIS COMPONENT'S FLAGS. `canWrite`, `voice` and
   * `asksAccess` default to something safe; any default here would be a claim
   * about the world, and a mount that forgot to pass it would draw a Remove the
   * invariant refuses and a "Published" for a member with no listing.
   */
  listed: boolean;
};

/** The two readings of every sentence on the home card. */
const VOICE = {
  own: {
    heading: "Your home address",
    toggle: "I see clients here",
    /**
     * What to DO about the toggle being locked on — see `HomeCard`. It names the
     * action (add a work address to remove this), not the constraint.
     */
    onlyPlace: "add a work address to remove this",
    /**
     * The MIRROR of `onlyPlace`, on the work card's Remove — see
     * `removeWouldUnlist` in lib/work-locations.ts. Two sentences, because only one
     * fix is real at a time: where the home address can place them, ticking the box
     * above is the one press; where it cannot (no postcode and no town), only
     * another address will do.
     */
    unlockByHome: "tick “I see clients here” first",
    unlockByAdding: "add another address first",
    noPlace: "There’s no postcode or town on your address, so it can’t place you on the map.",
    nothing: "No postcode or town yet.",
  },
  staff: {
    heading: "Their home address",
    toggle: "They see clients here",
    onlyPlace: "add a work address to remove this",
    unlockByHome: "tick “They see clients here” first",
    unlockByAdding: "add another address first",
    noPlace: "There’s no postcode or town on their address, so it can’t place them on the map.",
    nothing: "No postcode or town on their record.",
  },
} as const;

const CARD = "rounded border border-border bg-surface p-4";

/** The access ticks a card shows when it is closed — the "access line". */
function accessLine(access: string[] | undefined): string | null {
  if (!access || access.length === 0) return null;
  return access.join(" · ");
}

function AccessTicks({
  scope,
  selected,
  save,
  onChange,
  disabled = false,
}: {
  scope: string;
  selected: string[];
  save: PlaceListSave;
  /** `async` mode only: the boxes are controlled, and the card they sit in
   *  decides when the answer is sent. */
  onChange?: (next: string[]) => void;
  disabled?: boolean;
}) {
  // 🛑 ONE PREFIX PER ADDRESS, from lib/work-location-form.ts. Access is asked
  // per address because that is where it is true (§78): a step-free room in
  // Clapham says nothing about the first-floor one in Soho, and one answer for
  // the person would be wrong about one of them.
  const name = (option: string): string =>
    scope === HOME_SCOPE ? `${HOME_ACCESS_PREFIX}${option}` : locationAccessName(scope, option);
  const chosen = new Set(selected);
  // `form` mode is uncontrolled for the reason PlaceFields gives: the browser
  // posts the DOM, and a tick made before hydration must survive it.
  const bind = (option: string) =>
    save.kind === "form"
      ? { defaultChecked: chosen.has(option) }
      : {
          checked: chosen.has(option),
          onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
            onChange?.(ACCESS_OPTIONS.filter((o) => (o === option ? e.target.checked : chosen.has(o)))),
        };
  return (
    <fieldset className="mt-4 border-0 p-0" disabled={disabled}>
      <legend className="kicker p-0">Access</legend>
      <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
        {ACCESS_OPTIONS.map((option) => (
          <label key={option} className="flex items-center gap-2 rounded border border-border px-3 py-2 text-caption">
            <input
              type="checkbox"
              name={save.kind === "form" ? name(option) : undefined}
              form={save.kind === "form" ? save.formId : undefined}
              {...bind(option)}
            />
            {option}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The four text boxes, identical in every card and in the add card. */
function PlaceFields({
  scope,
  draft,
  setDraft,
  save,
}: {
  scope: string;
  draft: PlaceDraft;
  /** 🛑 A FUNCTIONAL UPDATER, never a spread of captured state: a `{ ...draft }`
   *  written from a closure can land on top of a keystroke the member has already
   *  made and silently undo it (tests/unit/functional-state-updates.test.ts). */
  setDraft: (update: (prev: PlaceDraft) => PlaceDraft) => void;
  save: PlaceListSave;
}) {
  const isForm = save.kind === "form";
  const formId = isForm ? (save as Extract<PlaceListSave, { kind: "form" }>).formId : undefined;
  // 🛑 NAMED ALWAYS; CONTROLLED ONLY WHERE THE DRAFT IS THE DATA. The `name` and
  // `form` attributes are what make this markup post with scripting off.
  //
  // 🛑 `form` MODE IS UNCONTROLLED. In `async` mode the admin island READS
  // `draft` (it PATCHes with it and clears it after a save), so those inputs are
  // controlled. In `form` mode the browser posts the DOM, and the markup is usable
  // before the island hydrates: a controlled input would reset whatever the member
  // typed before the script landed to the state it MOUNTED with, a silent loss
  // (tests/e2e/account-profile-no-silent-loss.spec.ts). `defaultValue` renders
  // the same markup and leaves the member's typing alone.
  //
  // 🛑 `name` AND `form` ARE WRITTEN OUT ON EVERY INPUT, NOT SPREAD IN. The source
  // test that fails a field without `form=` cannot see through a
  // `{...field("town")}`, so the attribute has to be visible in the markup.
  const named = (key: keyof PlaceDraft) => (isForm ? locationField(scope, key) : undefined);
  /** The value binding, and the ONLY thing that differs between the two modes —
   *  `name` and `form` stay written out on every input, for the guard's sake. */
  const bind = (key: keyof PlaceDraft) => (isForm ? { defaultValue: draft[key] } : { value: draft[key] });
  const onEdit = (key: keyof PlaceDraft) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setDraft((d) => ({ ...d, [key]: value }));
  };
  // The order is the details step's: street address, town or city, postcode,
  // then the label. A work address has no country field. The postcode does not
  // fill the town in: nothing here writes into the form on the member's behalf,
  // which would trip the unsaved-changes guard over something nobody typed.
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1.5">
        <span className="field-label">Street address</span>
        <input className="field" type="text" placeholder="e.g. 14 Hollin Row" name={named("addressLine")} form={formId} {...bind("addressLine")} onChange={onEdit("addressLine")} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="field-label">Town or city</span>
        <input className="field" type="text" placeholder="e.g. London" name={named("town")} form={formId} {...bind("town")} onChange={onEdit("town")} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="field-label">Postcode</span>
        <input className="field" type="text" placeholder="e.g. SW1A 1AA" name={named("postcode")} form={formId} {...bind("postcode")} onChange={onEdit("postcode")} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="field-label">Label</span>
        <input className="field" type="text" placeholder="e.g. Clapham practice" name={named("label")} form={formId} {...bind("label")} onChange={onEdit("label")} />
      </label>
    </div>
  );
}

/**
 * The member's own address — always the first card, never removable.
 *
 * 🛑 WHILE IT IS THE ONLY PLACE, "I see clients here" IS ON AND CANNOT BE TURNED
 * OFF. This is the directory invariant (`canListInDirectory`: nobody is listed
 * with nowhere to be found) enforced in the CONTROL, so the member cannot choose
 * an invalid option. The server guard stays too, for a hand-made POST or a
 * second tab.
 *
 * 🛑 A DISABLED CHECKBOX POSTS NOTHING, so the locked state carries a hidden
 * field of the same name. `USE_HOME_SUBMITTED_FIELD` tells the route the
 * question was put, and it reads the answer with `form.has(USE_HOME_FIELD)` — so
 * a disabled box alone would post the marker and no value, which reads as an
 * explicit "no" and unpublishes the one address the member has.
 */
function HomeCard({
  home,
  save,
  asksAccess,
  canWrite,
  voice,
  lockedOn,
  listed,
}: {
  home: PlaceListHome;
  save: PlaceListSave;
  asksAccess: boolean;
  canWrite: boolean;
  voice: "own" | "staff";
  /** True while this is the only place — the control is on and inert. */
  lockedOn: boolean;
  /** In Find a therapist right now. The tag is a claim about the public site,
   *  so it cannot be answered without this. */
  listed: boolean;
}) {
  const words = VOICE[voice];
  const [sees, setSees] = useState(home.seesPeopleHere);
  // Held here as `sees` is: shown at once, sent as pressed (`async` mode only).
  const [access, setAccess] = useState(home.access ?? []);
  const line = accessLine(home.access);
  // One anchor, used by both of the card's "this address places nobody" states.
  // They are different problems — nothing to place by, and a place the geocoder
  // could not find — and they have the same fix, which is the address itself.
  const fix = home.fix ? (
    <a href={home.fix.href} className="text-primary underline underline-offset-2">
      {home.fix.label} →
    </a>
  ) : null;
  // Locked means published, whatever the record said a moment ago: a member
  // whose last work address has just been removed arrives here with `sees`
  // false and one address, and the card must show what is true after the
  // invariant is applied rather than the state that broke it.
  const on = lockedOn ? true : sees;
  return (
    <li className={CARD} data-place-card="home">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="kicker">{words.heading}</p>
        {/* 🛑 THE TAG GOES THROUGH THE SHARED RULE (`home.placeable`), never a
            direct read of `members.postcode`: a member practising in Athens is
            placeable without one.

            🛑 AND "PUBLISHED" MEANS PUBLISHED, WHICH TAKES A LISTING. The tick
            says the member sees clients at this address; only the listing puts
            it on the public site, so a member who is not listed reads "Not
            published" here. The tick still reads back unchanged, because it is
            their answer and the listing is a separate question. */}
        <span className={`tag ${listed && home.placeable && on ? "tag-good" : ""}`}>
          {!home.placeable ? "No address on file" : listed && on ? "Published" : "Not published"}
        </span>
      </div>

      <p className="mt-2 text-small text-foreground">
        {home.line ?? words.nothing}
        {home.line && home.unplacedReason && voice === "staff" && (
          <span className="text-foreground-subtle"> · Not on the map: {home.unplacedReason.toLowerCase()}</span>
        )}
        {home.line && voice === "own" && memberUnplacedLine(home.unplacedReason) && (
          <span className="text-foreground-subtle"> · {memberUnplacedLine(home.unplacedReason)}</span>
        )}
      </p>

      {/* The control is a row of the card, not a tick in a margin: "I see
          clients here" is the member's own sentence about their practice, and
          it has the footprint of a question that matters as much as adding an
          address does. */}
      <label
        className={`mt-3 flex items-center gap-3 rounded border px-4 py-3.5 text-small ${
          on ? "border-primary bg-accent/40" : "border-border"
        } ${canWrite && !lockedOn ? "cursor-pointer" : ""}`}
        data-place-home-toggle
        data-locked={lockedOn ? "1" : undefined}
      >
        <input
          type="checkbox"
          name={save.kind === "form" && !lockedOn ? USE_HOME_FIELD : undefined}
          form={save.kind === "form" ? save.formId : undefined}
          checked={on}
          disabled={lockedOn || !canWrite || (save.kind === "async" && save.busy)}
          onChange={(e) => {
            setSees(e.target.checked);
            if (save.kind === "async") save.onToggleHome(e.target.checked);
          }}
        />
        <span>
          {words.toggle}
          {/* 🛑 THE INSTRUCTION IS IN THE CONTROL'S OWN LABEL, not in a sentence
              under it, and it names the action (add a work address), not the
              reason. The highlighted card below is where it points. */}
          {lockedOn && <span className="text-foreground-muted"> · {words.onlyPlace}</span>}
        </span>
      </label>
      {/* Carries the answer a disabled box cannot post. See the note on this
          component — without it the marker below arrives with no value and the
          route reads a deliberate "no". */}
      {save.kind === "form" && lockedOn && <input type="hidden" name={USE_HOME_FIELD} value="1" form={save.formId} />}
      {save.kind === "form" && <input type="hidden" name={USE_HOME_SUBMITTED_FIELD} value="1" form={save.formId} />}

      {/* 🛑 SAYS WHAT IS MISSING, AND WHERE IT IS FIXED: an address with
          neither a postcode nor a town cannot place anybody however it is
          ticked, and the card says so whether or not anything was pressed. */}
      {!home.placeable && <p className="mt-3 text-caption text-foreground-muted">{words.noPlace} {fix}</p>}

      {/* 🛑 AND THE OTHER UNPLACED STATE GETS THE SAME LINK. An address WITH a
          postcode the geocoder could not find reads "· we couldn't find that
          postcode" in the address line. Nothing retries a geocode on its own
          (`geocodeAddress` runs on save and nowhere else), so without a way to
          act a member stays off the map for good. Same anchor, same words. */}
      {home.placeable && home.line && memberUnplacedLine(home.unplacedReason) && voice === "own" && (
        <p className="mt-3 text-caption text-foreground-muted">{fix}</p>
      )}

      {asksAccess && home.placeable && on && (
        <AccessTicks
          scope={HOME_SCOPE}
          selected={access}
          save={save}
          disabled={!canWrite || (save.kind === "async" && save.busy)}
          onChange={(next) => {
            setAccess(next);
            if (save.kind === "async") save.onHomeAccess(next);
          }}
        />
      )}
      {asksAccess && save.kind === "form" && home.placeable && (
        // Says the question was PUT. Absent, a post with no boxes reads as every
        // tick cleared and wipes answers given somewhere else.
        <input type="hidden" name={HOME_ACCESS_SUBMITTED_FIELD} value="1" form={save.formId} />
      )}
      {line && !on && <p className="mt-2 text-caption text-foreground-subtle">{line}</p>}
    </li>
  );
}

/** One work address. Closed, it is the address and its access line; open, it is
 *  the same four fields the add card carries. */
function WorkCard({
  place,
  save,
  asksAccess,
  canWrite,
  removeLocked,
}: {
  place: PlaceListWork;
  save: PlaceListSave;
  asksAccess: boolean;
  canWrite: boolean;
  /**
   * The one action that would make Remove possible, while removing this address
   * would unlist the member — see `removeWouldUnlist` in lib/work-locations.ts.
   * Null when Remove is an ordinary control.
   *
   * A STRING rather than a boolean, because which action is real depends on the
   * HOME card's state and this card cannot see it. The list owns that decision;
   * this draws it.
   */
  removeLocked: string | null;
}) {
  const [draft, setDraft] = useState<PlaceDraft>({
    label: place.label,
    addressLine: place.addressLine,
    town: place.town,
    postcode: place.postcode,
  });
  const [access, setAccess] = useState(place.access ?? []);
  const disclosure = useDisclosure();
  const open = disclosure.open;
  const line = accessLine(place.access);
  const heading = practiceLine(place.label, place.town) || "Work address";
  const address = [place.addressLine, place.town, place.postcode].filter((s) => s && s.trim()).join(", ");

  return (
    <li className={CARD} data-place-card="work">
      {/* Names the row for the save. Repeated per card: `getAll` gives the route
          the ids that were on screen, so a row deleted in another tab is skipped
          rather than resurrected. */}
      {save.kind === "form" && <input type="hidden" name={LOCATION_ID_FIELD} value={place.id} form={save.formId} />}
      <details ref={disclosure.ref} onToggle={disclosure.onToggle} className="[&>summary::-webkit-details-marker]:hidden">
        <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-2">
          <span className="min-w-0">
            <span className="block text-body">{heading}</span>
            <span className="mt-0.5 block text-caption text-foreground-muted">
              {address || "No address yet"}
              {/* 🛑 NO "YET": `geocodeAddress` runs when an address is saved and from
                  nowhere else, so an address that failed to place stays unplaced
                  until somebody edits it. The line names what to check. */}
              {place.unplaced && " · not on the map, check the postcode"}
            </span>
            {line && <span className="mt-0.5 block text-caption text-foreground-subtle">{line}</span>}
          </span>
          <span className="shrink-0 text-caption text-primary underline underline-offset-2">{open ? "Close" : "Edit"}</span>
        </summary>

        <div className="mt-4">
          <PlaceFields scope={place.id} draft={draft} setDraft={setDraft} save={save} />
          {asksAccess && (
            <AccessTicks scope={place.id} selected={access} save={save} disabled={!canWrite} onChange={setAccess} />
          )}
          {canWrite && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              {save.kind === "form" ? (
                <button type="submit" form={save.formId} name={SUBMIT_FIELD} value={save.stayValue} className="btn btn-secondary text-caption">
                  Save this address
                </button>
              ) : (
                <button
                  type="button"
                  disabled={save.busy || !(draft.postcode.trim() || draft.town.trim())}
                  onClick={() => void save.onSave(place.id, draft, asksAccess ? access : undefined).then((ok) => ok && disclosure.close())}
                  className="btn btn-secondary text-caption"
                >
                  Save this address
                </button>
              )}
              {/* Saves every OTHER card first, so tidying one address is never a
                  way to lose the correction you made to another a moment ago.

                  🛑 AND IT IS INERT WHILE REMOVING IT WOULD UNLIST THEM: the
                  invariant lives in the CONTROL. The server guard in
                  `removeWorkLocation` stays, for a second tab or a hand-made POST.

                  🛑 A DISABLED SUBMIT NEEDS NO HIDDEN TWIN, unlike the home
                  card's checkbox. An unpressed button posts nothing either way,
                  so there is no marker arriving without its value and no "no"
                  to read into the silence. */}
              {save.kind === "form" ? (
                <button
                  type="submit"
                  form={save.formId}
                  name={REMOVE_FIELD}
                  value={place.id}
                  disabled={removeLocked != null}
                  className="pm-control text-caption text-foreground-muted underline disabled:no-underline disabled:opacity-60"
                >
                  Remove
                </button>
              ) : (
                <button
                  type="button"
                  disabled={save.busy || removeLocked != null}
                  onClick={() => save.onRemove(place.id)}
                  className="pm-control text-caption text-foreground-muted underline disabled:no-underline disabled:opacity-60"
                >
                  Remove
                </button>
              )}
              {/* 🛑 THE INSTRUCTION IS BESIDE THE CONTROL, IN ITS OWN WORDS, as the
                  home card's lock does one card up: the thing that is locked is this
                  button, and the sentence that unlocks it belongs where the eye is. */}
              {removeLocked && <span className="text-caption text-foreground-muted">· {removeLocked}</span>}
            </div>
          )}
        </div>
      </details>
      {place.mapLinks && !open && <div className="mt-2">{place.mapLinks}</div>}
    </li>
  );
}

/** The dashed card at the foot: the same footprint as its peers, and it becomes
 *  the form in place. */
function AddCard({
  save,
  asksAccess,
  usedLabels,
  pointedAt,
}: {
  save: PlaceListSave;
  asksAccess: boolean;
  /** Every work address label already on the list — what the default numbers
   *  itself around. See `emptyDraftFor`. */
  usedLabels: string[];
  pointedAt: boolean;
}) {
  const [draft, setDraft] = useState<PlaceDraft>(() => emptyDraftFor(usedLabels));
  const [access, setAccess] = useState<string[]>([]);
  const disclosure = useDisclosure();
  const label = usedLabels.length > 0 ? "Add another work address" : "Add a work address";
  const addValue = save.kind === "form" ? (save.addValue ?? save.stayValue) : "";

  return (
    <li>
      {/* 🛑 IT IS DRAWN AS THE THING THE LOCK POINTS AT. While the home address
          is the only one, the home card reads "· add a work address to remove
          this", and this card takes the chosen-state border so the eye lands
          on it; it goes back to a plain dashed outline the moment a work
          address exists. */}
      <details
        ref={disclosure.ref}
        onToggle={disclosure.onToggle}
        className={`rounded border border-dashed p-4 [&>summary::-webkit-details-marker]:hidden ${
          pointedAt ? "border-primary bg-accent/40" : "border-border"
        }`}
        data-place-card="add"
        data-pointed-at={pointedAt ? "1" : undefined}
      >
        {/* The same footprint as a card, so the list reads as a list of places
            with one more slot in it rather than a list plus a link. */}
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-body text-primary pointer-fine:min-h-0">
          <span aria-hidden="true">+</span>
          {label}
        </summary>
        <div className="mt-4">
          <PlaceFields scope={NEW_LOCATION} draft={draft} setDraft={setDraft} save={save} />
          {asksAccess && <AccessTicks scope={NEW_LOCATION} selected={access} save={save} onChange={setAccess} />}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {/* "Save this address", the same words as a card's own button: they
                do the same thing, so they say the same thing. */}
            {save.kind === "form" ? (
              <button type="submit" form={save.formId} name={SUBMIT_FIELD} value={addValue} className="btn btn-secondary text-caption">
                Save this address
              </button>
            ) : (
              <button
                type="button"
                disabled={save.busy || !(draft.postcode.trim() || draft.town.trim())}
                onClick={() =>
                  void save.onAdd(draft, asksAccess ? access : undefined).then((ok) => {
                    if (!ok) return;
                    setDraft(() => emptyDraftFor([...usedLabels, draft.label]));
                    setAccess([]);
                    disclosure.close();
                  })
                }
                className="btn btn-secondary text-caption"
              >
                Save this address
              </button>
            )}
            {/* Collapses the disclosure it sits inside. With scripting off the
                card simply stays open, which is a longer page and not a broken
                one. */}
            <button type="button" onClick={disclosure.close} className="pm-control text-caption text-foreground-muted underline">
              Cancel
            </button>
          </div>
        </div>
      </details>
    </li>
  );
}

export function PlaceList({ home, places, save, asksAccess = false, canWrite = true, voice = "own", listed }: PlaceListProps) {
  const atCapacity = places.length >= MAX_WORK_LOCATIONS;
  // The invariant from the other end — see `removeWouldUnlist`. It reads the
  // same three facts the server's own guard does, so the control and the refusal
  // cannot disagree about who may press Remove.
  const wouldUnlist = removeWouldUnlist({
    optedIn: listed,
    useHome: home.seesPeopleHere,
    hasHomeLocation: home.placeable,
    workLocationCount: places.length,
  });
  // Which action is real depends on whether their own address could place them:
  // ticking a box that cannot place anybody is not a fix. Same reasoning as
  // `cannot_list` / `cannot_list_no_address` on the step's error banner.
  const removeLocked = wouldUnlist ? (home.placeable ? VOICE[voice].unlockByHome : VOICE[voice].unlockByAdding) : null;
  // 🛑 THE ONLY PLACE, SO THE ONLY ANSWER. `publishedAddressCount` is the shared
  // rule's arithmetic and this is the same question one term simpler: with no
  // work addresses, unpublishing the home address leaves zero, and zero is the
  // state `canListInDirectory` refuses. The moment a work address exists the
  // toggle is an ordinary switch again — nothing here is sticky.
  const homeIsOnlyPlace = places.length === 0;
  return (
    <ol className="flex flex-col gap-3">
      <HomeCard home={home} save={save} asksAccess={asksAccess} canWrite={canWrite} voice={voice} lockedOn={homeIsOnlyPlace} listed={listed} />
      {places.map((p) => (
        <WorkCard key={p.id} place={p} save={save} asksAccess={asksAccess} canWrite={canWrite} removeLocked={removeLocked} />
      ))}
      {canWrite &&
        (atCapacity ? (
          <li className="rounded border border-dashed border-border p-4 text-caption text-foreground-muted">
            That’s {MAX_WORK_LOCATIONS} addresses, the most a listing carries · remove one to add another
          </li>
        ) : (
          <AddCard save={save} asksAccess={asksAccess} usedLabels={places.map((p) => p.label)} pointedAt={homeIsOnlyPlace} />
        ))}
    </ol>
  );
}
