import type { ReactNode } from "react";

import { STORED_MEMBERSHIP_STATUSES, STORED_STATUS_LABEL, STRIPE_ENDS_STATUSES } from "../lib/member-status.js";
import { tierNameForSlug } from "./data";
import { inputCls, lbl } from "./field-styles";
import { LoadError } from "./useLoad";
import { useTiers } from "./useTiers";
import { moduleOn } from "../lib/modules";
import { ORG_SHORT_NAME } from "../lib/org";

// What the SOCIETY holds about them: what they pay for, whether it's current,
// when it renews, and whether the Society administers their UKCP registration.
//
// Nothing here reaches the public listing, and nothing here is a contact detail.

export type MembershipValue = {
  ukcpRegistered: boolean;
  tierSlug: string | null;
  storedStatus: string | null;
  renewalDate: string;
};

export function MembershipFields({
  value,
  onChange,
  tierEditable = true,
  stripeCollects = false,
  stripeAction,
}: {
  value: MembershipValue;
  onChange: (patch: Partial<MembershipValue>) => void;
  /** Stripe will charge this membership again (`AdminMemberFull.stripeCollects`):
   *  the picker offers no ending. */
  stripeCollects?: boolean;
  /** Drawn under the picker while Stripe collects: the record's Turn off
   *  auto-renewal, the way such a membership is ended. */
  stripeAction?: ReactNode;
  /** Picking a tier when CREATING someone is just data. On an existing member it
   *  is read-only and the Change-tier action handles it: that also moves their
   *  subscription's Price and records where they came from. */
  tierEditable?: boolean;
}) {
  // The tiers that exist, in canonical order — not a hand-written four. The
  // read-only branch below labels a tier the same way, so a member sitting on a
  // tier added last month reads its name rather than a dash.
  const { tiers, error: tiersError } = useTiers();
  // The row's own status stays offered whatever it is, so the picker never
  // shows a value it has no option for.
  const statuses = STORED_MEMBERSHIP_STATUSES.filter((st) => !stripeCollects || !STRIPE_ENDS_STATUSES.includes(st) || st === value.storedStatus);
  return (
    <>
      {moduleOn("ukcp") && (
        <label className="flex items-center gap-2 text-ui-sm sm:col-span-2">
          <input type="checkbox" checked={value.ukcpRegistered} onChange={(e) => onChange({ ukcpRegistered: e.target.checked })} />
          {`UKCP registered via the ${ORG_SHORT_NAME}`}
        </label>
      )}
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Tier</span>
        {tierEditable ? (
          <select className={inputCls} value={value.tierSlug ?? ""} onChange={(e) => onChange({ tierSlug: e.target.value || null })}>
            <option value="">—</option>
            {tiers.map((t) => (
              <option key={t.slug} value={t.slug}>{t.name}</option>
            ))}
          </select>
        ) : (
          <span className="text-ui-sm text-foreground-muted">{tierNameForSlug(tiers, value.tierSlug)}</span>
        )}
      </label>
      {/* 🛑 OUTSIDE THE `<label>`: anything inside it joins the select's
          accessible name, and a screen reader would read the picker as "Tier
          Couldn't load the tiers: HTTP 500".
          Both branches need the line: an empty picker reads as "the Society has
          no tiers", and read-only `tierNameForSlug` falls back to a dash, which
          reads as "this member is on none". */}
      <LoadError message={tiersError} />
      <div className="flex flex-col gap-1.5">
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Membership status</span>
          <select
            className={inputCls}
            value={value.storedStatus ?? ""}
            onChange={(e) => onChange({ storedStatus: e.target.value || null })}
          >
            <option value="">—</option>
            {/* The VALUE is the stored enum, written straight back to
                membership_status. The words are STORED_STATUS_LABEL's, so the raw
                value never sits beside the record's "Former member" tag. */}
            {statuses.map((st) => (
              <option key={st} value={st}>{STORED_STATUS_LABEL[st]}</option>
            ))}
          </select>
        </label>
        {/* 🛑 OUTSIDE THE `<label>`, for the reason LoadError is: inside, the
            button would join the picker's accessible name. It stands where the
            two missing options would be, because a status written here calls
            nobody and Stripe would carry on charging (`stripeCollects`). The
            action, not a sentence pointing at it (docs/copy-style.md). */}
        {stripeCollects && stripeAction && <div>{stripeAction}</div>}
      </div>
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Renewal date</span>
        <input type="date" className={inputCls} value={value.renewalDate} onChange={(e) => onChange({ renewalDate: e.target.value })} />
      </label>
    </>
  );
}
