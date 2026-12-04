import { useState, type InputHTMLAttributes } from "react";

import { penniesToPounds, poundsToPennies } from "../lib/format";

/**
 * A box for pounds and pence, stored in pennies. Every admin money field that
 * holds pennies uses this one: a ticket type's price (`TicketTierRows`, so an
 * event's Tickets tab and the create page), the journal prices (`PriceField`)
 * and the UKCP registration fee.
 *
 * 🛑 THE BOX SHOWS WHAT WAS TYPED UNTIL IT LOSES FOCUS. Pennies cannot hold
 * "7.": a box redrawn from pennies on every keystroke turns it into "7" under
 * the cursor, the point never appears, and typing 7.50 stores £750 (pasting
 * works, which is why a Playwright `fill()` cannot see it). The pennies still
 * go up on every keystroke, so a Save pressed mid-edit saves what the box
 * shows; on blur the box is redrawn from them, so "7.5" and "£7.50" settle as
 * "7.50".
 *
 * Blank is `null`. What blank means is the caller's: "Not set" for a setting;
 * for a ticket type with Free unticked, a price still to enter, which its Save
 * refuses.
 */
export function PoundsInput({
  pennies,
  onPennies,
  onBlur,
  ...rest
}: {
  pennies: number | null;
  onPennies: (pennies: number | null) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "inputMode" | "type">) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <input
      {...rest}
      inputMode="decimal"
      value={typed ?? (pennies != null ? penniesToPounds(pennies) : "")}
      onChange={(ev) => {
        setTyped(ev.target.value);
        onPennies(ev.target.value.trim() ? poundsToPennies(ev.target.value) : null);
      }}
      onBlur={(ev) => {
        setTyped(null);
        onBlur?.(ev);
      }}
    />
  );
}
