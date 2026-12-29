import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { KV } from "./Shell";
import type { AdminContributionDetail, Me } from "./data";
import { can, opensRecord, roleCan } from "../lib/capabilities";
import { fullDate, fullDayKey, pounds } from "../lib/format";
import { REFUND_STATE_LABEL, SETTLED_OUTCOME_LABEL } from "../lib/refund-state";
import { RefundSettle } from "./RefundSettle";

// One payment's record. Reads :id from the URL. Links to the member where the
// payment came from one (a different view of the same person).
//
// ANY kind, not only donations: the list this opens from is the money list now,
// so a membership payment and an event ticket land here too. The donation-only
// facts — the fund, Gift Aid, the donor's message — are shown only where they
// mean something, rather than rendered empty against a subscription.
export function PaymentDetail({ me }: { me: Me }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [payment, setPayment] = useState<AdminContributionDetail | null | "missing">(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    fetch(`/api/donations/${id}`)
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { contribution: AdminContributionDetail } | null) => setPayment(d ? d.contribution : "missing"))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load payment"));
  }, [id, version]);

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load payment: {error}</div>;
  if (payment === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (payment === "missing") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        Payment not found.{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate("/donations")}>
          Back to payments
        </button>
      </div>
    );
  }

  const d = payment;
  const isGift = d.type === "donation";
  // A role without the whole money list arrived from one person's list, so
  // that is the way back (PaymentsList).
  const back = roleCan(me.roles, "donations", "read") || !d.memberId ? "/donations" : `/donations?member=${d.memberId}`;
  const statusCls = d.status === "Succeeded" ? "tag-good" : d.status === "Refunded" ? "" : d.status === "Failed" ? "tag-bad" : "tag-warn";

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Payments /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate(back)}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{d.amount} · {d.donor}</span>
        </span>
      </div>

      <section className="flex flex-col items-start gap-4 border-b border-border px-7 py-7 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="mb-1.5 flex flex-wrap gap-2">
            <span className={`tag ${statusCls}`}>{d.status}</span>
            {d.refund && <span className={`tag ${d.refund === "failed" ? "tag-bad" : "tag-warn"}`}>{REFUND_STATE_LABEL[d.refund]}</span>}
            {d.giftAid && <span className="tag tag-primary">Gift Aid</span>}
          </div>
          <h1 className="font-mono text-ui-page leading-none tabular-nums">{d.amount}</h1>
          {/* A gift went TO a fund, a ticket was FOR an event; everything else
              simply IS what it is. */}
          <p className="mt-1.5 text-ui text-foreground-muted">{isGift && d.fund ? `to the ${d.fund}` : d.event ? `${d.typeLabel} for ${d.event.title}` : d.typeLabel}</p>
        </div>
        <div className="text-ui-sm sm:text-right">
          <div className="text-foreground-subtle">Paid by</div>
          <div className="text-ui-section">{d.donor}</div>
          {/* A member WHEN THEY PAID, as the list says it; a guest's booking
              has a person record too, so the record is not the test. */}
          <div className="mono mt-0.5 text-ui-xs text-foreground-subtle">{d.paidAsMember ? "Member" : "Non-member"}</div>
          {/* Every role on this screen opens a person's record, the Treasurer
              included, drawn with only what it reads. */}
          {d.memberId && opensRecord(me.roles) && (
            <button type="button" onClick={() => navigate(`/people/${d.memberId}`)} className="mt-0.5 inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">
              View record →
            </button>
          )}
        </div>
      </section>

      <section className="max-w-[640px] px-7 py-6">
        <KV k="Date" v={d.date} />
        <KV k="What" v={d.typeLabel} />
        {d.event && (
          <KV
            k="Event"
            v={
              roleCan(me.roles, "events", "read") ? (
                <Link to={`/events/${d.event.id}`} className="text-primary underline-offset-2 hover:underline">
                  {d.event.title}
                </Link>
              ) : (
                d.event.title
              )
            }
          />
        )}
        {isGift && <KV k="Fund" v={d.fund ?? "—"} />}
        <KV k="Amount" v={d.amount} />
        {/* Shown only where money actually went back. A "Refunded —" row against
            every settled payment states an absence nobody asked about, and the
            status tag above already says when one was refunded. */}
        {d.refundedPennies != null && <KV k="Refunded" v={pounds(d.refundedPennies)} />}
        <KV k="Status" v={d.status} />
        {d.refund && d.refundOutstandingPennies != null && <KV k={REFUND_STATE_LABEL[d.refund]} v={pounds(d.refundOutstandingPennies)} />}
        {!d.refund && d.settled && (
          <>
            <KV k="Refund settled" v={`${fullDate(new Date(d.settled.at))} · ${d.settled.by}`} />
            <KV k="The money" v={`${SETTLED_OUTCOME_LABEL[d.settled.outcome]} · ${pounds(d.settled.pennies)}`} />
            {d.settled.reason && <KV k="Reason" v={d.settled.reason} />}
            {can(me.roles, "money", "edit") && (
              <div className="mt-4">
                <RefundSettle
                  paymentId={d.id}
                  pennies={d.settled.pennies}
                  current={d.settled}
                  actorName={me.name}
                  onDone={() => setVersion((v) => v + 1)}
                />
              </div>
            )}
          </>
        )}
        {d.refundExcessPennies != null && <KV k="Also refunded in Stripe" v={pounds(d.refundExcessPennies)} />}
        {isGift && !d.declaration && <KV k="Gift Aid" v={d.giftAid ? "Declared" : "Not declared"} />}
        <KV k="Payment ref" v={d.stripePaymentIntentId ?? "—"} mono />
        {d.refund && can(me.roles, "money", "edit") && (
          <div className="mt-4">
            <RefundSettle
              paymentId={d.id}
              pennies={d.refundOutstandingPennies ?? 0}
              editable={d.refundAmountEditable}
              actorName={me.name}
              onDone={() => setVersion((v) => v + 1)}
            />
          </div>
        )}
        {/* The declaration as the donor made it, member or guest alike: what a
            claim is filed from. Read only by a role that reads money. */}
        {isGift && d.declaration && (
          <div className="mt-6">
            <div className="kicker mb-1">Gift Aid declaration</div>
            <KV k="Declared" v={fullDate(new Date(d.declaration.declaredAt))} />
            <KV k="Name" v={d.declaration.name} />
            <KV k="Home address" v={d.declaration.address} />
            <KV k="Postcode" v={d.declaration.postcode ?? "—"} />
            <KV
              k="Claimed"
              v={
                d.declaration.claimFiledOn
                  ? `${fullDayKey(d.declaration.claimFiledOn)}${d.declaration.claimReference ? ` · ${d.declaration.claimReference}` : ""}`
                  : "Not yet"
              }
            />
            <p className="mt-3 text-ui leading-[1.5] text-foreground-muted">“{d.declaration.wording}”</p>
          </div>
        )}
        {d.message && (
          <div className="mt-4">
            <div className="kicker">Message</div>
            <p className="mt-1 text-ui leading-[1.5] text-foreground-muted">“{d.message}”</p>
          </div>
        )}
      </section>
    </div>
  );
}
