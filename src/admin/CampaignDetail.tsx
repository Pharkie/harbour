import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { campaignDate } from "./EmailsList";
import { downloadCsv } from "./download";
import { ListSearchBar } from "./ListSearchBar";
import { toggleIn } from "./ListLayout";
import type { AdminCampaignDetail } from "./data";
import { useConfirm } from "./useConfirm";

const RECIP_PAGE = 25;

// Campaign record — what was sent, to whom, and what happened: the message as
// the office wrote it (wrapped in the branded template + unsubscribe footer at
// send time), the audience/delivery stats, and the per-recipient outcomes.
// Recipient names link to the member record. GET /api/campaigns/:id.
//
// 🛑 A RECIPIENT'S ROW SAYS WHETHER IT REACHED THEM, NOT WHAT THEY DID WITH IT.
// Clicks and bookings are the campaign's counts above, never per person
// (decision 7, #817): the payload does not carry them, and
// a clicked message arrives here as delivered (lib/campaign-outcome.ts).

// Recipient lifecycle → tag tone. Queued is the dormant-SES state (recorded,
// not delivered); bounce/complaint/failure are the ones needing attention.
const STATUS_TAG: Record<string, string> = {
  queued: "",
  suppressed: "",
  sent: "tag-good",
  delivered: "tag-good",
  bounced: "tag-bad",
  complained: "tag-bad",
  failed: "tag-bad",
};

// At phone width the email goes under the name, whole and wrapping, so each row
// still says who it went to: three columns of 375px left every address cut off
// before its domain.
/** An address that breaks after its @ when it must, so a long one wraps to
 *  "someone@" over "example.org" rather than splitting the domain. */
function breakableEmail(email: string) {
  const at = email.lastIndexOf("@");
  if (at < 0) return email;
  return (
    <>
      {email.slice(0, at + 1)}
      <wbr />
      {email.slice(at + 1)}
    </>
  );
}

const RECIP_COLS = "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 sm:grid-cols-[1.4fr_1.6fr_0.8fr]";

