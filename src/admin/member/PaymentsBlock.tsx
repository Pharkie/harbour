import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { pounds } from "../../lib/format";
import { paymentStatusLabel } from "../../lib/refund-state";
import { FoldGroup, LedgerFilter, MoneyRow, RecRegion, RecSection, railDestinationClass } from "../record/parts";
import { loadJson, LoadError, loadMessage } from "../useLoad";
import type { PaymentRow } from "./types";

/** The member's payments, fetched where the role reads them (`canPayments`).
 *  The rail's Payments block and the Membership tab's Gift Aid row read them. */
export function useMemberPayments(id: string | undefined, canPayments: boolean) {
  const [payments, setPayments] = useState<PaymentRow[] | null>(null);
  const [paymentsError, setPaymentsError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (canPayments) {
      setPaymentsError(null);
      // `payments` stays null on a failure, which is the state the totals and the
      // ledger already gate on — so the counts do not resolve to zero.
      loadJson<{ payments?: PaymentRow[] }>("the payments", `/api/members/${id}/payments`)
        .then((d) => live && setPayments(d.payments ?? []))
        .catch((e: unknown) => live && setPaymentsError(loadMessage(e)));
    }
    return () => {
      live = false;
    };
  }, [id, canPayments]);
  return { payments, paymentsError };
}

/** The rail's second block: the payment totals, and on a phone, where Payments
 *  is a chosen destination, the ledger under them. */
