import type { Ref } from "react";

import type { AdminEventFull, TicketTier } from "../data";
import { placesLine, typeBooked, typePlacesLeft } from "../../lib/event-capacity";
import { onSaleLabel } from "../../lib/event-on-sale";
import { cateringLabel } from "../../lib/dietary";
import { saleEndTag } from "../../lib/event-sale-end";
import { londonDayKey, penniesToPounds } from "../../lib/format";
import { TICKET_AUDIENCE_LABEL, ticketAudience } from "../../lib/ticket-audience";
import { FoldGroup, RecField, RecRegion } from "../record/parts";
import { SaveButton } from "../SaveButton";
import { inputCls, Labelled, NotSet, RegionEditButton } from "./fields";
import { TicketTierRows } from "./TicketTierRows";
import { asRefundPolicy, REFUND_POLICIES, REFUND_POLICY_LABEL } from "../../lib/event-refund";

// TICKET TYPES — WHAT IT COSTS AND HOW MANY (§101, named by §108).
//
// 🛑 THE NAME IS "TICKET TYPES", NOT "SETTINGS" (§108). Everything here is about
// selling a place: whether it is on sale, how many places there are, whether a
// donation is invited alongside, and the types with their prices and who may
// buy them. Settings is the one tab name that invites everything unclassifiable
// to be dumped in it.

const audienceLabel = (t: TicketTier) => TICKET_AUDIENCE_LABEL[ticketAudience(t)];

const priceLabel = (pennies: number) => (pennies > 0 ? `£${penniesToPounds(pennies)}` : "Free");

