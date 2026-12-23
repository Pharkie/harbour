import { useId, useState } from "react";

import { MAX_DONATION_PENNIES, MIN_DONATION_PENNIES } from "../lib/donations";
import { poundsToPennies } from "../lib/format";
import {
  LADDER_EVENT,
  giftAidCopy,
  giftAidDeclaration,
  ladderFitsOneRow,
  ladderLabels,
  money,
  type AmountLadder,
  type GiftAidAsk,
} from "../lib/gift-aid";

// Choosing an amount to give, and — only then — offering Gift Aid.
//
// ONE component for the event booking panel and the Donate page, because the two
// forms must not diverge: the same amounts, the same wording, the same rounding.
//
// NONE IS A REAL, PRE-SELECTED CELL. The pattern this replaced was a checkbox
// that revealed the amounts, which made "give nothing" the state you got by not
// engaging rather than a choice you made. It also meant the reader had to act
// before they could see what was on offer.
//
// GIFT AID SITS UNDER THE TOTAL AND ONLY EXISTS ONCE AN AMOUNT IS CHOSEN. Someone
// who gives nothing never sees it. The label states the effect in money — what
// the gift becomes — and the mechanism second, both computed from the chosen
// amount rather than read off a table.
//
// THE DECLARATION IS NEVER PRE-TICKED. It is the donor's statement about their
// own tax position; a box we ticked for them is not a declaration.
//
// AND IT IS READ BEFORE THE TICK. The declaration's words sit under the label
// for everyone (docs/copy-style.md: consent wording the reader must see before
// ticking). Ticking then asks for whatever the Society does not hold to claim
// with: nothing from a member whose address is on file, a home address from one
// whose is not, a name too from anybody signed out (`GiftAidAsk`).

export type DonationChoiceValue = {
  /** 0 when they chose None, or the free-entry box is empty/invalid. */
  pennies: number;
  /** Whether they have ticked the Gift Aid declaration. */
  giftAid: boolean;
  /** What they typed to declare with, where asked. Empty strings otherwise. */
  declarant: { name: string; address: string; postcode: string };
  /** True while the free-entry amount is outside what a gift may be. */
  invalid: boolean;
};

