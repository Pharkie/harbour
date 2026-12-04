import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";

import { ListLayout } from "./ListLayout";

// Shared bits for the "settings live in their section" pattern (docs/harbour-ia.md):
// the secondary (outline) buttons that sit at the top of a section's sidebar, and
// the sub-page wrapper a relocated setting opens into. Button icons come from a
// single consistent set — see ./icons.

/** A full-width outline button for a section's left sidebar; `icon` is a glyph
 *  from ./icons so every button reads in the same visual language.
 *
 *  Current when the path is its own or under it, unless `active` says otherwise
 *  (Website's Pages, which owns `/website` exactly and the editor under it).
 *
 *  🛑 `leaves`: the button opens ANOTHER section (Journal readership and Broken
 *  links live in Reports). It carries the trailing ↗ the website's side menu
 *  gives a link out of its section, non-breaking so it never wraps alone, and
 *  hidden from the accessible name; and it is never current, because the page
 *  it opens belongs to the other section's menu, not this one. */
export function SidebarButton({ to, children, icon, active, leaves = false }: { to: string; children: ReactNode; icon?: ReactNode; active?: boolean; leaves?: boolean }) {
  const { pathname } = useLocation();
  const on = !leaves && (active ?? (pathname === to || pathname.startsWith(`${to}/`)));
  return (
    <Link
      to={to}
      aria-current={on ? "page" : undefined}
      className={`btn flex w-full items-center justify-start gap-2 px-2.5 py-1.5 text-ui-xs no-underline ${on ? "btn-primary" : "btn-ghost"}`}
    >
      {icon}
      {leaves ? (
        // One span, so the button's flex row sees one item and the arrow stays
        // with the words.
        <span>
          {children}
          <span aria-hidden="true">{"\u00a0↗"}</span>
        </span>
      ) : (
        children
      )}
    </Link>
  );
}

/** The section's tools/settings buttons, as a tight stack. Sits at the TOP of a
 *  section's sidebar (above the facets) so it stays visible when a facet list is
 *  long; the caller supplies the divider that separates it from the facets. */
export function SidebarTools({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-1.5">{children}</div>;
}

/** The page a relocated setting opens into: a back link + title, then the
 *  setting's own UI. Used by every section-owned settings sub-page.
 *
 *  🛑 A `<div>`, NOT A `<main>`. `Shell` already wraps every route in
 *  `<main id="admin-main">` (the skip link's target). Two mains is a document
 *  with two "the content" answers, and a screen reader offered the choice has
 *  no way to tell which. Nothing styles or targets the element by tag. */
/**
 * `flush` drops the padded wrapper and hands the page's own gutters to the
 * child.
 *
 * 🛑 IT EXISTS FOR A SUB-PAGE THAT CARRIES A FILTER RAIL. `ListLayout`'s rail is
 * a full-height column against the page edge, and inside `px-7 py-6` it becomes
 * a floating grey box inset from three sides — a different element from the one
 * People has, which is exactly what the shared component is there to prevent.
 * A flush child owns its own `px-7 py-6`.
 */
/**
 * `rail` is the section's side menu (SectionRails.tsx). A sub-page keeps it,
 * with its own button current, so moving between a section's screens never
 * drops the menu you came by (docs/harbour-ia.md). `railFromLg` hides it below
 * lg, for People, whose list folds the same buttons behind its Filters
 * disclosure on a phone; there the back link is the way out.
 */
export function SettingsSubPage({
  backTo,
  backLabel,
  title,
  description,
  flush = false,
  rail,
  railFromLg = false,
  children,
}: {
  /** Null: the page is a section's own home (the Registration officer's
   *  People, `peopleHomeFor`), so the kicker names the section and leads
   *  nowhere. */
  backTo: string | null;
  backLabel: string;
  title: string;
  description?: string;
  flush?: boolean;
  rail?: ReactNode;
  railFromLg?: boolean;
  children: ReactNode;
}) {
  const page = (
    <div className="flex flex-1 flex-col">
      <div className="border-b border-border px-7 py-5">
        {/* §13: a standalone link has to declare itself as a control. This is
            the only way back out of a settings sub-page on a phone, so it is
            touch height there; `pointer-fine:min-h-0` gives a mouse its
            drawn line, the same shape .btn-sm takes. */}
        {backTo === null ? (
          <p className="kicker text-foreground-subtle print:hidden">{backLabel}</p>
        ) : (
          <Link to={backTo} className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0 print:hidden">← {backLabel}</Link>
        )}
        <h1 className="mt-1 font-serif text-ui-page font-semibold">{title}</h1>
        {description && <p className="mt-0.5 max-w-2xl text-ui-sm text-foreground-subtle">{description}</p>}
      </div>
      {flush ? children : <div className="px-7 py-6">{children}</div>}
    </div>
  );
  return rail ? (
    <ListLayout tools={rail} toolsFromLg={railFromLg}>
      {page}
    </ListLayout>
  ) : (
    page
  );
}
