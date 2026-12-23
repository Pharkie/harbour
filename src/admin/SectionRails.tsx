import { useContext, type ReactNode } from "react";

import { can, reaches, roleCan } from "../lib/capabilities";
import { BarChart, BookOpen, Building, Copy, CreditCard, FileText, Mail, RefreshCw, Tag, UserPlus, Users } from "./icons";
import { MeContext } from "./me-context";
import { SidebarButton, SidebarTools } from "./SectionNav";
import { useLoad } from "./useLoad";

// Each section's side menu, drawn once and used by the section's list AND by
// every screen its buttons open (docs/harbour-ia.md). A screen reached from
// the menu keeps the menu, with its own button current: a menu that vanishes
// one click in says you have left the section when you have not. Website's is
// `WebsiteSidebar` in WebsiteNav.tsx.
//
// Who sees which button is the same rule the route guard and the service
// apply, read from `MeContext` (AdminApp's Layout provides it on every route).

/** People's tools. `dupCount`: the screen already holds the duplicate groups
 *  (the list, Duplicates itself) and passes their number, or `null` while they
 *  load; left out, the menu fetches the count itself. The count shows only
 *  when there is something to resolve. */
export function PeopleSidebar({ dupCount, addFromLg = false }: { dupCount?: number | null; addFromLg?: boolean }) {
  const me = useContext(MeContext);
  const roles = me?.roles ?? [];
  const ukcpRenewals = me?.ukcpRenewals ?? false;
  const readsRecords = can(roles, "people.list", "read") && can(roles, "person.records", "read");
  const { data } = useLoad<{ groups?: unknown[] }>("the duplicates", readsRecords && dupCount === undefined ? "/api/members/duplicates" : null);
  const count = dupCount === undefined ? (data ? (data.groups?.length ?? 0) : null) : dupCount;
  return (
    <SidebarTools>
      {/* Adding somebody is People write, as `createMember` and the route ask
          (the list's Edit, row 15, is part of it). */}
      {roleCan(roles, "people", "write") && (
        // `addFromLg`: the list draws its own Add person above lg's rail, in
        // the page header, so this copy stays out of the folded Tools there.
        <div className={addFromLg ? "hidden lg:block" : undefined}>
          <SidebarButton to="/people/new" icon={<UserPlus />}>Add person</SidebarButton>
        </div>
      )}
      {readsRecords && <SidebarButton to="/duplicates" icon={<Copy />}>Resolve duplicates{count ? ` (${count})` : ""}</SidebarButton>}
      {can(roles, "person.ukcp-file", "read") && ukcpRenewals && <SidebarButton to="/renewals" icon={<RefreshCw />}>UKCP renewals</SidebarButton>}
      {roleCan(roles, "people", "write") && <SidebarButton to="/committee" icon={<Users />}>Committee</SidebarButton>}
      {roleCan(roles, "people", "write") && <SidebarButton to="/institutions" icon={<Building />}>Set institutions</SidebarButton>}
      {roleCan(roles, "settings", "write") && <SidebarButton to="/membership-tiers" icon={<CreditCard />}>Set membership tiers</SidebarButton>}
    </SidebarTools>
  );
}

/** People's menu for a screen under People, or null for a role with no People
 *  list: the Registration officer's People home is the renewals queue itself,
 *  and a menu there would offer screens the role cannot open. */
export function usePeopleRail(dupCount?: number | null): ReactNode {
  const me = useContext(MeContext);
  return me && reaches(me.roles, "people.list") ? <PeopleSidebar dupCount={dupCount} /> : null;
}

export function JournalSidebar() {
  const me = useContext(MeContext);
  return (
    <SidebarTools>
      {/* `journal:write`, not `settings:write`: the screen carries the
          call-for-contributions dates, which are a journal admin's to change,
          and the page draws only the blocks they may edit. */}
      {me && roleCan(me.roles, "journal", "write") && <SidebarButton to="/journal/settings" icon={<BookOpen />}>Journal settings</SidebarButton>}
      <SidebarButton to="/journal/authors" icon={<Users />}>Authors</SidebarButton>
      <SidebarButton to="/journal/pages" icon={<FileText />}>Pages</SidebarButton>
      <SidebarButton to="/reports/journal-readership" icon={<BarChart />} leaves>
        Journal readership
      </SidebarButton>
    </SidebarTools>
  );
}

/** Events' one tool. The list draws it only for `settings:write`, which is
 *  what the settings route asks. */
export function EventsSidebar() {
  return (
    <SidebarTools>
      <SidebarButton to="/events/settings" icon={<Tag />}>Event settings</SidebarButton>
    </SidebarTools>
  );
}

/** Emails' one tool, on the same terms as Events'. */
export function EmailsSidebar() {
  return (
    <SidebarTools>
      <SidebarButton to="/emails/settings" icon={<Mail />}>Email settings</SidebarButton>
    </SidebarTools>
  );
}
