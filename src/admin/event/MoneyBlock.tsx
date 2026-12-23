import { useState } from "react";

import { pounds, shortDate } from "../../lib/format";
import { FoldGroup, LedgerFilter, MoneyRow, RecRegion, RecSection } from "../record/parts";
import type { EventMoney } from "../../lib/event-money";

// MONEY — the rail's second block (§101, kept by §147). Two totals, then the
// ledger under them.
//
// 🛑 THE EVENT KEEPS A LEDGER AND THE MEMBER RECORD HAS NONE (§128), and the
// difference is not taste. On the member record each total is already the route
// to the money: Payments and Donations both arrive at the money list filtered
// to that member. The money list takes `?member=` and `?kind=` and has no
// `?event=`, so on an event the totals lead nowhere and this is the only place
// the money is stated. If the list ever grows an event filter, delete this and
// make the totals the doors, exactly as the member record does.
//
// 🛑 THE TOTAL IS NET OF REFUNDS AND THE ROWS ARE NOT. The figure answers "what
// has this event brought in"; a row keeps the amount that was taken and says
// what came back, because a ledger that rewrote a refunded £45 to £0 would lose
// the fact that £45 was once paid.

type Chip = "all" | "tickets" | "recordings" | "donations" | "refunds";

export function MoneyBlock({ money, error, booked, capacity }: { money: EventMoney | null; error: string | null; booked: number; capacity: number | null }) {
  const [chip, setChip] = useState<Chip>("all");

  if (!money) {
    return (
      <>
        <RecRegion title="Money" />
        <p role={error ? "alert" : undefined} className={`text-ui-sm ${error ? "text-danger" : "text-foreground-subtle"}`}>
          {error ?? "Loading…"}
        </p>
      </>
    );
  }

  const refunds = money.payments.filter((p) => p.refundedPennies !== null || p.refundOwed);
  const tests: Record<Chip, (p: EventMoney["payments"][number]) => boolean> = {
    all: () => true,
    tickets: (p) => p.kind === "ticket",
    recordings: (p) => p.kind === "recording",
    donations: (p) => p.kind === "donation",
    refunds: (p) => p.refundedPennies !== null || p.refundOwed,
  };
  // A chip with nothing behind it answers a question nobody asked (§45), so a
  // zero count is not offered — the same rule the member ledger's chips follow.
  const filters = (
    [
      { key: "all", label: "All", count: money.payments.length },
      { key: "tickets", label: "Tickets", count: money.payments.filter(tests.tickets).length },
      { key: "recordings", label: "Recordings", count: money.payments.filter(tests.recordings).length },
      { key: "donations", label: "Donations", count: money.payments.filter(tests.donations).length },
      { key: "refunds", label: "Refunds", count: refunds.length },
    ] as const
  ).filter((f) => f.key === "all" || f.count > 0);
  const rows = money.payments.filter(tests[chip]);

  return (
    <>
      <RecRegion title="Money" />
      {/* A re-read after a write (tickets saved, event cancelled) can fail with
          the previous figures still on screen. Without this the totals below
          state a number that has moved, and nothing says so. */}
      {error && (
        <p role="alert" className="mb-2.5 text-ui-xs text-danger">
          {error}
        </p>
      )}
      <div className="mb-5 grid grid-cols-2 gap-2.5">
        <Total figure={String(booked)} label="Booked" sub={capacity == null ? (booked ? "unlimited places" : "none yet") : `of ${capacity} places`} />
        <Total figure={pounds(money.takenPennies)} label="Taken" sub={money.payments.length ? "net of refunds" : "nothing yet"} />
      </div>

      <RecSection count={money.payments.length} aside={money.payments.length ? `${pounds(money.takenPennies)} IN` : undefined}>
        Payments
      </RecSection>
      {money.payments.length === 0 ? (
        <p className="border border-dashed border-border px-3 py-4 text-ui-xs text-foreground-subtle">None</p>
      ) : (
        <>
          <LedgerFilter items={filters.map((f) => ({ key: f.key, label: f.label, count: f.count }))} value={chip} onChange={(k) => setChip(k as Chip)} />
          {rows.length === 0 ? (
            <p className="border border-dashed border-border px-3 py-4 text-ui-xs text-foreground-subtle">Nothing of that kind.</p>
          ) : (
            <FoldGroup>
              {rows.map((p, i) => (
                <MoneyRow
                  key={p.id}
                  first={i === 0}
                  date={shortDate(new Date(p.when))}
                  what={p.kind === "donation" ? "Donation" : p.kind === "recording" ? "Recording" : "Ticket"}
                  detail={p.who}
                  amount={pounds(p.amountPennies)}
                  // 🛑 A REFUNDED ROW SAYS SO. "succeeded" beside money that has
                  // gone back to the card is true of the original payment and a
                  // lie about the money, and disagrees with the totals above
                  // (which are net of refunds). The amount stays what was taken,
                  // because a ledger that rewrote it to zero would lose the fact
                  // that it was ever paid; the STATE is what moves.
                  // `MoneyRow` tones anything that is not succeeded or failed as a
                  // warning, which is right: a refund is neither a success nor a
                  // fault, it is a thing that happened and may need reconciling.
                  // A refund owed (Stripe refused it, or the office took the
                  // payment) says so here as well as in Reports → Sales: a
                  // member's own cancel has nobody watching when it fails.
                  state={p.refundOwed ? "refund owed" : p.refundedPennies !== null ? "refunded" : p.status}
                  note={p.refundReason ?? undefined}
                />
              ))}
            </FoldGroup>
          )}
          {/* One of the five sentences §113 keeps project-wide, and it sits
              here because this is where the donation rows are: the same £10 is
              counted in this event's takings AND in the Gift Aid a claim is
              built from, which is the double count somebody reconciling the two
              would otherwise find and not be able to explain. */}
          {money.donatedPennies > 0 && (
            <p className="mt-2 text-ui-xs text-foreground-subtle">A donation taken with a ticket is counted here and in Gift Aid.</p>
          )}
        </>
      )}
    </>
  );
}

/** One of the two figures. Not a link: unlike the member record's totals there
 *  is nowhere for these to go (see the note at the top), and a total that looks
 *  like a door and is not is worse than one that plainly states a number. */
function Total({ figure, label, sub }: { figure: string; label: string; sub: string }) {
  return (
    <div className="border border-border bg-surface p-3">
      <div className="font-mono text-[25px] leading-none tabular-nums">{figure}</div>
      <div className="kicker mt-1.5">{label}</div>
      <div className="mt-0.5 text-ui-xs text-foreground-subtle">{sub}</div>
    </div>
  );
}
