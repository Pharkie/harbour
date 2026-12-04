import { useState } from "react";

import { DonationChoice, type DonationChoiceValue } from "./DonationChoice";
import type { DonationFund } from "../lib/donations";
import { DONATION_DEFAULT_PAGE_PENNIES, LADDER_PAGE, type GiftAidAsk } from "../lib/gift-aid";
import { pounds } from "../lib/format";

// The Donate page's give-now control — the SAME DonationChoice the event booking
// panel uses, so the amounts, the wording and the arithmetic cannot drift.
//
// It posts to the same endpoint the no-JS form posts to (/api/donate), with the
// same field names, so the server has one path to handle rather than two. The
// no-JS form is still rendered inside <noscript>: a donation form that stops
// working without JavaScript excludes people from giving, which is a worse
// failure than a plainer form.

export function DonateChoiceForm({
  fund,
  giftAidAvailable,
  giftAidAsk,
  giveLabel = "Give",
}: {
  fund: DonationFund;
  giftAidAvailable: boolean;
  giftAidAsk: GiftAidAsk;
  giveLabel?: string;
}) {
  // £25 to start, from the same module as the tiers so the default cannot come
  // to name an amount the ladder no longer offers. Beside an event ticket the
  // default stays None — see DonationChoice.
  const [gift, setGift] = useState<DonationChoiceValue>({
    pennies: DONATION_DEFAULT_PAGE_PENNIES,
    giftAid: false,
    declarant: { name: "", address: "", postcode: "" },
    invalid: false,
  });

  // `data-donate-enhanced` is what public/donate-no-js.css hides. Without a
  // bundle this ladder is furniture — the tier buttons are type="button" and
  // nothing handles them — so with scripting off the <noscript> form in
  // DonateForm.astro is the only give-now control. The attribute sits on the
  // island's own root rather than on a wrapper div, so the JS path gains no
  // element and no layout.
  return (
    <form method="POST" action="/api/donate" className="not-prose" data-donate-enhanced>
      <input type="hidden" name="fund" value={fund} />
      {/* Pence on the wire; the endpoint takes pounds, so send both rather than
          make the server guess which unit a number is in. */}
      <input type="hidden" name="amount" value={gift.pennies > 0 ? gift.pennies / 100 : ""} />
      <input type="hidden" name="giftAid" value={gift.giftAid ? "on" : ""} />

      {/* The bigger ask: this reader came here to give. */}
      {/* The declarant fields inside post themselves (giftAidName, giftAidAddress,
          giftAidPostcode), and are `required` once the box is ticked. */}
      <DonationChoice
        giftAidAvailable={giftAidAvailable}
        giftAidAsk={giftAidAsk}
        besideTicket={false}
        onChange={setGift}
        label={giveLabel}
        ladder={LADDER_PAGE}
        initialPennies={DONATION_DEFAULT_PAGE_PENNIES}
      />

      <button type="submit" disabled={gift.pennies <= 0 || gift.invalid} className="btn btn-primary mt-4">
        {/* The amount as the cells above say it ("£25"); pence only when there
            are some ("£12.50"). */}
        {gift.pennies > 0 ? `Donate ${pounds(gift.pennies)}` : "Donate"}
      </button>
    </form>
  );
}
