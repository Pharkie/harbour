import { useCallback, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router-dom";

import { can, circularOnly, opensRecord, reaches, readsPersonMoney, roleCan, roleReaches, SECTION_LABELS, type Section, type Who } from "../lib/capabilities";
import { canOpenReport, canSeeAnyReport, reportAtPath } from "../lib/reports";
import { routeEdgeRedirect } from "../lib/admin-route-edges";
import { DEFAULT_BASEMAP, type BasemapStyles } from "../lib/basemap";
import { moduleOffPath } from "../lib/modules";
import { ArticleDetail } from "./ArticleDetail";
import { BasemapContext } from "./basemap-context";
import { AuthorDetail } from "./AuthorDetail";
import { AuthorsList } from "./AuthorsList";
import { AuditPage } from "./AuditPage";
import { ArticlesList } from "./ArticlesList";
import { CampaignDetail } from "./CampaignDetail";
import { CampaignEditor } from "./CampaignEditor";
import { CommitteeManager } from "./CommitteeManager";
import { peopleHome, refusalHomeFor, peopleHomeFor, recordHome, type Me, type Member, type MembershipTierOption, type SpokeAtEvent } from "./data";
import { PaymentDetail } from "./PaymentDetail";
import { PaymentsList } from "./PaymentsList";
import { Duplicates } from "./Duplicates";
import { Notifications } from "./Notifications";
import { NotificationsProvider } from "./notifications-context";
import { EmailSettings } from "./EmailSettings";
import { EmailsList } from "./EmailsList";
import { EventSettings } from "./EventSettings";
import { EventDetail } from "./EventDetail";
import { EventsList } from "./EventsList";
import { InstitutionsPage } from "./InstitutionsPage";
import { IssueDetail } from "./IssueDetail";
import { AddIssue } from "./AddIssue";
import { JournalSettings } from "./JournalSettings";
import { BrokenLinks } from "./BrokenLinks";
import { JournalStats } from "./JournalStats";
import { MemberDetail } from "./MemberDetail";
import { MemberApproval } from "./MemberApproval";
import { MemberListing } from "./MemberListing";
import { MemberRenewal } from "./MemberRenewal";
import { MembershipTiersPage } from "./MembershipTiersPage";
import { NewEvent } from "./NewEvent";
import { NewPerson } from "./NewPerson";
import { RenewalsQueue } from "./RenewalsQueue";
import { PeopleList } from "./PeopleList";
import { ReportsList, ReportView } from "./Reports";
import { PageEditor } from "./PageEditor";
import { CircularPages, JournalPages } from "./JournalPages";
import { Settings } from "./Settings";
import { StaffAccess } from "./StaffAccess";
import { CommitteeOverview } from "./CommitteeOverview";
import { SystemEmailPage } from "./SystemEmailPage";
import { WebsiteFiles } from "./WebsiteFiles";
import { WebsiteRedirects } from "./WebsiteRedirects";
import { WebsiteFooter } from "./WebsiteFooter";
import { WebsitePages } from "./WebsitePages";
import { PageElsewhere } from "./PageElsewhere";
import { Extensions } from "./Extensions";
import { MeContext } from "./me-context";
import { Shell } from "./Shell";

// Harbour admin — composition root. Client-side routing (basename /admin) so
// records and sections have URLs and Back/Forward + deep-links work. Members
// are fetched once and shared with the People views (the People list folds in
// the contacts address book itself); Events and Journal are read-only list
// views that fetch their own data (GET /api/events, /api/journal → services →
// DB), the same layered path as members.

// Section each path belongs to (null = always-allowed, e.g. the user's own
// profile). Member + contact records are rows of the unified People list.
function sectionForPath(pathname: string): Section | null {
  if (pathname.startsWith("/emails")) return "emails";
  if (pathname.startsWith("/events")) return "events";
  if (pathname.startsWith("/journal")) return "journal";
  if (pathname.startsWith("/donations")) return "donations";
  if (pathname.startsWith("/settings")) return "settings";
  if (pathname.startsWith("/website")) return "website";
  if (pathname.startsWith("/profile") || /^\/notifications\/?$/.test(pathname)) return null;
  // A specific report is guarded by what IT shows (`canOpenReport`, in Layout
  // below), not by the blanket people-mapping. The blanket locked journal_admin
  // (people: none) out of the readership report — the exact role it serves — with
  // every route in silently bouncing them back to the Journal list.
  const report = /^\/reports\/([a-z-]+)/.exec(pathname)?.[1];
  if (report && reportAtPath(report)) return null;
  // 🛑 THE INDEX HAS NO SECTION EITHER, and letting it keep the `people`
  // fallback was the same mistake one level up: it asserted a permission no
  // report on the page needs, so `journal_admin` — no People at all — was
  // bounced off the list that carries Journal readership, the report the
  // catalogue exists to serve them. Its own gate is `canSeeAnyReport` in
  // Layout below, which is the union of what is actually on it.
  if (isReportsIndex(pathname)) return null;
  return "people"; // /, /members, /contacts
}

/** The index itself, not a report on it — `/reports`, with or without a slash. */
const isReportsIndex = (pathname: string): boolean => pathname === "/reports" || pathname === "/reports/";

/**
 * Whether a People-section path opens for this role, now that the section's
 * tools each ask their own capabilities (staff permissions D1): the list, whole
 * or scoped to an audience's parts; duplicates with the whole list and Record
 * history; a new person with People write, as `createMember` asks, so no role
 * fills in a form the service refuses. Everything else under People (the
 * listing page, the settings that live there) still asks the section.
 * Mirrors the gates in the services, which are the lock.
 */
function reachesPeoplePath(who: Who, pathname: string): boolean {
  if (pathname === "/" || pathname === "") return reaches(who, "people.list");
  if (/^\/people\/new\/?$/.test(pathname)) return roleCan(who, "people", "write");
  if (pathname === "/duplicates" || pathname.startsWith("/duplicates/")) return can(who, "people.list", "read") && can(who, "person.records", "read");
  return roleReaches(who, "people");
}

// Settings that live inside their owning section but remain settings:write.
// `/events/settings` holds only the committee's free-ticket reach.
//
// 🛑 `/journal/settings` IS NOT IN THIS LIST. When copy closes for an issue is
// the EDITOR's judgement, and the calls for contributions that ride those
// dates are the journal's own, so the route needs only `journal` (which no
// role but superadmin and journal_admin has at all). That does not widen what
// is on the screen: the default access and the two prices are still
// `settings:write`, and `JournalSettings` renders each block only to whoever
// may change it.
//
// `/emails/system` is a template's own page: system emails are a setting in the
// matrix, and without this a typed URL would draw a page that cannot load for
// the Emails admin. settings:write is superadmin's alone, as
// `canOpenSystemEmail` is.
const SECTION_SETTINGS_PATHS = ["/events/settings", "/membership-tiers", "/emails/settings", "/emails/system"];

/**
 * Which NAV item to underline. Separate from `sectionForPath`, which answers a
 * different question (what capability guards this route) — conflating them lit up
 * "People" while you were looking at Reports, because /reports falls through to the
 * people section for its access check.
 *
 * /donations lights up Reports too: the money list moved inside Reports in the IA
 * even though its route and its capability section are unchanged. The route
 * keeps the old word on purpose — see the note at the top of PaymentsList.
 */
function navLabelForPath(pathname: string, section: Section | null): string {
  if (pathname.startsWith("/reports") || pathname.startsWith("/donations")) return "Reports";
  return section ? SECTION_LABELS[section] : "";
}

// Maps the current path to the active nav label, and redirects a scoped role
// away from a section it can't reach (defence in depth — the API enforces too).
/** The record, KEYED BY :id. Navigating record→record reuses the mounted
 *  component, and every piece of its state — the fetched record, notes,
 *  payments, half-typed drafts — belonged to the PREVIOUS member, so member
 *  A's data stood on member B's URL until each fetch resolved. The key remounts
 *  it, which resets all of that by construction rather than by a checklist
 *  someone has to keep complete. */
function MemberDetailRoute({ members, tiers, me }: { members: Member[]; tiers: MembershipTierOption[]; me: Me }) {
  const { id } = useParams();
  return <MemberDetail key={id} members={members} tiers={tiers} me={me} />;
}

/** The same argument, for the template page: a deep link from one template to
 *  another would otherwise reuse the mounted component and leave the previous
 *  template's fetched copy, form and test recipients on the new URL. */
function SystemEmailPageRoute({ me }: { me: Me }) {
  const { key } = useParams();
  return <SystemEmailPage key={key} me={me} />;
}

/** Asks for the people list on mount: the routes that read it wrap their
 *  screen in this, so the list loads on a direct load and on in-app
 *  navigation alike, and on no other route. */
function WantsPeople({ want, children }: { want: () => void; children: React.ReactNode }) {
  useEffect(want, [want]);
  return <>{children}</>;
}

/** Leaves the admin for the account page: a full load, as the account page
 *  is not one of the admin's own screens. */
function LeaveAdmin() {
  useEffect(() => window.location.replace("/account"), []);
  return null;
}

function Layout({ me }: { me: Me }) {
  const { pathname, search } = useLocation();
  const section = sectionForPath(pathname);
  // Where a route the role cannot reach sends it: where sign-in lands it.
  // `landingPathFor`: the Registration officer lands on the renewals queue, or
  // on the UKCP register while the UKCP renewals switch hides renewals.
  const home = refusalHomeFor(me, pathname);
  // Refused, with nowhere in the admin to go: the account page.
  const toHome = home === null ? <LeaveAdmin /> : <Navigate to={home} replace />;
  // The UKCP-renewals queue + per-member renewal review are the UKCP file's:
  // gated on it below and not on People, which the Registration officer does
  // not reach (the People-screen link hides them too).
  const onRenewals = pathname.startsWith("/renewals") || /^\/(members|people)\/[^/]+\/renewals(\/|$)/.test(pathname);
  // A person's record, and the application on it, open for every role that
  // reads more of a person than the picker's facts (`opensRecord`), with the
  // People list or without it: the Registration officer and the Treasurer
  // reach a record from their own queues. The server draws it with only the
  // groups the role reads.
  const onRecord = /^\/people\/(?!new\/?$)[^/]+(\/approve)?\/?$/.test(pathname);
  // One person's payments: the money list filtered to them (`?member=`), and
  // each payment it opens. A role that reads a person's money on their record
  // (the Membership secretary) follows the record's totals here without the
  // `donations` section; the server answers with that person's rows only.
  const onPersonMoney = (/^\/donations\/?$/.test(pathname) && new URLSearchParams(search).has("member")) || /^\/donations\/[^/]+\/?$/.test(pathname);
  const reportKey = /^\/reports\/([a-z-]+)/.exec(pathname)?.[1];
  // Settings relocated into their owning sections (docs/harbour-ia.md) still
  // require settings:write — the section read-check below isn't enough.
  const onSectionSettings = SECTION_SETTINGS_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  // `roleReaches`: a Conference organiser reaches PART of Events, and every
  // record behind it is refused by the service unless it is a conference.
  // A module that is off here: its screens are not there (lib/modules.ts).
  if (moduleOffPath(`/admin${pathname}`)) return toHome;
  const edge = routeEdgeRedirect(me.roles, pathname);
  if (edge) return <Navigate to={edge} replace />;
  const reachesSection = section === "people" ? reachesPeoplePath(me.roles, pathname) : section !== null && roleReaches(me.roles, section);
  // The Circular editor's Website is its pages and its files, and nothing else of it.
  if (section === "website" && circularOnly(me.roles) && !/^\/website(\/files|\/pages\/[^/]+)?\/?$/.test(pathname)) return toHome;
  if (section && !onRenewals && !(onRecord && opensRecord(me.roles)) && !(onPersonMoney && readsPersonMoney(me.roles)) && !reachesSection) {
    return toHome;
  }
  // The reports index carries no section of its own, so it is gated on what is
  // ON it: read on any catalogued report's owning section. A role for whom the
  // list would be empty is still turned away — see canSeeAnyReport.
  if (isReportsIndex(pathname) && !canSeeAnyReport(me.roles)) {
    return toHome;
  }
  // A catalogued report, uniform or bespoke, is opened by what `canOpenReport`
  // says: every capability it names. The Conference
  // organiser reaches Events (conferences only), which must not open the
  // Events report, and holds `reports.conferences`, which opens its own.
  const report = reportKey ? reportAtPath(reportKey) : undefined;
  if (report && (!canOpenReport(me.roles, report) || ("ukcpRenewals" in report && report.ukcpRenewals && !me.ukcpRenewals))) {
    return toHome;
  }
  if (onRenewals && (!can(me.roles, "person.ukcp-file", "read") || !me.ukcpRenewals)) {
    return toHome;
  }
  if (onSectionSettings && !roleCan(me.roles, "settings", "write")) {
    return toHome;
  }
  // Institutions is People at Edit (people write), as its API is: the screen is
  // the list's manager and nothing on it is for reading.
  if (/^\/institutions(\/|$)/.test(pathname) && !roleCan(me.roles, "people", "write")) {
    return toHome;
  }
  // These live under People (no own nav tab), so the People item stays active.
  // Not for a role without People (the Events admin, the Treasurer): the only
  // People page it reaches is a record, which sits under the role's own home
  // (`recordHome`), so the phone's header never names a section it lacks.
  // One person's payments, for a role without the money list, sit under that
  // person's record, so the nav lights what the record lights.
  const lit = onPersonMoney && !reachesSection ? "people" : section;
  // A report that is the role's People (`peopleHomeFor`) lights People.
  const active =
    pathname.replace(/\/+$/, "") === peopleHomeFor(me)
      ? "People"
      : lit === "people" && peopleHome(me.roles) === null
        ? recordHome(me.roles).label
        : lit === section
          ? navLabelForPath(pathname, section)
          : SECTION_LABELS.people;
  return (
    <MeContext.Provider value={me}>
      <NotificationsProvider>
        <Shell active={active} me={me}>
          <Outlet />
        </Shell>
      </NotificationsProvider>
    </MeContext.Provider>
  );
}

export default function AdminApp({ me, basemap }: { me: Me; basemap?: BasemapStyles }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  // The membership tiers, in the SAME payload as the people they describe — the
  // vocabulary the People list labels a badge with, orders its facet by and
  // prices its Rate column from. One fetch, so the list never paints a row
  // before it knows what the row's tier is called (docs/membership-tiers.md
  // build step 1). Screens that stand alone use `useTiers()` instead.
  const [tiers, setTiers] = useState<MembershipTierOption[]>([]);
  // The Spoke at facet's events, from the same payload for the same reason.
  const [spokeAtEvents, setSpokeAtEvents] = useState<SpokeAtEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Only roles that reach the People list load it, whole or scoped to an
  // audience's parts (the People-backed routes are redirected away for
  // everyone else, so the fetch would only 403).
  const canPeople = reaches(me.roles, "people.list");
  // Bumped by anything that changes a record's FILING state from a list screen
  // (bulk archive), so the list reloads instead of showing rows that are no
  // longer where they were. A counter rather than a callback threaded through
  // the tree: the only thing the child needs to say is "that changed".
  const [peopleStamp, setPeopleStamp] = useState(0);
  // Whether a screen that reads the people has mounted yet. The list is the
  // heaviest payload in the admin (every person, with their membership), so it
  // loads on the first visit to the People list or a person's record, and
  // stays loaded for the rest of the session; Emails, Events and the rest
  // never request it.
  const [peopleWanted, setPeopleWanted] = useState(false);
  const wantPeople = useCallback(() => setPeopleWanted(true), []);
  useEffect(() => {
    if (!peopleWanted) return;
    if (!canPeople) {
      setMembers([]);
      // A role that opens a record without the list still reads the tier on it
      // where it reads the membership (the Registration officer), and a tier
      // with no name would draw as "—". A failure leaves it at that rather
      // than holding the whole record back behind "Couldn't load members".
      if (can(me.roles, "person.membership", "read")) {
        fetch("/api/membership-tiers")
          .then((r) => (r.ok ? (r.json() as Promise<{ tiers?: MembershipTierOption[] }>) : null))
          .then((d) => d && setTiers(d.tiers ?? []))
          .catch(() => undefined);
      }
      return;
    }
    fetch("/api/members")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { members: Member[]; tiers?: MembershipTierOption[]; spokeAtEvents?: SpokeAtEvent[] }) => {
        setMembers(d.members);
        setTiers(d.tiers ?? []);
        setSpokeAtEvents(d.spokeAtEvents ?? []);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load members"));
  }, [peopleWanted, canPeople, peopleStamp, me.roles]);

  // Loading/error fallback for the members-backed routes only; Events and
  // Journal don't depend on the member fetch.
  const membersOr = (el: React.ReactElement) => (
    <WantsPeople want={wantPeople}>
      {error ? (
        <div className="p-10 text-ui text-danger">Couldn’t load members: {error}</div>
      ) : members === null ? (
        <div className="p-10 text-ui text-foreground-subtle">Loading members…</div>
      ) : (
        el
      )}
    </WantsPeople>
  );

  return (
    <BasemapContext.Provider value={basemap ?? DEFAULT_BASEMAP}>
    <BrowserRouter basename="/admin">
      <Routes>
        <Route element={<Layout me={me} />}>
          <Route index element={membersOr(<PeopleList members={members ?? []} tiers={tiers} spokeAtEvents={spokeAtEvents} me={me} basemap={basemap} onChanged={() => setPeopleStamp((n) => n + 1)} />)} />
          <Route path="people/new" element={<NewPerson me={me} />} />
          <Route path="people" element={<Navigate to="/" replace />} />
          <Route path="renewals" element={<RenewalsQueue opensPeople={reaches(me.roles, "people.list")} />} />
          <Route path="duplicates" element={<Duplicates me={me} />} />
          <Route path="notifications" element={<Notifications />} />
          {/* PEOPLE, not members. The section holds people — members, former
              members, event attendees, contacts (docs/people-model.md) — and is
              called People in the nav and the breadcrumb, so `members/:id` was
              the last place still speaking the old vocabulary. It stayed just
              long enough for a session to build `/admin/people/<id>` by hand,
              watch it fall through to the catch-all and land on the list, and
              conclude the app could not deep-link to a record at all.
              Static "renewals"/"listing" outrank the dynamic :id sibling. */}
          <Route path="people/:id/renewals/:year" element={<MemberRenewal me={me} />} />
          <Route path="people/:id/listing" element={<MemberListing me={me} />} />
          {/* One application, and the two answers to it.
              Static, so it outranks the dynamic `:id` sibling below, like
              "renewals" and "listing". */}
          <Route path="people/:id/approve" element={<MemberApproval me={me} />} />
          <Route path="people/:id" element={membersOr(<MemberDetailRoute members={members ?? []} tiers={tiers} me={me} />)} />
          {/* Contacts are folded into People; old links land there. */}
          <Route path="contacts" element={<Navigate to="/" replace />} />
          <Route path="contacts/:id" element={<Navigate to="/" replace />} />
          <Route path="emails" element={<EmailsList me={me} />} />
          <Route path="emails/settings" element={<EmailSettings />} />
          {/* One system email, on its own page. Keyed by `:key` so moving
              template→template remounts and no half-typed rewording of one
              template can stand on another's URL — the MemberDetailRoute
              argument, for the same reason. Static "system" outranks the
              dynamic `emails/:id` sibling below. */}
          <Route path="emails/system/:key" element={<SystemEmailPageRoute me={me} />} />
          <Route path="emails/new" element={<CampaignEditor me={me} />} />
          <Route path="emails/:id/edit" element={<CampaignEditor me={me} />} />
          <Route path="emails/:id" element={<CampaignDetail />} />
          <Route path="events" element={<EventsList me={me} />} />
          <Route path="events/settings" element={<EventSettings />} />
          {/* MAKING an event is its own page; EDITING one is the record below:
              creation is a single vertical page, the record stays four tabs.
              Declared before the dynamic route for the reader's sake —
              react-router ranks the static segment higher either way. */}
          <Route path="events/new" element={<NewEvent me={me} />} />
          <Route path="events/:id" element={<EventDetail basemap={basemap} me={me} />} />
          {/* One event's BOOKINGS (§84) — a screen of its own, not a panel on
              the editor: it is a working list with its own filters, its own
              print, and the actions that have a deadline of before the doors
              open. */}
          {/* 🛑 THE ATTENDEE LIST IS THE RECORD'S TAB, NOT A SCREEN (§104). A
              record whose Attendees tab says "no bookings yet" beside a separate
              attendee screen is the same list drawn twice with two names. The
              route stays as a REDIRECT rather than being deleted: it is what the
              events list, the old bookmarks and several specs point at, and a
              404 would be a worse answer than the tab they meant. */}
          <Route path="events/:id/attendees" element={<AttendeesRedirect />} />
          <Route path="journal" element={<ArticlesList />} />
          <Route path="journal/settings" element={<JournalSettings me={me} />} />
          <Route path="journal/pages" element={<JournalPages />} />
          <Route path="journal/pages/:id" element={<PageEditor home="journal" />} />
          <Route path="journal/add-issue" element={<AddIssue />} />
          {/* Static, so they outrank the dynamic `journal/:id` sibling below,
              the same way "renewals" and "listing" do under people. */}
          <Route path="journal/authors" element={<AuthorsList />} />
          <Route path="journal/authors/:id" element={<AuthorDetail me={me} />} />
          {/* Journal readership LIVES in Reports; the Journal
              sidebar still links to it, but the report itself belongs with the other
              reports rather than buried in the section it measures. */}
          <Route path="journal/stats" element={<Navigate to="/reports/journal-readership" replace />} />
          {/* Static segment outranks the dynamic :id, so order is safe. */}
          <Route path="journal/issues/:id" element={<IssueDetail me={me} />} />
          <Route path="journal/:id" element={<ArticleDetail />} />
          <Route path="donations" element={<PaymentsList />} />
          <Route path="donations/:id" element={<PaymentDetail me={me} />} />
          <Route path="reports" element={<ReportsList />} />
          <Route path="reports/journal-readership" element={<JournalStats />} />
          {/* Guarded by `website`, the capability its EXTERNAL_REPORTS entry
              names — so the website editor, who is the person who fixes a
              link, can open it without People access. */}
          <Route path="reports/broken-links" element={<BrokenLinks me={me} />} />
          {/* The System group: guarded, like every report, by what its
              EXTERNAL_REPORTS entry names, which only the superadmin holds. */}
          <Route path="reports/activity" element={<AuditPage />} />
          <Route path="reports/staff-access" element={<StaffAccess />} />
          {/* Figures and no person: guarded, like every report, by what its
              EXTERNAL_REPORTS entry names. */}
          <Route path="reports/committee-overview" element={<CommitteeOverview />} />
          {/* Static segment before the dynamic one, so it wins. */}
          <Route path="reports/:key" element={<ReportView />} />
          <Route path="website" element={circularOnly(me.roles) ? <CircularPages /> : <WebsitePages me={me} />} />
          <Route path="website/footer" element={<WebsiteFooter />} />
          <Route path="website/files" element={<WebsiteFiles />} />
          {/* Folders are managed inside Files; the old sub-page address lands
              there. */}
          <Route path="website/folders" element={<Navigate to="/website/files" replace />} />
          <Route path="website/redirects" element={<WebsiteRedirects />} />
          {/* The site's navigation is the Pages screen. The older addresses
              ("Top menu", "Navigation") are bookmarks and links in docs, so
              both land on Pages. The tree
              stays `website:write` like everything else on that screen —
              NOT settings:write, so a website_editor can put a page they have
              just written into the menu without needing an administrator. */}
          <Route path="website/navigation" element={<Navigate to="/website" replace />} />
          <Route path="website/menu" element={<Navigate to="/website" replace />} />
          {/* Documents and Images are one library, Files: a bookmark to either
              old address lands there. */}
          <Route path="website/documents" element={<Navigate to="/website/files" replace />} />
          <Route path="website/images" element={<Navigate to="/website/files" replace />} />
          <Route path="website/pages/:id" element={<PageEditor />} />
          <Route path="website/page/*" element={<PageElsewhere />} />
          <Route path="settings" element={<Settings />} />
          <Route path="settings/add-ons" element={<Extensions />} />
          <Route path="institutions" element={<InstitutionsPage />} />
          <Route path="membership-tiers" element={<MembershipTiersPage />} />
          <Route path="committee" element={<CommitteeManager me={me} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
    </BasemapContext.Provider>
  );
}

/**
 * `/events/:id/attendees` → the record's Attendees tab.
 *
 * 🛑 A REPLACE, NOT A PUSH. The old URL is a way IN, not a place: leaving it in
 * the history means Back from the tab lands on the redirect and bounces
 * straight forward again, which is a trapped Back button.
 */
function AttendeesRedirect() {
  const { id } = useParams();
  return <Navigate to={`/events/${id}?tab=attendees`} replace />;
}