export function TicketsTab({
  e,
  draft,
  setDraft,
  onSave,
  saving,
  saved,
  saveError,
  onEdit,
  editable,
  booked,
  bookedByType = {},
  editButtonRef,
}: {
  e: AdminEventFull;
  draft: AdminEventFull | null;
  setDraft: React.Dispatch<React.SetStateAction<AdminEventFull | null>>;
  onSave: () => void;
  saving: boolean;
  saved: boolean;
  saveError: string | null;
  onEdit: () => void;
  editable: boolean;
  /** Live tickets, for the places-left line. From the money endpoint, which is
   *  the one place that counts them, so the rail and this cannot disagree. */
  booked: number;
  /** The same count per ticket type, by the type's id, for each limited type's
   *  "N of M left". Same endpoint, same reason. */
  bookedByType?: Record<string, number>;
  /** The region's Edit…/Cancel button, where the discard dialog returns focus. */
  editButtonRef?: Ref<HTMLButtonElement>;
}) {
  // The state of the sale, as a fact rather than a switch position (§142).
  const onSale = onSaleLabel({ ...e, tierCount: e.tiers.length });
  return (
    <>
      <RecRegion
        title="Ticket types"
        action={
          editable ? <RegionEditButton ref={editButtonRef} editing={draft !== null} onClick={onEdit} /> : undefined
        }
      />

      {draft ? (
        <TicketFields
          draft={draft}
          setDraft={setDraft}
          footer={
            <SaveButton saving={saving} saved={saved} onClick={onSave}>
              Save ticket types
            </SaveButton>
          }
          footerError={saveError}
        />
      ) : (
        <>
          {/* 🛑 ON SALE IS A REAL FIELD (`bookingOpen`): it is what makes "visible
              but not yet bookable" reachable, the conference-announced-pricing-TBC
              case it exists for. */}
          {/* 🛑 THE SAME RULE AS AT A GLANCE (`onSaleLabel`), NOT A COPY OF IT: a
              copy that reads the booking switch with no date check says a green "On
              sale" on a finished event. Green only when a place can be bought. */}
          <RecField label="On sale">
            <span className={`tag ${onSale === "On sale" ? "tag-good" : ""}`}>{onSale}</span>
          </RecField>
          <RecField label="Capacity">{placesLine({ capacity: e.capacity, booked })}</RecField>
          <RecField label="Donation">
            <span className={`tag ${e.donationsEnabled ? "border-action text-action" : "text-foreground-subtle"}`}>{e.donationsEnabled ? "On" : "Off"}</span>
            <span className="text-foreground-muted">{e.donationsEnabled ? "Invited with the ticket" : "Not invited"}</span>
          </RecField>
          <RecField label="Refunds">{REFUND_POLICY_LABEL[asRefundPolicy(e.refundPolicy)]}</RecField>
          <RecField label="Catering">
            <span className={`tag ${e.catered ? "border-action text-action" : "text-foreground-subtle"}`}>{e.catered ? "On" : "Off"}</span>
            <span className="text-foreground-muted">{cateringLabel(e)}</span>
          </RecField>

          {/* NO HEADING OVER THE LIST: the region's own heading is "Ticket
              types" and the bordered table marks the list. Empty, it is one line
              that says what is missing and offers the act that fills it (§102). */}
          <div className="mt-6">
            {e.tiers.length === 0 ? (
              <div className="flex items-center gap-3.5 border border-dashed border-border bg-surface px-3.5 py-3">
                <span className="text-ui-sm text-foreground-subtle">No ticket types</span>
                {editable && (
                  <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={onEdit}>
                    + Add ticket type
                  </button>
                )}
              </div>
            ) : (
              <FoldGroup>
                {e.tiers.map((t, i) => {
                  // An early rate's last day, resolved against the event's date
                  // by the server: "Until 1 Oct", then "Ended".
                  const ends = saleEndTag(t, londonDayKey(new Date()));
                  return (
                  <div
                    key={`${t.label}-${i}`}
                    // 🛑 TWO COLUMNS ON A PHONE. Three fixed ones leave the name a
                    // few pixels at 390 wide, and a `minmax(0,1fr)` squeezes rather
                    // than overflows, so no overflow check catches it. Below sm the
                    // "who" line drops under the name and the price keeps its place.
                    className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2.5 text-[12.5px] sm:grid-cols-[minmax(0,1fr)_92px_160px] sm:gap-y-3 ${i ? "border-t border-border" : ""}`}
                  >
                    <span className="min-w-0">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 truncate font-medium">{t.label || <NotSet>Unnamed</NotSet>}</span>
                        {ends && <span className={`tag shrink-0 ${ends === "Ended" ? "text-foreground-subtle" : ""}`}>{ends}</span>}
                      </span>
                      {/* A limited type's own room, under its name rather than in
                          a fourth column: the row's columns already fill a
                          phone. The fewer of its own and the event's, so it
                          never claims a place the room has not got. */}
                      {t.maxPlaces != null && (
                        <span className="block text-ui-xs text-foreground-subtle">
                          {typePlacesLeft(t, typeBooked(bookedByType, t), { capacity: e.capacity, booked })} of {t.maxPlaces} left
                        </span>
                      )}
                    </span>
                    <span className="mono tag-value">{priceLabel(t.pricePennies)}</span>
                    <span className="col-span-2 min-w-0 truncate text-foreground-subtle sm:col-span-1">{t.eligibility?.trim() || audienceLabel(t)}</span>
                  </div>
                  );
                })}
              </FoldGroup>
            )}
          </div>
        </>
      )}
    </>
  );
}

/* ── the fields ──────────────────────────────────────────────────────────── */

/**
 * EVERY TICKET TYPES FIELD, ONCE, WHEREVER THEY ARE TYPED — the record's Ticket
 * types tab and the create page both render this and there is no second copy. The
 * reasoning is written out over `DetailsFields`: two screens authoring the
 * same fields drift apart, so there is one copy.
 *
 * `footer` is what commits these fields, if anything on this screen does. The
 * record passes its region's "Save ticket types"; the create page passes nothing,
 * because the only commit there is the one Create at the foot of the page —
 * there is no row to save a region into until it has been pressed.
 *
 * The tier table itself is `./TicketTierRows`.
 */
export function TicketFields({
  draft,
  setDraft,
  footer,
  footerError,
}: {
  draft: AdminEventFull;
  setDraft: React.Dispatch<React.SetStateAction<AdminEventFull | null>>;
  footer?: React.ReactNode;
  footerError?: string | null;
}) {
  // 🛑 FUNCTIONAL, NOT `{ ...draft, ...patch }`. `draft` is this render's value:
  // two tiers edited in one React batch would both spread the same stale object
  // and the first write would vanish with no error. A patch derived from the
  // draft passes a function, so it reads the draft it is about to replace.
  const set = (patch: Partial<AdminEventFull> | ((d: AdminEventFull) => Partial<AdminEventFull>)) =>
    setDraft((d) => (d ? { ...d, ...(typeof patch === "function" ? patch(d) : patch) } : d));

  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <label className="flex items-center gap-2 text-ui-sm">
          <input type="checkbox" checked={draft.bookingOpen} onChange={(ev) => set({ bookingOpen: ev.target.checked })} />
          On sale
        </label>
        {/* Per event, because an appeal beside a fundraising talk is welcome and
            the same box on an AGM or a bereavement workshop is not. */}
        <label className="mt-3 flex items-center gap-2 text-ui-sm">
          <input type="checkbox" checked={draft.donationsEnabled} onChange={(ev) => set({ donationsEnabled: ev.target.checked })} />
          Invite an optional donation
        </label>
        {/* Any kind of event: the Society supplies the food. Asking is nested
            under it and only drawn while it is ticked (lib/dietary.ts). */}
        <label className="mt-3 flex items-center gap-2 text-ui-sm">
          <input type="checkbox" checked={draft.catered} onChange={(ev) => set({ catered: ev.target.checked, ...(ev.target.checked ? {} : { asksDietary: false }) })} />
          Catered
        </label>
        {draft.catered && (
          <label className="mt-2 ml-6 flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={draft.asksDietary} onChange={(ev) => set({ asksDietary: ev.target.checked })} />
            Ask for dietary notes
          </label>
        )}
      </div>

      {/* 🛑 NO HINT under Capacity: the label, the number box and its
          "Unlimited" placeholder already say it all. docs/copy-style.md's test
          is to delete a hint and see whether the screen still works — it does. */}
      <Labelled label="Refunds">
        <select className={inputCls} aria-label="Refunds" value={draft.refundPolicy} onChange={(ev) => set({ refundPolicy: asRefundPolicy(ev.target.value) })}>
          {REFUND_POLICIES.map((p) => (
            <option key={p} value={p}>{REFUND_POLICY_LABEL[p]}</option>
          ))}
        </select>
      </Labelled>

      <Labelled label="Capacity">
        {/* Named, because `Labelled` is a <div> and does not associate anything:
            without this the box has no accessible name at all. */}
        <input
          type="number"
          min={0}
          className={inputCls}
          aria-label="Capacity"
          value={draft.capacity ?? ""}
          placeholder="Unlimited"
          onChange={(ev) => set({ capacity: ev.target.value === "" ? null : Number(ev.target.value) })}
        />
      </Labelled>

      <div className="sm:col-span-2">
        <TicketTierRows tiers={draft.tiers} setTiers={(next) => set((d) => ({ tiers: next(d.tiers) }))} />
      </div>

      {footer && (
        <div className="sm:col-span-2">
          {footer}
          {footerError && (
            <p role="alert" className="mt-2 text-ui-xs text-danger">
              {footerError}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
