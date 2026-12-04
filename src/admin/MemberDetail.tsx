import { useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { StateBand } from "../components/ActionRequired";
import { asFullRecord, memberSince, type AdminMemberRecord } from "../lib/member-admin";

import { peopleHomeFor, recordHome, type AdminMemberFull, type Me, type Member, type MembershipTierOption } from "./data";
import { MemberQuickMessage } from "./MemberQuickMessage";
import { GlancePanel, RAIL_CLASS, RAIL_REST_CLASS, RAIL_REST_PLACE, RAIL_TOP_PLACE, RECORD_COL_CLASS, RECORD_COL_PLACE, RECORD_GRID, RecRegion, useRecordNarrow } from "./record/parts";
import { HarbourTabs, type TabItem } from "./HarbourTabs";
import { MRTabChooser } from "./record/MRTabChooser";
import { useSaveFlash } from "./SaveButton";
import { Dialog } from "./Dialog";
import { EraseDialog } from "./EraseDialog";
import { LogErasureRequestDialog } from "./LogErasureRequestDialog";
import { useConfirm } from "./useConfirm";
import { recordAccess } from "./member/access";
import { ContactTab } from "./member/ContactTab";
import { DirectoryTab } from "./member/DirectoryTab";
import { DiscardDialog, useRegionDrafts } from "./member/drafts";
import { membershipFacts } from "./member/facts";
import { ArchiveDialog, ArchivedActions, filingItems as buildFilingItems } from "./member/filing";
import { HistoryTab, useMemberHistory } from "./member/HistoryTab";
import { IdentityBlock } from "./member/IdentityBlock";
import { MembershipTab } from "./member/MembershipTab";
import { PaymentsBlock, useMemberPayments } from "./member/PaymentsBlock";
import { PhotoLightbox, useMemberPhoto } from "./member/photo";
import { recordMember } from "./member/record-member";
import { SendResetDialog, useSignIn } from "./member/SignInRegion";
import { useStaffNotes } from "./member/StaffNotes";
import type { RecordSave } from "./member/types";
import { useUkcpFile } from "./member/ukcp";

// Member record: header and status, editable contact and membership, payment
// history, communications and staff notes. Reads :id from the URL
// (deep-linkable). This is the shell: it loads the record, decides what the
// role sees, and switches tabs; each tab and block is in ./member/.

/**
 * The four tabs, in order, and the order is the argument (design §49).
 *
 * They are named after WHAT YOU CAME TO DO, not after the schema: a membership
 * record is all details and all membership, so those words separate nothing.
 * The test each name has to pass: read the name, know what you can do there.
 *
 * Membership is SECOND because after "how do I reach them" the next question is
 * always "are they paid up".
 *
 * Contact details and Find a therapist are the same facts for two audiences,
 * and separating them is the whole point: one is private, one is on the website.
 *
 * 🛑 No asides (§83): a tab carries no caption. Where the name does not say
 * what is behind it, the fix is the NAME.
 */
const TABS: TabItem[] = [
  { key: "contact", label: "Contact details", panelId: "tabpanel-contact" },
  { key: "membership", label: "Membership", panelId: "tabpanel-membership" },
  // 🛑 THE LABEL IS COPY; THE KEY IS NOT (§134). The public section is Find a
  // therapist, the office says Find a therapist, and the record should not be the
  // one place that calls it the directory — or that adds "listing" to a name
  // chosen word by word. `directory` stays as the tab key and `rec-directory` as
  // the id: ids are not copy, and renaming them changes every deep link for
  // nothing.
  { key: "directory", label: "Find a therapist", panelId: "tabpanel-directory" },
  { key: "history", label: "History", panelId: "tabpanel-history" },
];

/** The chooser's list. Payments is a FIFTH entry on a phone and is not a tab on
 *  a desktop: it is the one rail block big enough to be a destination, and it is
 *  read-only, so it loses nothing by not being adjacent (§55). */
const MOBILE_TABS: TabItem[] = [...TABS, { key: "payments", label: "Payments", panelId: "tabpanel-payments" }];

export function MemberDetail({ members, tiers, me }: { members: Member[]; tiers: MembershipTierOption[]; me: Me }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [full, setFull] = useState<AdminMemberFull | null>(null);
  const [memberMissing, setMemberMissing] = useState(false);
  /** 🛑 A FAILED LOAD IS NOT A MISSING PERSON. Only a 404 sets `memberMissing`,
   *  which the guard below navigates away on; a 500, a 403 or a dropped
   *  connection sets this instead, so a failed load never reads as a deleted
   *  record. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Why the last save was refused (e.g. the directory invariant) — the form keeps
   *  its values, so this is the only thing standing between staff and a Save button
   *  that appears to do nothing. */
  const [saveError, setSaveError] = useState<string | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  // Filing — archive / reinstate / erase (design Rev B §28–29).
  const [eraseOpen, setEraseOpen] = useState(false);
  const [filingBusy, setFilingBusy] = useState(false);
  const [filingError, setFilingError] = useState<string | null>(null);
  // Passed to the dialog so Esc/Cancel/backdrop hand focus back here rather than
  // to <body> — a click doesn't reliably focus a button (Safari), so
  // document.activeElement can't be trusted for this.
  const eraseBtnRef = useRef<HTMLButtonElement>(null);
  const [logReqOpen, setLogReqOpen] = useState(false);
  const logReqBtnRef = useRef<HTMLButtonElement>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  /** Send a message: a dialog off the identity row (§139). */
  const [messageOpen, setMessageOpen] = useState(false);
  const messageBtnRef = useRef<HTMLButtonElement>(null);
  /** The Filing… trigger. Every dialog the menu opens returns focus HERE on a
   *  live record (§140). */
  const filingBtnRef = useRef<HTMLButtonElement>(null);
  /**
   * Which control a filing dialog hands focus back to.
   *
   * 🛑 THERE ARE TWO OPENERS AND ONLY ONE CAN BE ON SCREEN. On a live record the
   * Filing menu opens these; on an ARCHIVED one the band at the top of the page
   * does, because archiving leaves those as the only acts left and burying them
   * in a menu would put the single thing you came to do behind a click.
   *
   * Getting this wrong is silent: a dialog whose `returnFocusRef` points at an
   * unmounted button hands focus to <body>, and a keyboard user is dropped at
   * the top of the document with no error anywhere.
   */
  const filingReturnRef = (bandRef: React.RefObject<HTMLButtonElement | null>) => (archived ? bandRef : filingBtnRef);
  const { saved, flash } = useSaveFlash();
  // Which of the long lists are unfolded. Closed to begin with, so who they are
  // and what they've paid are not below several screens of history. The counts
  // stay visible either way.
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const isOpen = (key: string) => openSections[key] ?? false;
  const setOpen = (key: string, open: boolean) => setOpenSections((s) => ({ ...s, [key]: open }));
  // Reported up by MemberEmailPrefs so the folded heading can still say whether
  // this member is getting anything from us.
  const [emailSummary, setEmailSummary] = useState<string | null>(null);
  /** Which tab is open. In the URL so a link can point at one, the browser's
   *  back button works across them, and a reload does not dump you on Contact. */
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab") ?? "";
  /**
   * AN ARCHIVED RECORD IS A DEAD RECORD, so everything that writes to it is
   * REMOVED: not disabled, not dimmed. A screen offering a dozen actions of
   * which one (reinstate) is real is nonsense.
   *
   * The rule: if it changes the record, it is gone while archived. What
   * happened before the archive stays readable (contact details, email
   * preferences, notes, history), because that is often exactly what somebody
   * opens an archived record to find out. To change anything, reinstate first;
   * archiving again afterwards is two clicks.
   */
  const archived = full?.filingState === "archived";
  const access = recordAccess(me.roles, archived);
  const { seesField, reads, mayEdit } = access;
  // The UKCP file is its own row, not People-write: the Membership secretary
  // writes this record and does not read the file.
  // The renewals and supervision confirmations on the UKCP file, which the
  // UKCP renewals switch can hide (lib/ukcp-renewals.ts); the register fields
  // are asked of the role alone.
  const canUkcpFile = reads("person.ukcp-file") && me.ukcpRenewals;
  // A person's money, every kind of it: the route asks both rows, so every
  // region drawn from it does too (the totals, the ledger, Gift Aid).
  const canPayments = reads("person.payments") && reads("person.donations");
  const canNotes = reads("person.notes");
  /** Each tab is drawn for the groups its regions show. Name and email are
   *  the identity block's, so a role reading nothing else (the Events admin)
   *  gets History alone. */
  const TAB_SHOWN: Record<string, boolean> = {
    // Contact details, Email preferences (the Emails admin reads them, to
    // answer "did she get it?"), and Sign-in.
    contact: reads("person.contact") || reads("person.comms") || mayEdit("person.signin"),
    // The membership, whole or the audience's parts, and the registration status.
    membership: seesField("tierSlug") || seesField("ukcpRegistered"),
    directory: reads("person.listing"),
    history: true,
    payments: canPayments,
  };
  const shownTab = (t: TabItem) => TAB_SHOWN[t.key] ?? false;
  /** The glance panel's rows the role may read, each named by the field it
   *  states. */
  const glanceRows = (rows: [keyof AdminMemberFull, string, ReactNode][]): [string, ReactNode][] => rows.filter(([field]) => seesField(field)).map(([, label, value]) => [label, value]);
  // Two rows or more: a glance of one fact is the tab it came from, stated
  // twice (the Emails admin reads the tier and nothing else of the four).
  const showsGlance = (["joined", "tierSlug", "renewalDate", "directoryOptIn"] as const).filter(seesField).length > 1;
  const tabs = TABS.filter(shownTab);
  const mobileTabs = MOBILE_TABS.filter(shownTab);
  const firstTab = tabs[0]?.key ?? "history";
  const tab = mobileTabs.some((t) => t.key === tabParam) ? tabParam : firstTab;
  /** Where the record goes back to: People, or the role's own home for a
   *  role whose nav has no People (`recordHome`). */
  const record = recordHome(me.roles);
  const home = record.label === "People" ? { ...record, path: peopleHomeFor(me) ?? record.path } : record;
  const [chooserOpen, setChooserOpen] = useState(false);
  const setTab = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === firstTab) next.delete("tab");
    else next.set("tab", key);
    // A push, not a replace: the back button works ACROSS tabs, and
    // `{ replace: true }` would eat every entry.
    setParams(next);
  };
  const drafts = useRegionDrafts(full);
  /** True below lg, where the record column is under ~600px and the wide history
   *  row cannot fit (§47). 🛑 The boundary is RECORD_NARROW_MEDIA in
   *  record/parts.tsx, shared with the event record: a literal here could drift
   *  from it and leave the ledger unreachable at some widths. */
  const narrowLedger = useRecordNarrow();
  /** What the panel and the strip render. Payments is a chooser destination
   *  below lg and not a tab above it (§55), but a URL does not know the width:
   *  left raw, `?tab=payments` on a desktop would select nothing, leaving every
   *  tab at tabIndex -1 over an empty panel. So above lg an unknown tab falls
   *  back to the first tab; the URL keeps saying payments, and narrowing the
   *  window brings the chosen destination back. */
  const effTab = narrowLedger || tabs.some((t) => t.key === tab) ? tab : firstTab;
  /** True when the money block is the CHOSEN destination rather than the rail's
   *  second block. One DOM node either way — the rail hides it on a phone unless
   *  it was chosen, so the ledger is never in two places at once. */
  const moneyInTab = effTab === "payments";
  const photo = useMemberPhoto(id, setFull, confirm);
  const signIn = useSignIn(id, setFull, confirm);
  const ukcp = useUkcpFile(id, canUkcpFile, setFull);
  const notes = useStaffNotes(id, canNotes, confirm);
  const { history, historyError, loadHistory } = useMemberHistory(id);
  const { payments, paymentsError } = useMemberPayments(id, canPayments);

  useEffect(() => {
    let live = true;
    // Both are per-id verdicts, so they are cleared as the id changes — otherwise
    // one broken record decides the next one before its own fetch has landed.
    setMemberMissing(false);
    setLoadError(null);
    fetch(`/api/members/${id}`)
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { member: AdminMemberRecord } | null) => { if (live) { if (d) setFull(asFullRecord(d.member)); else setMemberMissing(true); } })
      .catch((e: unknown) => live && setLoadError(`Couldn’t load this member: ${e instanceof Error ? e.message : "no response"}`));
    // The rest of the record (history, notes, payments, the UKCP file) is
    // fetched by the hooks above, each only where the role reads it: the server
    // refuses the rest, and the region that shows it asks the same question.
    return () => {
      live = false;
    };
  }, [id]);

  const listRow = members.find((m) => m.id === id);
  /** Whether a renewal is by card or by hand is on the list row only. A record
   *  opened without one (a role with no People list: the Registration officer)
   *  says neither, rather than "manual, no card on file" for everybody. */
  const renewalKnown = listRow !== undefined;
  const member = recordMember(listRow, full, tiers);

  // Ahead of the `!member` guard, because a People-list row can stand in for a
  // record that never arrived: the identity fields on screen would then be the
  // list's, the panels under them empty, and the failure invisible.
  if (loadError) {
    return (
      <div role="alert" className="flex-1 p-7 text-ui-sm text-danger">
        {loadError}
      </div>
    );
  }

  if (!member) {
    // Don't bounce while the record is still loading — only once it's truly gone.
    if (!memberMissing) return <div className="flex-1 p-7 text-ui-sm text-foreground-subtle">Loading…</div>;
    return <Navigate to="/" replace />;
  }

  /**
   * Re-read the record from the server, wherever something changed the filing
   * state out from under this screen.
   *
   * Archive and reinstate refetch rather than patch local state: archiving
   * turns the directory and mailing consent flags OFF, and reinstating
   * deliberately does NOT put them back (§29). Optimistically flipping
   * `filingState` would show the consent toggles as they were a moment ago,
   * which is the exact misunderstanding the rule exists to prevent, rendered as
   * fact.
   */
  const refetchFull = async () => {
    const fresh = await fetch(`/api/members/${member.id}`).then((x) => x.json() as Promise<{ member: AdminMemberRecord }>);
    setFull(asFullRecord(fresh.member));
  };

  const setFiling = async (action: "archive" | "reinstate") => {
    setFilingBusy(true);
    setFilingError(null);
    try {
      const r = await fetch(`/api/members/${member.id}/filing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const d: { ok?: boolean; error?: string } = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      await refetchFull();
    } catch (e) {
      setFilingError(e instanceof Error ? e.message : "Couldn’t change the filing state.");
    } finally {
      setFilingBusy(false);
    }
  };

  const savePatch = async (patch: Record<string, unknown>) => {
    if (!full) return;
    setSaving(true);
    setSaveError(null);
    try {
      // ONE group per save. Patching every field on any save would carry a stale
      // copy of the listing along with a phone-number edit, and undo work done on
      // the listing's own page.
      const r = await fetch(`/api/members/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      const d = (await (await fetch(`/api/members/${id}`)).json()) as { member: AdminMemberRecord };
      setFull(asFullRecord(d.member));
      flash();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setSaving(false);
    }
  };
  const save: RecordSave = { saving, saved, saveError, setSaveError, savePatch };

  const facts = membershipFacts(full, member, tiers, renewalKnown);
  const { tierLabel, renewsOn, renewsHow } = facts;

  const filingItems = buildFilingItems(member.id, {
    archive: () => setArchiveOpen(true),
    logErasure: () => setLogReqOpen(true),
    erase: () => setEraseOpen(true),
  });

  return (
    <div className="flex-1">
      {/* ARCHIVED SAYS SO ACROSS THE WHOLE WIDTH, ABOVE EVERYTHING: a band
          above the breadcrumb, carrying what archiving DID (out of the directory,
          out of every mailing, no sign-in), because a background tint is too quiet
          to notice. Amber rather than red because it is a deliberate filing
          decision, not a fault. */}
      {full?.filingState === "archived" && (
        // The amber lives in ONE file (components/ActionRequired.tsx), shared by
        // this band, the cancelled band on the event record and the public site's
        // draft bar.
        <StateBand>
          <span className="font-medium">This record is archived.</span>
          <span>No Find a therapist listing, no mailings, no sign-in.</span>
        </StateBand>
      )}
      {/* 🛑 THE CHOOSER SITS ABOVE THE IDENTITY BLOCK, directly under the
          application header. It is NAVIGATION: it belongs in the chrome, at the
          top, in the place a tab strip would be, not between the glance panel and
          the tab body. A control that moves you around the record cannot sit
          halfway down the thing it moves you around (§59). */}
      <MRTabChooser
        items={mobileTabs}
        value={tab}
        onChange={setTab}
        open={chooserOpen}
        onOpenChange={setChooserOpen}
        backHref={home.path === "/" ? "/admin" : `/admin${home.path}`}
        backLabel={home.label}
        onBack={() => navigate(home.path)}
      />

      {/* Hidden below lg: the chrome sub-bar above carries "← People" there, and
          two back-links stacked is one too many (§59). Both name `home`: People,
          or the role's own section when its nav holds no People. */}
      <div className="hidden border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle lg:block">
        <span className="mono">
          {/* One crumb, `home`'s label, never "People / Members": the record may
              belong to an event attendee or a contact who is not a member at all. */}
          {home.label} /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate(home.path)}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{member.first[0]}. {member.last}</span>
        </span>
      </div>

      <IdentityBlock
        id={id}
        member={member}
        full={full}
        setFull={setFull}
        access={access}
        photo={photo}
        filingItems={filingItems}
        filingBtnRef={filingBtnRef}
        messageBtnRef={messageBtnRef}
        setMessageOpen={setMessageOpen}
      />

      {mayEdit("person.records") && full && archived && (
        <ArchivedActions
          member={member}
          filingBusy={filingBusy}
          filingError={filingError}
          setFiling={setFiling}
          logReqBtnRef={logReqBtnRef}
          eraseBtnRef={eraseBtnRef}
          setLogReqOpen={setLogReqOpen}
          setEraseOpen={setEraseOpen}
        />
      )}

      {/* Four tabs and a fixed rail (design §49–53). The rail does not change
          with the tab: the at-a-glance panel and the ledger are what you check
          whatever else you are reading. A role that reads neither (the Events
          admin) gets no rail at all, and the record takes the width, rather
          than an empty column beside it. */}
      <div className={showsGlance || canPayments ? RECORD_GRID : "flex flex-col"}>
        <div className={`${RECORD_COL_CLASS} ${RECORD_COL_PLACE}`}>
          {/* No strip for one tab: a lone tab over a heading of the same
              name is the one word twice (the Events admin's History). */}
          {tabs.length > 1 && (
            <div className="hidden lg:block">
              <HarbourTabs items={tabs} value={effTab} onChange={setTab} label="Member record" />
            </div>
          )}
          {/* Labelled by NAME, not by id. The strip scopes its own ids per
              instance (a global `tab-history` would collide when two strips share
              a page), so nothing outside it can reference them, and an
              aria-labelledby pointing at a missing id is a silently broken
              association, which is worse than none. */}
          <div
            id={`tabpanel-${effTab}`}
            role={mobileTabs.length > 1 ? "tabpanel" : undefined}
            aria-label={mobileTabs.length > 1 ? (MOBILE_TABS.find((t) => t.key === effTab)?.label ?? "Member record") : undefined}
            tabIndex={-1}
            className="px-7 pb-8 pt-5 focus:outline-none"
          >

            {effTab === "contact" && (
              <ContactTab
                id={id}
                full={full}
                access={access}
                save={save}
                drafts={drafts}
                signIn={signIn}
                narrowLedger={narrowLedger}
                prefsOpen={isOpen("email-prefs")}
                setPrefsOpen={(o) => setOpen("email-prefs", o)}
                emailSummary={emailSummary}
                setEmailSummary={setEmailSummary}
              />
            )}

            {effTab === "membership" && (
              <MembershipTab
                id={id}
                me={me}
                member={member}
                full={full}
                setFull={setFull}
                refetchFull={refetchFull}
                access={access}
                save={save}
                drafts={drafts}
                facts={facts}
                canPayments={canPayments}
                payments={payments}
                paymentsError={paymentsError}
                canUkcpFile={canUkcpFile}
                ukcp={ukcp}
                canNotes={canNotes}
                notes={notes}
              />
            )}

            {effTab === "directory" && <DirectoryTab id={id} full={full} access={access} save={save} photo={photo} />}

            {effTab === "history" && <HistoryTab history={history} historyError={historyError} narrowLedger={narrowLedger} />}
          </div>

            {/* 🛑 NO DRAWER GROUP (§136), under any head ("Actions",
                "Manage"): a group defined by its members having no home
                takes everything that arrives next. Two rules decide where
                a new thing goes:

                  · AN ACT BELONGS TO THE FIELD IT CHANGES. Not to a drawer, not
                    to History, not to the rail. Sign-in is on Contact details
                    beside the address it signs in with; staff notes on
                    Membership, shown; Send a message on the identity row beside
                    the address it uses; filing in a menu beside the status chip
                    it changes; email preferences on Contact details.

                  · A GROUP HEAD HAS TO BE TRUE OF EVERY MEMBER OF THE GROUP.

                And rare is not the same as hidden: folding a rare thing costs a
                click every time it is opened and saves one line of height. What
                rarity earns is a quiet position, not a drawer. */}
        </div>

        {/* THE RAIL, IN TWO BLOCKS. It does not change with the tab — the paid-up
            question has to survive a tab change — and on a phone, where there is
            no rail at all, the glance panel is PINNED UNDER THE IDENTITY BLOCK on
            every tab rather than left at the foot behind the whole tab body.
            That is what "the rail does not change with the tab" means once the
            rail is gone, and it is why this is placed rather than duplicated:
            one glance panel in the DOM, two positions (§55). */}
        {showsGlance && (
        // With no money block under it, the glance takes the rail's full
        // height, so the wash does not stop short beside a longer record.
        <div className={`${RAIL_CLASS} ${RAIL_TOP_PLACE} ${canPayments ? "" : "xl:row-span-2"}`}>
          <RecRegion title="At a glance" />
          {/* FOUR ROWS, AND NOT A CONTROL AMONG THEM (§131, §132).
              · Member since is here: a standing fact with no tab of its
                own is what this panel is for.
              · No Paid to. "Paid to 13 Mar 2027" and "Renews 14 Mar 2027"
                are one fact stated twice, a day apart; renewal is the one
                staff act on, so renewal is the row. Paid to is on
                Membership, where it is the field that moves when a payment
                is recorded.
              · No "Record a payment…". A control in an at-a-glance panel
                is a second route to something a tab already owns, and this
                one is on Membership beside Paid to, the field it changes. */}
          <GlancePanel
            rows={glanceRows([
              ["joined", "Member since", full?.joined ? memberSince(full.joined, full.memberYears) : "—"],
              ["tierSlug", "Tier", tierLabel ?? "—"],
              // The same three states as the Membership tab's row, in the
              // glance panel's shorter words. "auto" here would say the renewal
              // is taking care of itself at the exact moment it is not, and this
              // panel is the half of the record that never leaves the screen.
              [
                "renewalDate",
                member.ends ? "Ends" : "Renews",
                renewsOn ? (renewsHow ? `${renewsOn}, ${renewsHow.short}` : renewsOn) : "—",
              ],
              // "Listed" means the public can see them, so it has to ask both
              // halves: a stored opt-in on a tier that carries no listing
              // publishes nothing (services/directory-eligibility.ts).
              ["directoryOptIn", "Find a therapist", full ? (full.directoryOptIn && full.directoryListingAllowed ? (full.hasPhoto ? "Listed, with a photo" : "Listed, no photo") : "Not listed") : "…"],
            ])}
          />
        </div>
        )}

        {canPayments && (
        <div className={`${RAIL_REST_CLASS} ${RAIL_REST_PLACE}`}>
          <PaymentsBlock id={id} payments={payments} paymentsError={paymentsError} moneyInTab={moneyInTab} />
        </div>
        )}
      </div>

      {/* SEND A MESSAGE (§139): a dialog off the identity row, beside the
          address it will use; "record-level" is what the identity row means.

          A dialog rather than an inline panel because the composer is a form
          with its own send: opening it under the identity block would push the
          whole record down on every tab, and it is rare. */}
      {full && id && (
        <Dialog
          open={messageOpen}
          onClose={() => setMessageOpen(false)}
          title={`Send a message to ${full.name}`}
          returnFocusRef={messageBtnRef}
          // Send lives in the composer, beside the fields it sends — this row is
          // only the way out. The dialog's usual "confirming action first"
          // contract does not bite here because there is nothing to confirm: the
          // dialog holds a form, not a decision.
          actions={
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMessageOpen(false)}>
              Close
            </button>
          }
        >
          <MemberQuickMessage
            chromeless
            memberId={id}
            onSent={() => {
              void loadHistory();
            }}
          />
        </Dialog>
      )}

      {full && (
        <ArchiveDialog full={full} open={archiveOpen} setOpen={setArchiveOpen} filingBusy={filingBusy} setFiling={setFiling} filingBtnRef={filingBtnRef} />
      )}

      <DiscardDialog drafts={drafts} />

      {full && <SendResetDialog full={full} me={me} signIn={signIn} />}

      {full && (
        <EraseDialog
          open={eraseOpen}
          memberId={member.id}
          memberName={member.name}
          actorName={me?.name}
          returnFocusRef={filingReturnRef(eraseBtnRef)}
          onClose={() => setEraseOpen(false)}
          onErased={() => {
            setEraseOpen(false);
            navigate("/people");
          }}
          onArchiveInstead={() => {
            setEraseOpen(false);
            void setFiling("archive");
          }}
        />
      )}

      {full && (
        <LogErasureRequestDialog
          open={logReqOpen}
          memberId={member.id}
          memberName={member.name}
          // The archive's own rule (pending or live), read from the status the
          // server resolved with real dates.
          liveAs={full.erasureArchive}
          actorName={me?.name}
          returnFocusRef={filingReturnRef(logReqBtnRef)}
          onClose={() => setLogReqOpen(false)}
          onLogged={() => {
            setLogReqOpen(false);
            // The SERVICE archived the record as part of logging (unless the
            // membership is live). Refetch rather
            // than archiving again from here: a second call would be idempotent
            // but it would also read as though the UI does the archiving, and
            // the next person to touch this would reasonably remove one of them.
            void refetchFull();
          }}
        />
      )}

      {photo.lightbox && full?.hasPhoto && <PhotoLightbox member={member} photo={photo} />}
      {confirmDialog}
    </div>
  );
}
