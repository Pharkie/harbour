import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { can, opensRecord } from "../lib/capabilities";
import { CLIENT_SUPERVISION_HOURS_MIN, CPD_CATEGORY_OF_TYPE, CPD_MIN_FIVE_YEAR, clientSupervisionHours } from "../lib/cpd";
import { pounds, shortDate, shortDayKey } from "../lib/format";
import { cleanActivityTypes, CPD_MIN_FIVE_YEAR_CATEGORY_A, CPD_MIN_FIVE_YEAR_TYPES, RENEWAL_KIND_LABELS, type FiveYearFlag } from "../lib/reaccreditation";
import { supervisionDates, UKCP_ROUND_LABELS } from "../lib/registration-cycle";
import { REG_STATUS_TAG, REG_STATUS_LABEL_STAFF } from "../lib/registration-status";

import { type AccreditationView, type AdminMemberFull, type Me } from "./data";
import { EvidenceViewer, type EvidenceFile } from "./EvidenceViewer";
import { useConfirm } from "./useConfirm";
import { fileDropRef } from "../lib/file-drop";
import { inputCls } from "./field-styles";
import { ORG_SHORT_NAME } from "../lib/org";

const round1 = (n: number) => Math.round(n * 10) / 10;

// A section header carrying a prominent pass/flag badge — the officer scans these
// top to bottom: all green = nothing to review. `ok` undefined → no badge (the
// section is informational, e.g. UKCP identity).
function Section({ title, ok, okLabel = "No issues", flagLabel = "Review", children }: { title: string; ok?: boolean; okLabel?: string; flagLabel?: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-border py-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="kicker">{title}</h2>
        {ok !== undefined && (
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-ui-xs font-medium ${ok ? "bg-good/10 text-good" : "bg-primary/10 text-primary"}`}>
            <span className="text-ui leading-none">{ok ? "✓" : "!"}</span>
            {ok ? okLabel : flagLabel}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

// A headline figure: the number large (it's what the reviewer needs), label small,
// and under it any caveat on the figure itself.
function Figure({ value, label, flag, sub }: { value: string; label: string; flag?: boolean; sub?: string }) {
  return (
    <div>
      <div className={`font-mono text-ui-page leading-none tabular-nums ${flag ? "text-primary" : "text-foreground"}`}>{value}</div>
      <div className="kicker mt-1.5">{label}</div>
      {sub && <div className="mt-1 text-ui-xs text-foreground-subtle">{sub}</div>}
    </div>
  );
}

// A labelled fact (provider, policy no., …) — scans horizontally in a wrap row.
// `flag`: an answer the officer should look at, marked as the screen's other
// flags are. It never blocks.
function Fact({ label, value, flag }: { label: string; value: string; flag?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="kicker">{label}</div>
      <div className={`truncate text-ui ${flag ? "font-medium text-primary" : "text-foreground"}`}>{flag ? `! ${value}` : value}</div>
    </div>
  );
}

/** One five-year flag as a row: what is checked, and the figure, ticked or
 *  flagged. */
function FlagRow({ flag, last }: { flag: FiveYearFlag | undefined; last: boolean }) {
  if (!flag) return null;
  const met = flag.status === "met";
  return (
    <div className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5 text-ui-sm ${last ? "" : "border-b border-border"}`}>
      <span className="text-foreground">{flag.label}</span>
      <span className={`text-ui-xs ${met ? "text-good" : "font-medium text-primary"}`}>{met ? "✓" : "!"} {flag.detail}</span>
    </div>
  );
}

/** One of a five-year re-accreditation's five years of CPD: a summary year,
 *  or the year itemised above. `thin`: entered by hand under the year's minimum. */
type FiveYearRow = {
  year: number;
  periodLabel: string;
  source: "renewal" | "entered" | "missing" | "detailed";
  categoryA: number;
  categoryB: number;
  total: number;
  activityTypes: number[];
  thin: boolean;
};

/** Activity types as the member's form writes them: "A1 A2 B7". */
const typeCodes = (types: number[]): string => types.map((t) => CPD_CATEGORY_OF_TYPE(t) ?? String(t)).join(" ");

/** The five years, oldest first. A table from `sm`; below it each year is two
 *  lines, because five columns at phone width squeeze each year's dates onto
 *  four. */
function FiveYears({ rows, memberId }: { rows: FiveYearRow[]; memberId: string }) {
  const source = (y: FiveYearRow) =>
    y.source === "renewal" ? (
      <Link to={`/people/${memberId}/renewals/${y.year}`} className="text-primary no-underline hover:underline">From their renewal</Link>
    ) : y.source === "entered" ? (
      "Entered by hand"
    ) : y.source === "detailed" ? (
      "Itemised above"
    ) : (
      <span className="text-primary">Not entered</span>
    );
  const hours = (y: FiveYearRow, n: number) => (y.source === "missing" ? "—" : `${n}h`);
  return (
    <>
      <ul className="mb-4 border-t border-border sm:hidden">
        {rows.map((y) => (
          <li key={y.year} className="border-b border-border py-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-ui-sm text-foreground">{y.periodLabel}</span>
              <span className={`mono text-ui-xs ${y.thin ? "text-primary" : ""}`}>{hours(y, y.total)}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-ui-xs text-foreground-subtle">
              <span>{source(y)}</span>
              {y.source !== "missing" && <span>A {y.categoryA}h · B {y.categoryB}h</span>}
              {y.activityTypes.length > 0 && <span>Types {typeCodes(y.activityTypes)}</span>}
            </div>
          </li>
        ))}
      </ul>
      <table className="mb-4 hidden w-full border-collapse text-ui-sm sm:table">
        <thead>
          <tr className="border-b border-border text-left">
            <th className="col-head py-2 pr-3">Year</th>
            <th className="col-head px-2 py-2 text-right">Category A</th>
            <th className="col-head px-2 py-2 text-right">Category B</th>
            <th className="col-head px-2 py-2 text-right">Total</th>
            <th className="col-head py-2 pl-2 text-right">Types</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((y) => (
            <tr key={y.year} className="border-b border-border align-top">
              <td className="py-2 pr-3">
                <div className="text-foreground">{y.periodLabel}</div>
                <div className="text-ui-xs text-foreground-subtle">{source(y)}</div>
              </td>
              <td className="mono px-2 py-2 text-right text-ui-xs">{hours(y, y.categoryA)}</td>
              <td className="mono px-2 py-2 text-right text-ui-xs">{hours(y, y.categoryB)}</td>
              <td className={`mono px-2 py-2 text-right text-ui-xs ${y.thin ? "text-primary" : ""}`}>{hours(y, y.total)}</td>
              <td className="mono whitespace-nowrap py-2 pl-2 text-right text-ui-xs">{y.activityTypes.length > 0 ? typeCodes(y.activityTypes) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** What "Email for approval" just did. */
type ApprovalOutcome = { emailed: true } | { emailed: false; reason: "no_address" | "not_sent"; url: string };

/** What "Email for approval" just did: emailed, or, only when Harbour could not
 *  email it, why not and the link to pass on. */
function ApprovalResult({ outcome, to }: { outcome: ApprovalOutcome | undefined; to: string | null }) {
  if (!outcome) return null;
  return (
    <p className="mt-2 text-ui-xs text-foreground-muted">
      {outcome.emailed ? (
        <>Emailed to {to}</>
      ) : (
        <>
          {outcome.reason === "no_address" ? "No email address." : "Couldn't send."} Link:{" "}
          <a href={outcome.url} target="_blank" rel="noreferrer" className="mono break-all text-primary no-underline hover:underline">
            {outcome.url}
          </a>
        </>
      )}
    </p>
  );
}

// One member's renewal for one registration year — the Registration Officer's
// review surface. Reached from the member's renewals list or the UKCP-renewals
// queue; deep-linkable at /admin/people/:id/renewals/:year. Separate from the
// member profile (identity/access) on purpose: reviewing a year's UKCP renewal
// is its own operation. Evidence is read inline; the decision (approve / query)
// lives here, because approving needs the evidence in front of you.
export function MemberRenewal({ me }: { me: Me }) {
  const { id, year } = useParams();
  const navigate = useNavigate();
  const [member, setMember] = useState<Pick<AdminMemberFull, "name" | "first" | "last"> | null>(null);
  const [accred, setAccred] = useState<AccreditationView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  /** 🛑 A FAILED LOAD IS NOT AN ABSENT RENEWAL. Read as "nothing filed", a 403
   *  or a 500 would have the screen say "No renewal found for <name> for
   *  <year>" — a statement about somebody's accreditation, made on the strength
   *  of a request that never arrived. The route says nothing with a 200 and
   *  `submission: null` when there is genuinely nothing, so every non-2xx here is
   *  a failure. */
  const [renewalError, setRenewalError] = useState<string | null>(null);
  /** What the last "Email for approval" did, per arrangement: emailed, or the
   *  link to pass on because Harbour could not email it. */
  const [approval, setApproval] = useState<Record<string, ApprovalOutcome>>({});
  const [reviewNote, setReviewNote] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [querying, setQuerying] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [itemBody, setItemBody] = useState("");
  const [itemVisible, setItemVisible] = useState(false);
  const [itemBusy, setItemBusy] = useState(false);
  const [itemError, setItemError] = useState<string | null>(null);
  const itemFileRef = useRef<HTMLInputElement>(null);

  const canReview = can(me.roles, "person.ukcp-file", "edit");
  // The name opens the record for every role that opens one (`opensRecord`),
  // the Registration officer included.
  const canOpenRecord = opensRecord(me.roles);

  // Focus the note when the query box is revealed (replaces autoFocus).
  useEffect(() => { if (querying) noteRef.current?.focus(); }, [querying]);

  useEffect(() => {
    let live = true;
    setRenewalError(null);
    // The member's NAME comes with the renewal: the Registration officer cannot
    // read the People record. One request, so the name cannot fail on its own; it
    // is null only for an id that is no one, where there is no renewal either.
    fetch(`/api/members/${id}/renewals/${year}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { submission: AccreditationView | null; member: { name: string; first: string; last: string } | null }) => {
        if (!live) return;
        setAccred(d.submission);
        setMember(d.member);
        setLoaded(true);
      })
      .catch((e: unknown) => { if (live) { setRenewalError(`Couldn’t load the ${year} renewal: ${e instanceof Error ? e.message : "no response"}`); setLoaded(true); } });
    return () => { live = false; };
  }, [id, year]);

  // 🛑 THE RE-READ AFTER A DECISION keeps the record on screen and states a
  // failure over it. Clearing `accred` on a failed refresh would replace the
  // review with "No renewal found" just after the approval landed.
  const refreshAccred = () =>
    fetch(`/api/members/${id}/renewals/${year}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { submission: AccreditationView | null }) => {
        setAccred(d.submission);
        setRenewalError(null);
      })
      .catch((e: unknown) => setRenewalError(`Couldn’t re-read the ${year} renewal: ${e instanceof Error ? e.message : "no response"}`));

  // Issue a confirmation link for one supervision arrangement (each supervisor
  // confirms their own block) and email it to them. The link itself comes back
  // only when Harbour could not email it: with it on this screen the officer
  // could confirm on the supervisor's behalf.
  const requestApproval = async (arrangementId: string) => {
    const r = await fetch(`/api/accreditation/supervision/${arrangementId}/request`, { method: "POST" });
    if (!r.ok) return;
    const d: { emailed: true } | { emailed: false; reason: "no_address" | "not_sent"; path: string } = await r.json();
    const outcome: ApprovalOutcome = d.emailed ? { emailed: true } : { emailed: false, reason: d.reason, url: new URL(d.path, window.location.origin).href };
    setApproval((m) => ({ ...m, [arrangementId]: outcome }));
    await refreshAccred();
  };

  // Registration Officer decision. Approve (no note), or Query — which emails the
  // member the note and keeps the renewal in the queue. There's no reject: an
  // unapproved renewal simply stays awaiting approval.
  const review = async (decision: "approved" | "queried") => {
    if (!accred || (decision === "queried" && !reviewNote.trim())) return;
    setReviewBusy(true);
    try {
      const r = await fetch(`/api/accreditation/${accred.id}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, note: decision === "queried" ? reviewNote.trim() : undefined }),
      });
      if (r.ok) {
        setReviewNote("");
        setQuerying(false);
        await refreshAccred();
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const payFee = async () => {
    if (!accred) return;
    setReviewBusy(true);
    try {
      const r = await fetch(`/api/accreditation/${accred.id}/fee`, { method: "POST" });
      if (r.ok) await refreshAccred();
    } finally {
      setReviewBusy(false);
    }
  };

  // Add a private note, or a member-visible item (description + optional file the
  // member sees read-only). Multipart so a file can ride along.
  const addItem = async () => {
    if (!accred || !itemBody.trim()) return;
    setItemBusy(true);
    setItemError(null);
    try {
      const form = new FormData();
      form.append("body", itemBody.trim());
      form.append("visibleToMember", String(itemVisible));
      const file = itemFileRef.current?.files?.[0];
      if (file) form.append("file", file);
      const r = await fetch(`/api/accreditation/${accred.id}/admin-items`, { method: "POST", body: form });
      const d = (await r.json()) as { submission?: AccreditationView; error?: string };
      if (r.ok && d.submission) {
        setAccred(d.submission);
        setItemBody("");
        setItemVisible(false);
        if (itemFileRef.current) itemFileRef.current.value = "";
      } else {
        setItemError(d.error ?? `Couldn’t add that (HTTP ${r.status}).`);
      }
    } finally {
      setItemBusy(false);
    }
  };

  // Takes the ITEM, not its id: the row already knows whether this one was
  // shared with the member, and "if it was shared…" would put the reader's own
  // screen back to them as a hypothetical.
  const removeItem = async (item: { id: string; visibleToMember: boolean }) => {
    if (
      !(await confirm({
        title: item.visibleToMember ? "Delete this note, which the member can see" : "Delete this note",
        facts: [item.visibleToMember && `${firstName} stops seeing it.`, "Nothing restores it."],
        confirmLabel: "Delete the note",
        cancelLabel: "Keep it",
      }))
    )
      return;
    const r = await fetch(`/api/accreditation/admin-item/${item.id}`, { method: "DELETE" });
    if (r.ok) await refreshAccred();
  };

  const memberName = member?.name || "this member";
  const firstName = member?.first ?? "the member";

  if (!loaded) return <div className="flex-1 p-7 text-ui-sm text-foreground-subtle">Loading…</div>;

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          People / Members /{" "}
          {canOpenRecord ? (
            <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate(`/people/${id}`)}>
              {member ? `${member.first[0]}. ${member.last}` : "member"}
            </button>
          ) : (
            <span className="text-foreground">{member ? `${member.first[0]}. ${member.last}` : "member"}</span>
          )}{" "}
          / <span className="text-foreground">{accred?.kind === "five_year" ? RENEWAL_KIND_LABELS.five_year : "UKCP renewal"} {year}</span>
        </span>
      </div>

      {/* A re-read failing over a renewal that is still on screen. It does not
          replace the review, and would otherwise be invisible. */}
      {renewalError && accred && (
        <div className="border-b border-border px-7 py-2.5">
          <p role="alert" className="text-ui-xs text-danger">{renewalError}</p>
        </div>
      )}

      {renewalError && !accred ? (
        <section className="px-7 py-10 text-center">
          <p role="alert" className="text-ui text-danger">{renewalError}</p>
          <Link to={`/people/${id}`} className="mt-2 inline-block text-ui-sm text-primary hover:underline">← Back to the member</Link>
        </section>
      ) : !accred ? (
        <section className="px-7 py-10 text-center">
          <p className="text-ui text-foreground">No renewal found for {memberName} for {year}.</p>
          <Link to={`/people/${id}`} className="mt-2 inline-block text-ui-sm text-primary hover:underline">← Back to the member</Link>
        </section>
      ) : (() => {
        // Per-section readiness from the shared checklist; disclosures are surfaced
        // separately (they don't block, but the officer must see them).
        const met = (k: string) => accred.checklist.find((c) => c.key === k)?.status === "met";
        // The five-year re-accreditation's own parts. Its five-year total is
        // judged in its own section, with the other flags, not in the year's CPD.
        const fy = accred.kind === "five_year" ? accred.fiveYear : null;
        const flag = (k: string) => fy?.flags.find((f) => f.key === k);
        const flagged = (k: string) => flag(k)?.status === "unmet";
        const flagsRaised = fy ? fy.flags.filter((f) => f.status === "unmet").length : 0;
        const fiveYearOk = met("cpd-five-year");
        const cpdOk = met("cpd-hours") && met("cpd-evidence") && (fy !== null || fiveYearOk);
        const insuranceOk = met("insurance");
        const hoursOk = met("client-hours");
        const supervisionOk = met("supervision");
        const hasDisclosure = accred.declarations.some((d) => d.answer === true);
        const declAnswered = accred.declarations.every((d) => d.answer !== null);
        const declOk = declAnswered && !hasDisclosure;
        const evidencedHours = round1(accred.cpd.filter((e) => e.evidenceFile || e.eventSourced).reduce((s, e) => s + e.hours, 0));
        // A disclosure is something to review as well, one per declaration
        // answered yes: the queue counts the same renewal that way.
        const disclosures = accred.declarations.filter((d) => d.answer === true).length;
        const outstanding = accred.checklist.filter((c) => c.key !== "fee" && !(fy && c.key === "cpd-five-year") && c.status === "unmet").length + disclosures + flagsRaised;
        const supConfirmed = accred.supervision.filter((s) => s.confirmed).length;
        // Client plus supervision hours against the Society's 160 (the checklist's
        // item), on the section badge so the officer reads the pair without
        // opening the section. UKCP's 50 needs nothing here: a renewal under it
        // cannot be sent.
        const hours = clientSupervisionHours(accred.clientHours);
        const clientTotal = round1(accred.clientHours.privateClient + accred.clientHours.institutionalClient);
        // Met needs only the figure; the minimum is under it. Short says both.
        const hoursLabel = hoursOk ? `${hours}h` : `${hours}h of ${CLIENT_SUPERVISION_HOURS_MIN}h`;
        // Supervision ratio: the member's supervisable practice — client hours
        // (private + institutional) PLUS the supervision they provide to others —
        // per hour of supervision they RECEIVE (the 1:1 arrangements supervisors
        // approve, plus peer/group). Rounded down: "N hours of practice per hour
        // of supervision".
        const practiceHours = round1(accred.clientHours.privateClient + accred.clientHours.institutionalClient + accred.clientHours.privateSupervisionProvided);
        const supReceived = round1(accred.supervision.reduce((sum, a) => sum + a.totalHours, 0) + accred.clientHours.privateSupervisionPeer);
        const supRatio = supReceived > 0 ? Math.floor(practiceHours / supReceived) : null;

        // CPD only — the insurance certificate has its own "View certificate" in
        // the Insurance section, and supervision letters their 📎 under
        // Supervisor approval.
        const evidenceFiles: EvidenceFile[] = accred.cpd.map((e) => ({
          label: `${e.label}${e.date ? ` · ${shortDayKey(e.date)}` : ""}`,
          url: e.evidenceFile?.url ?? null,
          badge: e.category,
          badgeWarn: e.category !== "A",
          meta: `${e.hours}h`,
          sub: e.description ?? undefined,
          note: e.eventSourced ? `Credited from ${ORG_SHORT_NAME} event attendance. No file needed.` : "No certificate attached to this CPD activity.",
          mime: e.evidenceFile?.mime ?? null,
        }));

        return (
          <section className="px-7 py-6">
            {/* Header: who + cycle, the overall readiness verdict, status + fee. */}
            <div className="mb-2 flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="kicker">{fy ? RENEWAL_KIND_LABELS.five_year : "UKCP renewal"} · {accred.periodLabel}</div>
                <h1 className="mt-1 text-ui-page font-semibold">{memberName}</h1>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {accred.status === "submitted" && (
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-ui-sm font-medium ${outstanding === 0 ? "bg-good/10 text-good" : "bg-primary/10 text-primary"}`}>
                    <span className="text-ui leading-none">{outstanding === 0 ? "✓" : "!"}</span>
                    {outstanding === 0 ? "Ready to approve" : `${outstanding} to review`}
                  </span>
                )}
                <span className={`tag ${REG_STATUS_TAG[accred.status] ?? ""}`}>{REG_STATUS_LABEL_STAFF[accred.status] ?? accred.status}</span>
                <span className={`tag ${accred.fee.paid ? "tag-good" : "tag-warn"}`}>{pounds(accred.fee.amountPennies)} fee {accred.fee.paid ? "paid" : "due"}</span>
              </div>
            </div>

            {/* Order mirrors the member's own renewal wizard so the officer can
                cross-check step by step: details → declarations → insurance →
                hours → supervision → CPD. */}

            {/* 1 · Your details — UKCP identity (informational, no pass/fail badge).
                The date is the member record's (the UKCP register), so a gap
                here is one to fill there. */}
            <Section title="UKCP registration">
              <div className="flex flex-wrap gap-x-10 gap-y-3">
                <Fact label="First registered" value={accred.ukcp.firstRegistered ? shortDayKey(accred.ukcp.firstRegistered) : "Not set"} />
                <Fact label="UKCP round" value={UKCP_ROUND_LABELS[accred.round]} />
                {accred.ukcp.otherColleges && <Fact label="Other colleges" value={accred.ukcp.otherColleges} />}
              </div>
            </Section>

            {/* 2 · Declarations — "No" means nothing to report, so show it as a tick;
                a "Yes" is a disclosure the officer must read. */}
            <Section title="Declarations" ok={declOk} okLabel="No issues reported" flagLabel={hasDisclosure ? "Disclosure to review" : "Incomplete"}>
              <div className="overflow-hidden rounded border border-border">
                {accred.declarations.map((d, i) => (
                  <div key={d.label} className={`px-3 py-2.5 text-ui-sm ${i < accred.declarations.length - 1 ? "border-b border-border" : ""}`}>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-foreground">{d.label}</span>
                      {d.answer === false ? (
                        <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-good"><span>✓</span> No issues reported</span>
                      ) : d.answer === true ? (
                        <span className="shrink-0 text-ui-xs font-medium text-primary">⚠ Disclosed</span>
                      ) : (
                        <span className="shrink-0 text-ui-xs text-foreground-subtle">Not answered</span>
                      )}
                    </div>
                    {d.answer === true && d.detail && <p className="mt-1 text-ui-xs text-foreground-subtle">{d.detail}</p>}
                  </div>
                ))}
              </div>
            </Section>

            {/* 3 · Insurance — full width. */}
            <Section title="Professional indemnity insurance" ok={insuranceOk} okLabel="In date · certificate on file" flagLabel="Incomplete">
              <div className="flex flex-wrap gap-x-10 gap-y-3">
                <Fact label="Provider" value={accred.insurance.provider ?? "—"} />
                <Fact label="Policy no." value={accred.insurance.policyNo ?? "—"} />
                <Fact label="Expires" value={accred.insurance.expiry ? shortDayKey(accred.insurance.expiry) : "—"} />
                {fy && <Fact label="Covers online work" value={fy.insuranceCoversOnline === null ? "Not answered" : fy.insuranceCoversOnline ? "Yes" : "No"} flag={fy.insuranceCoversOnline !== true} />}
                <div className="min-w-0">
                  <div className="kicker">Certificate</div>
                  {accred.insurance.evidenceFile ? (
                    <a href={accred.insurance.evidenceFile.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-ui text-primary underline-offset-2 hover:underline pointer-fine:min-h-0">View certificate ↗</a>
                  ) : (
                    <div className="text-ui text-primary">Outstanding</div>
                  )}
                </div>
              </div>
            </Section>

            {/* 4 · Hours — big numbers, plus the client-to-supervision ratio. */}
            <Section title="Client & supervision hours" ok={hoursOk} okLabel={hoursLabel} flagLabel={hoursLabel}>
              <div className="flex flex-wrap gap-x-10 gap-y-3">
                <Figure value={`${hours}h`} label={`Total · min ${CLIENT_SUPERVISION_HOURS_MIN}`} flag={!hoursOk} />
                <Figure value={`${clientTotal}h`} label="Client hours" />
                {accred.clientHours.institutionalClient > 0 && <Figure value={`${accred.clientHours.privateClient}h`} label="Private client hours" />}
                <Figure value={`${accred.clientHours.privateSupervisionProvided}h`} label="Supervision provided to others" />
                <Figure value={`${accred.clientHours.privateSupervisionPeer}h`} label="Peer/group supervision received" />
                {accred.clientHours.institutionName && (
                  <Figure value={`${accred.clientHours.institutionalClient}h`} label={`Institutional · ${accred.clientHours.institutionName}`} />
                )}
                <Figure value={supRatio !== null ? `${supRatio}:1` : "—"} label="Practice : supervision received" />
              </div>
            </Section>

            {/* 5 · Supervisor approval: one row per supervisor, confirmed independently.
                The badge says "approved", the section's own word. */}
            <Section title="Supervisor approval" ok={supervisionOk} okLabel={`${supConfirmed}/${accred.supervision.length} approved`} flagLabel={`${supConfirmed}/${accred.supervision.length} approved`}>
              <div className="flex flex-col gap-2">
                {accred.supervision.map((s) => (
                  <div key={s.id} className="border border-border px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-baseline gap-x-4 gap-y-1">
                        <span className="font-mono text-ui-page leading-none tabular-nums text-foreground">{s.totalHours}h</span>
                        <div className="min-w-0">
                          <div className="text-ui font-medium text-foreground">
                            {s.supervisorName}
                            <span className="ml-2 text-ui-xs font-normal text-foreground-subtle">{s.settingLabel}</span>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <span className="tag">{s.frequencyLabel}</span>
                            {supervisionDates(s.fromDate, s.toDate) && <span className="tag">{supervisionDates(s.fromDate, s.toDate)}</span>}
                          </div>
                        </div>
                      </div>
                      {s.confirmed ? (
                        <span className="text-ui-xs text-good">
                          {/* One form for every supervisor: who approved and
                              when. A supervisor who is a member, confirming
                              from the address the link was emailed to, is
                              linked: the audit trail runs both ways. A written
                              confirmation is the supervisor's too, and its
                              letter is linked beside. */}
                          ✓ Approved by{" "}
                          {s.confirmedBy ? (
                            <Link to={`/people/${s.confirmedBy.id}`} className="text-primary underline-offset-2 hover:underline">
                              {s.confirmedBy.name}
                            </Link>
                          ) : (
                            s.supervisorName
                          )}
                          {s.confirmedAt ? ` · ${shortDate(new Date(s.confirmedAt))}` : ""}
                          {s.confirmationFile && (
                            <>
                              {" · "}
                              <a href={s.confirmationFile.url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">📎 letter</a>
                            </>
                          )}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost px-3 py-1 text-ui-xs"
                          onClick={() => requestApproval(s.id)}
                          disabled={!canReview}
                        >
                          {/* With no address nothing was ever sent, so there is nothing to re-send. */}
                          {s.supervisorEmail && (s.hasToken || approval[s.id]) ? "Re-send approval link" : "Email for approval"}
                        </button>
                      )}
                    </div>
                    <ApprovalResult outcome={approval[s.id]} to={s.supervisorEmail} />
                  </div>
                ))}
                {accred.supervision.length === 0 && <div className="text-ui-xs text-foreground-subtle">No supervisors listed.</div>}
              </div>
            </Section>

            {/* 6 · CPD — how much of which category, and how much is evidenced.
                Big figures, then the activity-and-evidence viewer. */}
            <Section title="CPD activity & evidence" ok={cpdOk} okLabel="Meets minimum · fully evidenced" flagLabel={!accred.cpdTotals.meetsAnnual ? "Below minimum" : !fy && !fiveYearOk ? "Below the five-year minimum" : "Under-evidenced"}>
              <div className="mb-4 flex flex-wrap gap-x-10 gap-y-3">
                <Figure value={`${accred.cpdTotals.combined}h`} label={`This year · min ${accred.cpdTotals.minAnnual}`} flag={!accred.cpdTotals.meetsAnnual} />
                <Figure value={`${accred.cpdTotals.categoryA}h`} label="Category A" />
                <Figure value={`${accred.cpdTotals.categoryB}h`} label="Category B" />
                <Figure value={`${evidencedHours}h`} label="Evidenced" flag={evidencedHours < accred.cpdTotals.minAnnual} />
                {/* The five-year minimum is judged only once five years are on
                    record, so until then the tile says how many there are. A
                    five-year re-accreditation's is in its own section, below. */}
                {!fy && (
                  <Figure
                    value={`${accred.cpdTotals.fiveYear}h`}
                    label={`5-year · min ${accred.cpdTotals.minFiveYear}`}
                    flag={!fiveYearOk}
                    sub={accred.cpdTotals.fiveYearCycles < 5 ? `${accred.cpdTotals.fiveYearCycles} of 5 years on record` : undefined}
                  />
                )}
              </div>
              <EvidenceViewer key={evidenceFiles.map((f) => f.url ?? f.label).join("|")} files={evidenceFiles} />
            </Section>

            {/* 7 · The five-year re-accreditation: the five years' CPD, the four
                summary years and this one, judged by the flags; then the
                reflection, which the officer downloads as one file for the Chair. */}
            {fy && (
              <Section title="CPD over five years" ok={flagsRaised === 0} okLabel="No flags" flagLabel={`${flagsRaised} flagged`}>
                <div className="mb-4 flex flex-wrap gap-x-10 gap-y-3">
                  <Figure value={`${fy.totals.hours}h`} label={`Five years · min ${CPD_MIN_FIVE_YEAR}`} flag={flagged("five-year-cpd")} />
                  <Figure value={`${fy.totals.categoryA}h`} label={`Category A · min ${CPD_MIN_FIVE_YEAR_CATEGORY_A}`} flag={flagged("five-year-category-a")} />
                  <Figure value={String(fy.totals.activityTypes.length)} label={`Activity types · min ${CPD_MIN_FIVE_YEAR_TYPES}`} flag={flagged("five-year-types")} />
                </div>
                <div className="max-w-3xl">
                  <FiveYears
                    memberId={id ?? ""}
                    rows={[
                      ...fy.summary.map((y) => {
                        const total = Math.round((y.categoryA + y.categoryB) * 10) / 10;
                        return { ...y, total, thin: y.source === "entered" && flagged("entered-years") && total < accred.cpdTotals.minAnnual };
                      }),
                      {
                        year: accred.year,
                        periodLabel: accred.periodLabel,
                        source: "detailed" as const,
                        categoryA: accred.cpdTotals.categoryA,
                        categoryB: accred.cpdTotals.categoryB,
                        total: accred.cpdTotals.combined,
                        activityTypes: cleanActivityTypes(accred.cpd.map((e) => e.type)),
                        thin: false,
                      },
                    ]}
                  />
                  <div className="overflow-hidden rounded border border-border">
                    <FlagRow flag={flag("entered-years")} last={false} />
                    <FlagRow flag={flag("supervision-ratio")} last />
                  </div>
                </div>
              </Section>
            )}

            {fy && (
              <Section title="Personal reflection">
                {fy.reflection.file ? (
                  <a href={fy.reflection.url ?? undefined} className="inline-block max-w-full truncate text-ui text-primary underline-offset-2 hover:underline">📎 {fy.reflection.file.name}</a>
                ) : fy.reflection.text ? (
                  <>
                    <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-ui-sm">
                      <span className="text-foreground-muted">{fy.reflection.words.toLocaleString("en-GB")} words</span>
                      {fy.reflection.url && <a href={fy.reflection.url} className="text-primary underline-offset-2 hover:underline">Download as PDF</a>}
                    </div>
                    <div className="max-w-prose whitespace-pre-wrap text-ui leading-relaxed text-foreground">{fy.reflection.text}</div>
                  </>
                ) : (
                  <div className="text-ui text-primary">Outstanding</div>
                )}
              </Section>
            )}

            {/* Decision (left) + Notes (right). */}
            <div className="grid grid-cols-1 gap-8 border-t border-border pt-6 lg:grid-cols-2">
              <div>
                <h2 className="kicker mb-3">Decision</h2>

                {!accred.fee.paid && canReview && (
                  <div className="mb-3 flex items-center gap-3 text-ui-sm">
                    <span className="text-primary">Registration fee {pounds(accred.fee.amountPennies)} outstanding</span>
                    <button type="button" className="btn btn-ghost px-3 py-1 text-ui-xs" onClick={payFee} disabled={reviewBusy}>Record payment</button>
                  </div>
                )}

                {!canReview ? (
                  <div className="text-ui-xs text-foreground-subtle">Only the Registration Officer can approve or query a renewal.</div>
                ) : accred.status !== "submitted" ? (
                  <div className="rounded border border-border bg-recessed px-3 py-2.5 text-ui-xs text-foreground-subtle">
                    {accred.status === "draft"
                      ? `${firstName} has not submitted it yet.`
                      : accred.status === "approved"
                        ? "Approved."
                        : accred.status === "queried"
                          ? `Queried. Waiting for ${firstName} to update it.`
                          : "Not awaiting a decision."}
                  </div>
                ) : !querying ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" onClick={() => review("approved")} disabled={reviewBusy}>{fy ? "Approve re-accreditation" : "Approve renewal"}</button>
                    <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setQuerying(true)} disabled={reviewBusy}>Query…</button>
                  </div>
                ) : (
                  <div>
                    <textarea
                      id="query-note"
                      ref={noteRef}
                      value={reviewNote}
                      onChange={(e) => setReviewNote(e.target.value)}
                      rows={3}
                      placeholder={`What does ${firstName} need to provide or correct? This is emailed to them.`}
                      className={`${inputCls} mb-2 text-ui-sm`}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" className="btn btn-primary px-3 py-1.5 text-ui-xs" onClick={() => review("queried")} disabled={reviewBusy || !reviewNote.trim()}>Send query</button>
                      <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => { setQuerying(false); setReviewNote(""); }} disabled={reviewBusy}>Cancel</button>
                    </div>
                  </div>
                )}

                {accred.reviews.length > 0 && (
                  <div className="mt-4">
                    <div className="kicker mb-1.5">History</div>
                    <div className="overflow-hidden rounded border border-border">
                      {accred.reviews.map((rv, i) => (
                        <div key={rv.id} className={`px-3 py-2 text-ui-xs ${i < accred.reviews.length - 1 ? "border-b border-border" : ""}`}>
                          <span className={`tag ${rv.decision === "approved" ? "tag-good" : "tag-warn"}`}>{rv.decision}</span>
                          <span className="ml-2 text-foreground-subtle">{shortDayKey(rv.when)}{rv.officer ? ` · ${rv.officer}` : ""}</span>
                          {rv.note && <span className="block text-foreground-muted">{rv.note}</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Notes — officer notes + attachments. Private by default; tick to share
                  with the member (read-only). The badges carry the meaning, not prose. */}
              {canReview && (
                <div>
                  <h2 className="kicker mb-3">Notes</h2>

                  {accred.adminItems.length > 0 && (
                    <div className="mb-3 overflow-hidden rounded border border-border">
                      {accred.adminItems.map((it, i) => (
                        <div key={it.id} className={`px-3 py-2.5 text-ui-xs ${i < accred.adminItems.length - 1 ? "border-b border-border" : ""}`}>
                          <div className="mb-1 flex flex-wrap items-center gap-2">
                            <span className={`tag ${it.visibleToMember ? "tag-good" : ""}`}>{it.visibleToMember ? "Shared with member" : "Private"}</span>
                            <span className="text-foreground-subtle">{shortDayKey(it.when)}{it.officer ? ` · ${it.officer}` : ""}</span>
                            <button type="button" onClick={() => void removeItem(it)} className="ml-auto text-ui-xs text-primary underline-offset-2 hover:underline">Delete</button>
                          </div>
                          <p className="whitespace-pre-wrap text-foreground">{it.body}</p>
                          {it.file && (
                            <a href={it.file.url} target="_blank" rel="noreferrer" className="mono mt-1 inline-block truncate text-ui-xs text-primary underline-offset-2 hover:underline">📎 {it.file.name}</a>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* The composer is the drop box for the file it attaches. */}
                  <div data-file-drop ref={fileDropRef} className="rounded border border-border p-3">
                    <textarea
                      value={itemBody}
                      onChange={(e) => setItemBody(e.target.value)}
                      rows={2}
                      placeholder="Add a note, or describe a file you’re attaching…"
                      className={`${inputCls} mb-2 text-ui-sm`}
                    />
                    <div className="flex flex-wrap items-center gap-3">
                      <input ref={itemFileRef} type="file" aria-label="File to attach" accept="application/pdf,image/jpeg,image/png,image/webp" className="min-h-11 min-w-0 text-ui-xs text-foreground-muted pointer-fine:min-h-0 file:mr-2 file:rounded file:border file:border-border file:bg-recessed file:px-2 file:py-1 file:text-ui-xs" />
                      <label className="flex items-center gap-1.5 text-ui-xs text-foreground">
                        <input type="checkbox" checked={itemVisible} onChange={(e) => setItemVisible(e.target.checked)} />
                        Share with the member
                      </label>
                      {/* 🛑 SECONDARY. The notes composer renders for the whole
                          time the officer is reviewing, so its submit shared the
                          screen with "Approve renewal" — two marine buttons, of
                          which only one is the decision the screen exists to
                          take. A note is this REGION's action, which is what
                          `.btn-secondary` is defined for (design §57). */}
                      <button type="button" className="btn btn-secondary ml-auto px-3 py-1.5 text-ui-xs" onClick={addItem} disabled={itemBusy || !itemBody.trim()}>
                        {itemBusy ? "Adding…" : itemVisible ? "Add (shared)" : "Add note"}
                      </button>
                    </div>
                    {itemError && <p className="mt-2 text-ui-xs text-danger">{itemError}</p>}
                  </div>
                </div>
              )}
            </div>
          </section>
        );
      })()}
      {confirmDialog}
    </div>
  );
}
