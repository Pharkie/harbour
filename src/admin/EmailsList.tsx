import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { roleCan } from "../lib/capabilities";
import { canOpenSystemEmail } from "../lib/system-email-templates";
import { HarbourTabs } from "./HarbourTabs";
import { ListLayout } from "./ListLayout";
import { ListSearchBar } from "./ListSearchBar";
import { EmailsSidebar } from "./SectionRails";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { StackedCard, StackedCards } from "./StackedCard";
import { emailShown, SystemEmails, SystemEmailsRail, useSystemEmails } from "./SystemEmails";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import type { AdminCampaign, Me } from "./data";
import { SortHeader as SortHead } from "./SortHeader";
import { shortDate } from "../lib/format";

// Harbour Emails — the CRM marketing surface. New campaign opens the full-page
// editor (CampaignEditor); drafts are saved and resumable; sent campaigns are the
// log below. Delivery/click stats fill in from SES events once sending is switched
// on. Each sent campaign opens its record — whole-row link, like every list.

export const campaignDate = (s: string | null) =>
  s ? shortDate(new Date(s)) : "—";

// Sent | Subject | Audience | Recipients | Delivered | Clicked | Booked
//
// Seven columns, one of them a fixed 100px, so this table cannot fit a phone
// and renders from `lg` up only (§91). Scrolling the TABLE sideways would put
// Delivered / Clicked / Booked off the edge with their numbers still on them;
// below `lg` the rows are StackedCards, where the figures carry their own
// labels.
const COLS = "grid grid-cols-[100px_1.8fr_0.9fr_0.6fr_0.6fr_0.5fr_0.5fr] items-baseline gap-x-3";

type SortKey = "sent" | "subject" | "recipients";

/** How many drafts show before the count does the rest of the talking. */
const DRAFTS_SHOWN = 3;