export function CampaignDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [campaign, setCampaign] = useState<AdminCampaignDetail | null | "missing">(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const [error, setError] = useState<string | null>(null);
  // Recipient list: collapsed by default (the rollup matters more than 1,000+ rows).
  const [showRecipients, setShowRecipients] = useState(false);
  const [rq, setRq] = useState("");
  const [rStatus, setRStatus] = useState<string[]>([]);
  const [rPage, setRPage] = useState(0);

  useEffect(() => {
    fetch(`/api/campaigns/${id}`)
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { campaign: AdminCampaignDetail } | null) => setCampaign(d ? d.campaign : "missing"))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load campaign"));
  }, [id]);

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load campaign: {error}</div>;
  if (campaign === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (campaign === "missing") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        Campaign not found.{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate("/emails")}>
          Back to emails
        </button>
      </div>
    );
  }

  const c = campaign;
  const stats: { label: string; value: string }[] = [
    { label: "Recipients", value: String(c.recipientCount) },
    { label: "Suppressed", value: String(c.suppressedCount) },
    { label: "Delivered", value: c.sent ? String(c.sent) : "—" },
    { label: "Clicked", value: c.clicked ? String(c.clicked) : "—" },
    { label: "Booked", value: c.booked ? String(c.booked) : "—" },
  ];

  // Recipient list — searchable, status-filtered, paged (it can run to 1,000+).
  const recipStatuses = [...new Set(c.recipients.map((r) => r.status))];
  const rNeedle = rq.trim().toLowerCase();
  const filteredRecips = c.recipients.filter(
    (r) =>
      (rStatus.length === 0 || rStatus.includes(r.status)) &&
      (rNeedle === "" || `${r.name ?? ""} ${r.email}`.toLowerCase().includes(rNeedle)),
  );
  const recipPages = Math.max(1, Math.ceil(filteredRecips.length / RECIP_PAGE));
  const recipPage = Math.min(rPage, recipPages - 1);
  const pageRecips = filteredRecips.slice(recipPage * RECIP_PAGE, recipPage * RECIP_PAGE + RECIP_PAGE);

  // The rows the filter shows, built and recorded by the server
  // (services/campaigns.ts).
  const exportRecipients = () => {
    setExportError(null);
    downloadCsv(`/api/campaigns/${c.id}/recipients-export`, { ids: filteredRecips.map((r) => r.id) }).catch((e: unknown) =>
      setExportError(e instanceof Error ? e.message : "Export failed"),
    );
  };

  /** Confirm in words that name the thing: a list of drafts all look alike, and
   *  "Are you sure?" is not something you can check before opening it. */
  const remove = async () => {
    if (
      !(await confirm({
        title: `Delete the draft “${c.subject}”`,
        facts: ["Nothing restores it."],
        confirmLabel: "Delete the draft",
        cancelLabel: "Keep it",
      }))
    )
      return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const r = await fetch(`/api/campaigns/${c.id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      navigate("/emails");
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Couldn’t delete the draft.");
      setDeleting(false);
    }
  };

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Emails /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/emails")}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{c.subject}</span>
        </span>
      </div>

      <section className="border-b border-border px-7 py-6">
        <div className="flex flex-wrap items-center gap-2">
          <span className="tag">{c.segment}</span>
          <span className={`tag capitalize ${c.status === "sent" ? "tag-good" : c.status === "failed" ? "tag-bad" : ""}`}>{c.status}</span>
        </div>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="font-serif text-ui-page font-semibold leading-tight">{c.subject}</h1>
            <p className="mt-1 text-ui-sm text-foreground-subtle">
              Sent {campaignDate(c.sentAt)}
              {c.sentBy ? ` by ${c.sentBy}` : ""}
            </p>
          </div>
          {/* Drafts only. A sent campaign has no delete, because the row is the
              record of what members received — the service refuses it too, so a
              hidden button is not the only thing standing in the way. */}
          {c.status === "draft" && (
            <button
              type="button"
              disabled={deleting}
              onClick={() => void remove()}
              className="btn btn-ghost shrink-0 px-3 py-1.5 text-ui-xs"
            >
              {deleting ? "Deleting…" : "Delete draft"}
            </button>
          )}
        </div>
        {deleteError && (
          <p role="alert" className="mt-2 text-ui-xs text-danger">
            {deleteError}
          </p>
        )}
      </section>

      {/* Five figures: two to a row at phone width, the fifth across both, so
          no empty cell shows the border colour as a grey hole. */}
      <section className="grid grid-cols-2 gap-px border-b border-border bg-border sm:grid-cols-5">
        {stats.map((s) => (
          <div key={s.label} className="bg-surface px-4 py-3 last:col-span-2 sm:last:col-span-1">
            <div className="kicker">{s.label}</div>
            <div className="mt-0.5 font-mono text-ui-page tabular-nums">{s.value}</div>
          </div>
        ))}
      </section>

      <section className="grid gap-6 border-b border-border px-7 py-6 lg:grid-cols-2">
        <div className="min-w-0">
          <h2 className="kicker">Message</h2>
          {/* A button's link is in the text as a bare URL, which `pre-wrap` never
              breaks: at phone width it ran off the page. */}
          <div className="mt-3 whitespace-pre-wrap rounded border border-border bg-recessed p-5 text-ui leading-[1.6] [overflow-wrap:anywhere]">
            {c.messageText || <span className="text-foreground-subtle">No message recorded.</span>}
          </div>
          <p className="mt-2 text-ui-xs">
            <a href={`/emails/view/${c.id}`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">
              Open in a new tab ↗
            </a>
          </p>
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="kicker">What was sent</h2>
          </div>
          {/* allow-same-origin for the same Brave-shields reason as the system-email
              preview: an opaque-origin iframe's image fetches read as third-party
              and the logo renders broken. No allow-scripts. */}
          <iframe title="Sent email" src={`/emails/view/${c.id}`} sandbox="allow-same-origin" className="h-[560px] w-full rounded border border-border bg-white" />
        </div>
      </section>

      <section className="px-7 py-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="kicker">Recipients · {c.recipients.length}</h2>
          {c.recipients.length > 0 && (
            <div className="flex items-center gap-3">
              <button type="button" onClick={exportRecipients} className="btn btn-ghost px-3 py-1.5 text-ui-xs">Export CSV</button>
              {exportError && <span className="text-ui-xs text-danger">{exportError}</span>}
              <button type="button" onClick={() => setShowRecipients((v) => !v)} className="inline-flex min-h-11 items-center text-ui-xs text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">
                {showRecipients ? "Hide recipients" : `Show ${c.recipients.length} recipients`}
              </button>
            </div>
          )}
        </div>

        {c.recipients.length === 0 ? (
          <p className="py-4 text-ui-sm text-foreground-subtle">No recipients recorded for this campaign.</p>
        ) : !showRecipients ? (
          <p className="mt-2 text-ui-xs text-foreground-subtle">
            {c.recipientCount} sent · {c.suppressedCount} suppressed.
          </p>
        ) : (
          <div className="mt-3">
            <div className="-mx-7">
              <ListSearchBar value={rq} onChange={(v) => { setRq(v); setRPage(0); }} label="Filter recipients" placeholder="⌕  Filter recipients by name or email…" />
            </div>
            {recipStatuses.length > 1 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {recipStatuses.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => { setRStatus((p) => toggleIn(p, s)); setRPage(0); }}
                    aria-pressed={rStatus.includes(s)}
                    className={`rounded-full border px-2.5 py-0.5 text-ui-xs capitalize transition-colors ${rStatus.includes(s) ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] text-foreground-subtle hover:bg-hover"}`}
                  >
                    {s} · {c.recipients.filter((r) => r.status === s).length}
                  </button>
                ))}
              </div>
            )}

            <div className="mt-3 text-ui-sm">
              <div className={`col-head ${RECIP_COLS} border-b border-border py-2`}>
                <span>Member</span>
                <span className="hidden sm:block">Email</span>
                <span>Status</span>
              </div>
              {pageRecips.map((r) => (
                <div key={r.id} className={`${RECIP_COLS} border-b border-border py-2`}>
                  <span className="min-w-0 break-words sm:truncate">
                    {r.memberId ? (
                      <Link to={`/people/${r.memberId}`} className="text-foreground underline-offset-2 hover:text-primary hover:underline">
                        {r.name ?? r.email}
                      </Link>
                    ) : (
                      <span className="text-foreground-muted">{r.name ?? "—"}</span>
                    )}
                    <span className="mono mt-0.5 block text-ui-xs text-foreground-subtle [overflow-wrap:anywhere] sm:hidden">{breakableEmail(r.email)}</span>
                  </span>
                  <span className="mono hidden truncate text-ui-xs text-foreground-subtle sm:block">{r.email}</span>
                  <span><span className={`tag capitalize ${STATUS_TAG[r.status] ?? ""}`}>{r.status}</span></span>
                </div>
              ))}
              {filteredRecips.length === 0 && <p className="py-4 text-ui-sm text-foreground-subtle">No recipients match this filter.</p>}
            </div>

            {recipPages > 1 && (
              <div className="mt-3 flex items-center justify-between text-ui-xs text-foreground-subtle">
                <span>{filteredRecips.length} recipient(s) · page {recipPage + 1} of {recipPages}</span>
                <span className="flex gap-2">
                  <button type="button" disabled={recipPage === 0} onClick={() => setRPage((p) => Math.max(0, p - 1))} className="btn btn-ghost px-3 py-1 text-ui-xs">Prev</button>
                  <button type="button" disabled={recipPage >= recipPages - 1} onClick={() => setRPage((p) => Math.min(recipPages - 1, p + 1))} className="btn btn-ghost px-3 py-1 text-ui-xs">Next</button>
                </span>
              </div>
            )}
          </div>
        )}
      </section>
      {confirmDialog}
    </div>
  );
}