export function PaymentsBlock({ id, payments, paymentsError, moneyInTab }: { id: string | undefined; payments: PaymentRow[] | null; paymentsError: string | null; moneyInTab: boolean }) {
  /** Which slice of the ONE ledger is showing, filtered client-side on the rows
   *  already loaded (§45). */
  const [ledger, setLedger] = useState("all");

  // Totals from the payment history.
  const paid = (payments ?? []).filter((p) => p.status === "succeeded");
  const lifetimePennies = paid.reduce((n, p) => n + p.amountPennies, 0);
  const donatedPennies = paid.filter((p) => p.type === "donation").reduce((n, p) => n + p.amountPennies, 0);
  const donationCount = paid.filter((p) => p.type === "donation").length;
  const gbp = pounds;

  /* ── The ONE ledger ───────────────────────────────────────────────────────
     Donations is a chip on it (§45), not a list of its own above Payment
     history: filtered from the same rows, it would state a single £25 gift
     four times, twice in Totals and once in each list. */
  const LEDGER_KINDS: { key: string; label: string; match: (t: string) => boolean }[] = [
    { key: "all", label: "All", match: () => true },
    { key: "subscription", label: "Membership", match: (t) => t === "subscription" || t === "registration_fee" },
    { key: "donation", label: "Donations", match: (t) => t === "donation" },
    { key: "event_ticket", label: "Events", match: (t) => t === "event_ticket" },
  ];
  const all = payments ?? [];
  const ledgerFilters = LEDGER_KINDS.map((k) => ({ key: k.key, label: k.label, count: all.filter((p) => k.match(p.type)).length }))
    // A chip for a kind this person has none of answers a question nobody asked.
    .filter((f) => f.key === "all" || f.count > 0);
  const ledgerRows = all.filter((p) => (LEDGER_KINDS.find((k) => k.key === ledger) ?? LEDGER_KINDS[0]!).match(p.type));

  // 🛑 THE RAIL CARRIES TOTALS, NOT THE LEDGER (§128). The
  // list the totals count, under them, would be the same money
  // twice in one column. A record answers "has she paid"; it is
  // not where you audit a ledger.
  //
  // ONE DOM NODE, TWO HOMES, TWO DEPTHS. On a desktop this
  // is the rail's second block and it stops at the totals. On a
  // phone, where the rail does not exist, Payments is the CHOSEN
  // destination (§55) and that destination is the click-through, so
  // the rows belong there. `moneyInTab` is the difference, and it
  // is why there is only one of these in the DOM.
  //
  // 🛑 `lg`, NOT `xl`: the chooser that offers this on a phone is
  // `lg:hidden`, so anything later than `lg` here leaves a band of
  // widths with no route to a member's money at all.
  // railDestinationClass owns the number; see RECORD_NARROW_MEDIA.
  return (
    <div className={railDestinationClass(moneyInTab)}>
      <RecRegion title="Payments" />
      {payments === null ? (
        // 🛑 THE ERROR REPLACES THE WHOLE BLOCK, and it has to. A
        // `[]` fallback is not an absence of figures, it is the
        // figures: a "0" over Payments, "Nothing paid yet", "£0 IN"
        // beside the ledger head, and "Not declared" against Gift
        // Aid, each a sentence about somebody's money that nobody
        // read a payment to write.
        paymentsError ? (
          <LoadError message={paymentsError} className="text-ui-sm text-danger" />
        ) : (
          <div className="text-ui-sm text-foreground-subtle">Loading…</div>
        )
      ) : (
        <>
          <div className={`grid grid-cols-2 gap-2.5 ${moneyInTab ? "mb-5" : ""}`}>
            {/* §128 routes this total to all of this member's payments:
                /donations is ONE money list with a kind filter, headed
                Payments and carrying every contribution type (#216), so
                unfiltered it is all of this member's money, which is what
                this total counts. 🛑 Never point it at a donations-only
                list, which would label subscriptions "Donations". */}
            {/* A link only when there is something behind it, same rule
                as the Donations total below: on a member who has never
                paid, "All payments →" arrives at an empty list. */}
            {paid.length > 0 ? (
              <Link to={`/donations?member=${id}`} className="block border border-border bg-surface p-3 text-left no-underline text-foreground hover:border-strong">
                <div className="font-mono text-[25px] leading-none tabular-nums">{paid.length}</div>
                <div className="kicker mt-1.5">Payments</div>
                <div className="mt-0.5 text-ui-xs text-foreground-subtle">{gbp(lifetimePennies)} lifetime</div>
                <div className="mt-1 text-ui-xs text-primary">All payments →</div>
              </Link>
            ) : (
              <div className="block border border-border bg-surface p-3 text-left">
                <div className="font-mono text-[25px] leading-none tabular-nums">0</div>
                <div className="kicker mt-1.5">Payments</div>
                <div className="mt-0.5 text-ui-xs text-foreground-subtle">Nothing paid yet</div>
              </div>
            )}
            {/* The donations list takes ?member= and arrives filtered to
                this person, which is exactly the shape §128 describes.

                🛑 A LINK ONLY WHEN THERE IS SOMETHING BEHIND IT. On a
                member who has never given, "All donations →" arrives at
                an empty filtered list, a control that answers a
                question nobody asked: the same rule that drops a
                zero-count filter chip (§45). */}
            {/* 🛑 `&kind=donation` IS LOAD-BEARING: the list carries every
                kind (#216), so without it this total, which counts gifts,
                arrives at a list holding the member's subscription too, a
                total that names a subset and then shows the superset
                (§45). */}
            {donationCount > 0 ? (
              <Link to={`/donations?member=${id}&kind=donation`} className="block border border-border bg-surface p-3 text-left no-underline text-foreground hover:border-strong">
                <div className="font-mono text-[25px] leading-none tabular-nums">{gbp(donatedPennies)}</div>
                <div className="kicker mt-1.5">Donations</div>
                <div className="mt-0.5 text-ui-xs text-foreground-subtle">{donationCount} {donationCount === 1 ? "gift" : "gifts"}</div>
                <div className="mt-1 text-ui-xs text-primary">All donations →</div>
              </Link>
            ) : (
              <div className="block border border-border bg-surface p-3 text-left">
                <div className="font-mono text-[25px] leading-none tabular-nums">—</div>
                <div className="kicker mt-1.5">Donations</div>
                <div className="mt-0.5 text-ui-xs text-foreground-subtle">No gifts</div>
              </div>
            )}
          </div>

          {/* The ledger, on the phone destination only — see above. */}
          {moneyInTab && (
          <>
          <RecSection count={payments.length} aside={`${gbp(lifetimePennies)} IN`}>Payment history</RecSection>
          <LedgerFilter items={ledgerFilters} value={ledger} onChange={setLedger} />
          {ledgerRows.length === 0 ? (
            <p className="border border-dashed border-border px-3 py-4 text-ui-xs text-foreground-subtle">Nothing of that kind.</p>
          ) : (
            <FoldGroup>
              {ledgerRows.map((p, i) => (
                <MoneyRow
                  key={p.id}
                  first={i === 0}
                  date={p.when}
                  what={p.label}
                  amount={gbp(p.amountPennies)}
                  state={paymentStatusLabel(p.status, p.refund)}
                  // A plain <a>, so the /admin basename is spelled out,
                  // the same convention as the history ledger's hrefs.
                  // Not the hash form (`#/donations/…`): under a
                  // BrowserRouter that is a dead click.
                  href={p.type === "donation" ? `/admin/donations/${p.id}` : undefined}
                />
              ))}
            </FoldGroup>
          )}
          {/* §135: the sentence sits HERE, under the phone's ledger,
              because this is where the donation rows are. Its other
              home is the Gift Aid field on Membership. It has to sit
              next to the thing it corrects, never under a pair of
              totals with nothing about Gift Aid near it. */}
          {donationCount > 0 && (
            <p className="mt-2 text-ui-xs text-foreground-subtle">
              {/* `&kind=donation` for the same reason as the Donations
                  total: "the gifts" must not arrive at a list carrying
                  this member's subscription (#216). */}
              Declared Gift Aid is not claimed Gift Aid. <Link to={`/donations?member=${id}&kind=donation`}>See the gifts</Link>
            </p>
          )}
          </>
          )}
        </>
      )}
    </div>
  );
}