export function EmailsList({ me }: { me: Me }) {
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState<AdminCampaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "sent", dir: "desc" });
  /** Which tab is open. IN THE URL, so a template's page can send you back to
   *  the tab you opened it from rather than to Campaigns — the same contract the
   *  event and member records keep (`?tab=`). */
  const [params, setParams] = useSearchParams();
  // 🛑 SYSTEM EMAILS ARE A SETTING (docs/staff-permissions.md, the Settings
  // row), so the tab is drawn, and `?tab=system` honoured, only for a role the
  // service lets read them (`listSystemEmails`, superadmin): show only what may
  // be seen.
  const seesSystem = canOpenSystemEmail(me.roles);
  const tab = seesSystem && params.get("tab") === "system" ? "system" : "campaigns";
  const sys = useSystemEmails(tab === "system");
  const setTab = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === "system") next.set("tab", "system");
    else next.delete("tab");
    // A push, not a replace: Back works across the tabs.
    setParams(next);
  };

  // 🛑 "No campaigns sent yet." IS AN ANSWER, and both branches produced it: a
  // non-2xx emptied the list, the catch just stopped the spinner over an empty
  // one. The drafts rail comes off the same array, so a failure also hid every
  // draft in progress — which is worse, because a draft nobody can see is a
  // draft somebody starts again.
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    loadJson<{ campaigns?: AdminCampaign[] }>("the emails", "/api/campaigns")
      .then((d) => {
        setCampaigns(d.campaigns ?? []);
        setError(null);
        setLoading(false);
      })
      .catch((e: unknown) => {
        setError(loadMessage(e));
        setLoading(false);
      });
  useEffect(() => {
    load();
  }, []);

  const needle = q.trim().toLowerCase();
  // In the order they will go: the scheduled ones soonest first, then the
  // drafts with no date, the most recently edited first.
  const drafts = useMemo(
    () =>
      campaigns
        .filter((c) => c.status === "draft")
        .sort((a, b) =>
          a.scheduledAt && b.scheduledAt
            ? a.scheduledAt.localeCompare(b.scheduledAt)
            : a.scheduledAt
              ? -1
              : b.scheduledAt
                ? 1
                : b.createdAt.localeCompare(a.createdAt),
        ),
    [campaigns],
  );
  const [allDrafts, setAllDrafts] = useState(false);
  const shown = useMemo(() => {
    const filtered = campaigns.filter((c) => c.status !== "draft" && (needle === "" || `${c.subject} ${c.segment}`.toLowerCase().includes(needle)));
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const c =
        sort.key === "subject"
          ? a.subject.localeCompare(b.subject)
          : sort.key === "recipients"
            ? a.recipientCount - b.recipientCount
            : new Date(a.sentAt ?? a.createdAt).getTime() - new Date(b.sentAt ?? b.createdAt).getTime();
      return c * dir;
    });
  }, [campaigns, needle, sort]);

  const sortByCol = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "subject" ? "asc" : "desc" }));
  const SortHeader = ({ col, label, align = "left" }: { col: SortKey; label: string; align?: "left" | "right" }) => (
    <SortHead label={label} dir={sort.key === col ? sort.dir : null} onSort={() => sortByCol(col)} align={align} />
  );

  const kbd = useRowKeyboard(shown, { onEnter: (row) => navigate(`/emails/${row.id}`), query: q, setQuery: setQ });

  // 🛑 TOOLS, NOT `sidebar`, AND NULL WHEN THERE ARE NONE. Emails has no facets
  // at all — its rail is one settings link, gated on settings:write. Passed as
  // `sidebar` it made an empty JSX fragment, which is TRUTHY, so `emails_admin`
  // (who has no settings:write) got the dead Filters band on the screen they
  // land on. Exactly the bug this round set out to remove, reintroduced by
  // adopting half the fix.
  const tools = roleCan(me.roles, "settings", "write") ? (
    <>
      <EmailsSidebar />
      <hr />
    </>
  ) : null;

  return (
    <ListLayout
      tools={tools}
      sidebar={tab === "system" ? <SystemEmailsRail data={sys} /> : undefined}
      sheet={{ active: sys.show.length, count: (sys.emails ?? []).filter((e) => emailShown(e, sys.show)).length, noun: ["email", "emails"], onClear: () => sys.setShow([]) }}
    >
    {/* §64. Campaigns and System emails are two views of one section, which
        is exactly what a tab is for, so it is the same strip as the record, the
        journal and events, not a left-rail nav list doing the same job. One
        view is not a choice, so without System emails there is no strip. */}
    {seesSystem && (
      <HarbourTabs
        label="Emails"
        value={tab}
        onChange={setTab}
        items={[
          { key: "campaigns", label: "Campaigns" },
          { key: "system", label: "System emails" },
        ]}
      />
    )}
    <div className="px-7 py-6">
      {/* The action sits on the title's row, as the artboard has it. On its own
          line it floated in a band of empty space with nothing to belong to, and
          read as detached from the page rather than as the thing to do on it.

          No standfirst. "Send a message to a segment and see what's gone out"
          described the screen to the person already looking at it, which the
          copy rules call a defect. The consent behaviour it also carried is
          real information, but it belongs where it applies — beside the segment
          and its recipient count on the campaign itself, where a sender can act
          on it — not as a preamble everyone learns to skip. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* One heading: the selected tab says which view you are in, and a
            title that changes under you is its own small confusion. */}
          <h1 className="font-serif text-ui-page">Emails</h1>
        {tab !== "system" && (
          <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" onClick={() => navigate("/emails/new")}>+ New campaign</button>
        )}
      </div>

      {tab === "system" ? (
        <SystemEmails data={sys} />
      ) : (
      <>

      <h2 className="kicker mt-8">Sent campaigns</h2>
      {(shown.length > 0 || needle) && (
        // Full column-width shared search bar (-mx-7 cancels the page padding so
        // its own px-7 aligns to the column edge, matching the other lists).
        <div className="-mx-7 mt-3">
          <ListSearchBar
            value={q}
            onChange={setQ}
            onKeyDown={kbd.onSearchKey}
            label="Filter emails"
            placeholder="⌕  Filter by subject or audience…"
          />
        </div>
      )}
      {error ? (
        <LoadError message={error} className="py-6 text-ui-sm text-danger" />
      ) : loading ? (
        <p className="py-6 text-ui-sm text-foreground-subtle">Loading…</p>
      ) : shown.length === 0 && !needle ? (
        <p className="py-6 text-ui-sm text-foreground-subtle">No campaigns sent yet.</p>
      ) : (
        <div className="mt-2 text-ui-sm">
          {/* ── The phone list (§91) ────────────────────────────────────────
              The sort key is the send date, so it leads. Recipients / Delivered
              / Clicked are the three figures; Booked is the fourth column that
              did not earn the phone — it is only ever a number on an event
              campaign, and the DS page caps the row at three. (The campaigns
              artboard draws four; see StackedCard.tsx on that divergence.) */}
          <div className="-mx-7">
          <StackedCards>
            {shown.map((c, i) => (
              <StackedCard
                key={c.id}
                to={`/emails/${c.id}`}
                active={kbd.isActive(i)}
                elRef={kbd.rowRef(i)}
                kicker={`Sent ${campaignDate(c.sentAt)}`}
                title={c.subject}
                qualifiers={[c.segment]}
                figures={[
                  { value: c.recipientCount, label: "Recipients" },
                  { value: c.sent || "—", label: "Delivered" },
                  { value: c.clicked || "—", label: "Clicked" },
                ]}
              />
            ))}
          </StackedCards>
          </div>

          {/* `print:block` — paper gets the table, whatever the sheet width
              makes `lg:` resolve to. See StackedCards. */}
          <div className="hidden overflow-x-auto lg:block print:block">
          <div className="min-w-[620px] print:min-w-0">
          <div className={`${COLS} border-b border-border py-0 pointer-fine:py-2.5`}>
            <SortHeader col="sent" label="Sent" />
            <SortHeader col="subject" label="Subject" />
            <span className="col-head">Audience</span>
            <SortHeader col="recipients" label="Recipients" align="right" />
            <span className="col-head text-right">Delivered</span>
            <span className="col-head text-right">Clicked</span>
            <span className="col-head text-right">Booked</span>
          </div>
          {shown.map((c, i) => (
            <Link
              key={c.id}
              to={`/emails/${c.id}`}
              data-row
              ref={kbd.rowRef(i)}
              aria-current={kbd.isActive(i) || undefined}
              onMouseEnter={() => kbd.setHi(i)}
              className={`group ${COLS} min-h-11 content-center border-b border-border py-2.5 text-foreground no-underline transition-colors pointer-fine:min-h-0 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}
            >
              <span className="whitespace-nowrap text-foreground-muted">{campaignDate(c.sentAt)}</span>
              <span className="truncate pr-3 text-ui font-semibold group-hover:text-primary">{c.subject}</span>
              <span className="truncate text-foreground-muted">{c.segment}</span>
              <span className="text-right text-foreground-muted">{c.recipientCount}</span>
              <span className="text-right text-foreground-muted">{c.sent || "—"}</span>
              <span className="text-right text-foreground-muted">{c.clicked || "—"}</span>
              <span className="text-right text-foreground-muted">{c.booked || "—"}</span>
            </Link>
          ))}
          </div>
          </div>

          {/* The empty state belongs to NEITHER layout, so it is stated once —
              inside both it renders twice, and a `getByText` looking for it
              hits two nodes and fails strict mode. */}
          {shown.length === 0 && <p className="py-6 text-ui-sm text-foreground-subtle">No campaigns match “{q}”.</p>}
        </div>
      )}
      {/* A caveat on the three figures above, and nothing else: how SES,
          booking attribution and tracking work is not for the reader to hold. */}
      <p className="mt-4 max-w-[640px] text-ui-xs leading-[1.5] text-foreground-subtle">
        Opens are not counted.
      </p>

      {/* DRAFTS COME AFTER SENT, and only three of them. There are 50 on this
          box, most of them test sends from the migration, and listing all of
          them first buried the table anybody actually came for — the artboard
          leads with Sent and collapses drafts to the most recent with a count.
          Expanding is a toggle rather than a link, because there is no
          all-drafts route and a link to nowhere is worse than an absent one. */}
      {drafts.length > 0 && (
        <>
          <div className="mt-8 flex items-baseline justify-between gap-3">
            <h2 className="kicker">Draft campaigns · {drafts.length}</h2>
            {/* 44px (§61) on the button; `items-center` keeps it on the h2's row. */}
            {drafts.length > DRAFTS_SHOWN && (
              // The arrow points onward, so "Show fewer" goes without it.
              <button type="button" className={`btn-link inline-flex min-h-11 items-center text-ui-xs text-primary ${allDrafts ? "after:content-none" : ""}`} onClick={() => setAllDrafts((v) => !v)}>
                {/* No literal arrow: .btn-link::after appends one, so this read
                    "See all 98 drafts → →". The only one of the 14 btn-links
                    that typed its own. */}
                {allDrafts ? "Show fewer" : `See all ${drafts.length} drafts`}
              </button>
            )}
          </div>
          <div className="mt-2 overflow-hidden rounded border border-border">
            {(allDrafts ? drafts : drafts.slice(0, DRAFTS_SHOWN)).map((c, i, arr) => (
              <Link
                key={c.id}
                to={`/emails/${c.id}/edit`}
                className={`flex items-center gap-4 px-4 py-3 text-ui-sm no-underline transition-colors hover:bg-hover ${i < arr.length - 1 ? "border-b border-border" : ""}`}
              >
                {/* Fixed widths on the tag, the date and the link, so the subjects
                    and the audiences line up down the list whichever state a row is in. */}
                {c.scheduledAt ? <span className="tag w-[5.5rem] shrink-0 justify-center">Scheduled</span> : <span className="tag tag-warn w-[5.5rem] shrink-0 justify-center">Draft</span>}
                {/* The subject is the only thing that says WHICH draft this is, so it
                    gets the row's flexible width: the audience is hidden below sm, and
                    so is the date, which is not what you pick a draft by. */}
                <span className="min-w-0 flex-1 truncate text-ui font-semibold text-foreground">{c.subject || "(untitled)"}</span>
                <span className="hidden truncate text-ui-xs text-foreground-muted sm:block">{c.segment || "no audience yet"}{c.recipientCount ? ` · ${c.recipientCount}` : ""}</span>
                <span className="mono hidden w-[9.5rem] shrink-0 text-ui-xs text-foreground-subtle sm:block">{c.scheduledAt ? `sends ${campaignDate(c.scheduledAt)}` : `edited ${campaignDate(c.createdAt)}`}</span>
                {/* A scheduled email is opened, not continued: a call's words are its
                    template's, and nothing on it is left to write. */}
                <span className="w-[5rem] shrink-0 text-right text-ui-xs text-primary">{c.scheduledAt ? "Open →" : "Continue →"}</span>
              </Link>
            ))}
          </div>
        </>
      )}
      </>
      )}
    </div>
    </ListLayout>
  );
}
