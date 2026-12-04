import { useContext } from "react";
import { useLocation } from "react-router-dom";

import { circularOnly } from "../lib/capabilities";
import { MeContext } from "./me-context";

import { SidebarButton, SidebarTools } from "./SectionNav";
import { FileText, PanelBottom, Paperclip, Signpost, Unlink } from "./icons";

// The Website section's screens, in the left rail every other section already
// uses (SidebarTools + SidebarButton, docs/harbour-ia.md).
//
// No Images: an image is a kind of file, and Finder has no images tab.
// Pictures are in Files with everything else, told apart by a type filter and
// shown with a thumbnail.
//
// "Files", not "Documents": what the office uploads is a file, and the word it
// meets on the button should be the word it would use.
//
// 🛑 NO NAVIGATION SCREEN: the tree is the middle of Pages, where a page is
// reordered and opened in one place, and the old address lands there. The
// Footer is its own screen beside Pages because it is a list of LINKS.
//
// 🛑 ALL OF THEM, ALWAYS. A rail that changes as you move between its own
// children teaches you that you have lost something rather than moved. Nor
// is Redirects Pages' furniture: the legacy WordPress map it lists points at
// /events, /find-a-therapist and /journal, which are not pages.
const TABS = [
  { to: "/website", label: "Pages", icon: <FileText />, exact: true },
  { to: "/website/footer", label: "Footer", icon: <PanelBottom />, exact: false },
  { to: "/website/files", label: "Files", icon: <Paperclip />, exact: false },
  // No Folders tab: folders are managed in Files, beside the folder rail.
  { to: "/website/redirects", label: "Redirects", icon: <Signpost />, exact: false },
];

export function WebsiteSidebar() {
  const { pathname } = useLocation();
  // Pages and its own sub-pages. An editor open on a page is still "in Pages",
  // and it is the only entry that has to say so: the others own their paths.
  const onPages = pathname === "/website" || pathname.startsWith("/website/pages");
  const me = useContext(MeContext);
  // The Circular editor's Website is Pages and Files: the rest is not its to use.
  const own = !!me && circularOnly(me.roles);
  return (
    <SidebarTools>
      {TABS.filter((t) => !own || t.to === "/website" || t.to === "/website/files").map((t) => (
        <SidebarButton key={t.to} to={t.to} icon={t.icon} active={t.exact ? onPages : pathname.startsWith(t.to)}>
          {t.label}
        </SidebarButton>
      ))}
      {/* Broken links LIVES in Reports, and this rail links to it the way the
          Journal's links to Journal readership: not a fifth entry like the four
          above, because it leaves the section, so it carries the ↗.

          It is also the only way a `website_editor` reaches it: the Reports
          INDEX falls through to the `people` section, which that role has none
          of, while the report itself is guarded by `website`. Without this
          button the one person who can fix a link could not find the list. */}
      {!own && (
        <SidebarButton to="/reports/broken-links" icon={<Unlink />} leaves>
          Broken links
        </SidebarButton>
      )}
    </SidebarTools>
  );
}