export function DonationChoice({
  /** Gift Aid is only offered when the charity has an HMRC reference on file. */
  giftAidAvailable,
  giftAidAsk = "nothing",
  besideTicket = true,
  onChange,
  label = "Add a donation",
  ladder = LADDER_EVENT,
  initialPennies = 0,
}: {
  giftAidAvailable: boolean;
  /** What ticking Gift Aid asks for. The booking panel passes "address" for a
   *  guest, whose name is the booking's own field. */
  giftAidAsk?: GiftAidAsk;
  /** Beside a ticket, the offer says Gift Aid cannot be claimed on it. */
  besideTicket?: boolean;
  onChange: (v: DonationChoiceValue) => void;
  label?: string;
  /** The ask differs by context — small alongside a ticket, bigger on the page
   *  someone came to specifically — and so does what the odd cell says. The
   *  ladder carries both, and its SHAPE is derived from the labels rather than
   *  chosen per form, so the two can't be set to disagree. See lib/gift-aid.ts. */
  ladder?: AmountLadder;
  /** Which cell starts selected, in pence. 0 (None) is right beside a ticket:
   *  that reader came to book, and a pre-selected donation would be money added
   *  to their basket without asking. On the Donate page the opposite holds —
   *  they came to give, and starting at None makes them do work to reach the
   *  obvious answer. Gift Aid is unaffected: it is never pre-ticked, whatever
   *  amount starts selected, because a pre-ticked declaration is not one. */
  initialPennies?: number;
}) {
  // `selected` is the tier in pence, or null for the free-entry cell.
  const [selected, setSelected] = useState<number | null>(initialPennies);
  const [other, setOther] = useState("");
  const [giftAid, setGiftAid] = useState(false); // never pre-ticked
  const [declarant, setDeclarant] = useState({ name: "", address: "", postcode: "" });
  const otherId = useId();
  const declarationId = useId();
  const wordingId = useId();

  const otherPennies = poundsToPennies(other);
  const invalid = selected === null && other.trim() !== "" && (otherPennies < MIN_DONATION_PENNIES || otherPennies > MAX_DONATION_PENNIES);
  const pennies = invalid ? 0 : selected === null ? otherPennies : selected;

  const emit = (next: Partial<{ selected: number | null; other: string; giftAid: boolean; declarant: typeof declarant }>) => {
    const s = next.selected !== undefined ? next.selected : selected;
    const o = next.other !== undefined ? next.other : other;
    const g = next.giftAid !== undefined ? next.giftAid : giftAid;
    const oP = poundsToPennies(o);
    const bad = s === null && o.trim() !== "" && (oP < MIN_DONATION_PENNIES || oP > MAX_DONATION_PENNIES);
    const p = bad ? 0 : s === null ? oP : s;
    // Giving nothing clears any declaration: there is nothing to declare on.
    onChange({ pennies: p, giftAid: p > 0 && g, declarant: next.declarant ?? declarant, invalid: bad });
  };

  const type = (field: keyof typeof declarant, value: string) => {
    const next = { ...declarant, [field]: value };
    setDeclarant(next);
    emit({ declarant: next });
  };

  const choose = (tier: number | null) => {
    setSelected(tier);
    if (tier !== null) setOther("");
    if (tier === 0) setGiftAid(false);
    emit({ selected: tier, other: tier !== null ? "" : other, giftAid: tier === 0 ? false : giftAid });
  };

  const copy = giftAidCopy(pennies, { besideTicket });
  const labels = ladderLabels(ladder);
  const oneRow = ladderFitsOneRow(labels);

  return (
    <div className="@container">
      <div className="kicker">{label}</div>

      {/* One row while every label fits a 64px cell; otherwise the same cells in
          the same order as a two-column grid, odd one out full width. Full-height
          targets either way: 46px (or 56 stacked) on a phone; from 640px 40px
          with a mouse and 44px with a finger. */}
      <div
        role="group"
        aria-label={label}
        className={`amount-ladder mt-2 ${oneRow ? "" : "amount-ladder-stacked"}`}
        style={{ "--ladder-cells": ladder.tiers.length } as React.CSSProperties}
      >
        {ladder.tiers.map((tier, i) => {
          const isOn = tier === selected;
          return (
            <button
              key={tier === null ? "other" : tier}
              type="button"
              aria-pressed={isOn}
              onClick={() => choose(tier)}
              className={`mono flex items-center justify-center border text-caption transition-colors sm:h-11 sm:pointer-fine:h-10 ${
                oneRow ? "h-[46px]" : "h-[56px]"
              } ${
                isOn
                  ? "border-action bg-[var(--action-wash)] text-action"
                  : "border-[var(--border-control)] text-foreground-muted hover:border-foreground-subtle"
              }`}
            >
              {labels[i]}
            </button>
          );
        })}
      </div>

      {/* Other reveals one amount field, in the same row rhythm. */}
      {selected === null && (
        <div className="mt-2">
          <label htmlFor={otherId} className="sr-only">
            Donation amount in pounds
          </label>
          <div className="flex items-center gap-1.5">
            <span className="text-foreground-subtle">£</span>
            <input
              id={otherId}
              value={other}
              onChange={(e) => {
                setOther(e.target.value);
                emit({ other: e.target.value });
              }}
              inputMode="decimal"
              placeholder="0.00"
              aria-invalid={invalid || undefined}
              className="field w-[110px] py-1.5 text-right text-caption"
            />
          </div>
          {invalid && (
            <p className="mt-1.5 text-caption text-danger">
              A donation can be between {money(MIN_DONATION_PENNIES)} and {money(MAX_DONATION_PENNIES)}.
            </p>
          )}
        </div>
      )}

      {/* Gift Aid. Absent entirely until there is a gift to claim on. */}
      {giftAidAvailable && copy && (
        <div className="mt-3 border-t border-border pt-3">
          <label htmlFor={declarationId} className="flex cursor-pointer items-start gap-2.5">
            <input
              id={declarationId}
              type="checkbox"
              checked={giftAid}
              aria-describedby={wordingId}
              onChange={(e) => {
                setGiftAid(e.target.checked);
                emit({ giftAid: e.target.checked });
              }}
              className="mt-0.5 shrink-0"
            />
            <span>
              <span className="block text-caption font-medium text-foreground">{copy.label}</span>
              <span className="mt-1 block text-caption leading-[1.5] text-foreground-muted">{copy.explanation}</span>
            </span>
          </label>
          {/* The declaration itself, under the label and before the tick.
              `font-sans` because the Donate page sits in `.prose-page`, whose
              paragraphs are serif. */}
          <p id={wordingId} className="mt-2 pl-[23px] font-sans text-caption leading-[1.5] text-foreground-subtle">
            {giftAidDeclaration(pennies)}
          </p>
          {giftAid && giftAidAsk !== "nothing" && (
            <div className="mt-2.5 flex flex-col gap-2 pl-[23px]">
              {giftAidAsk === "name-and-address" && (
                <input
                  name="giftAidName"
                  autoComplete="name"
                  required
                  value={declarant.name}
                  onChange={(e) => type("name", e.target.value)}
                  placeholder="Full name"
                  aria-label="Full name"
                  className="field w-full py-2 text-caption"
                />
              )}
              <input
                name="giftAidAddress"
                autoComplete="address-line1"
                required
                value={declarant.address}
                onChange={(e) => type("address", e.target.value)}
                placeholder="Home address"
                aria-label="Home address"
                className="field w-full py-2 text-caption"
              />
              <input
                name="giftAidPostcode"
                autoComplete="postal-code"
                required
                value={declarant.postcode}
                onChange={(e) => type("postcode", e.target.value)}
                placeholder="Postcode"
                aria-label="Postcode"
                className="field w-[140px] py-2 text-caption"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
