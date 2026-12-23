import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";

import { useNotifications } from "./notifications-context";
import { SendRing } from "./SendProgress";
import { ActiveSendsProvider } from "./useActiveSends";
import { NAV_PATH, navItems, peopleHomeFor, type Me, type Status } from "./data";
import { baseUrl } from "../lib/env";
import { MARK_ADMIN_LIGHT_PATH, ORG_NAME, STAFF_DOCS_URL } from "../lib/org";
import { MEMBER_STATUS_TAG, memberStatusLabel } from "../lib/member-status";

// Shared admin chrome: the Harbour shell (with a persisted Light/Dark/System theme
// control), plus the two small presentational atoms used across the members views.

const SunIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <circle cx="12" cy="12" r="4"></circle>
    <path d="M12 2v2M12 20v2M3.5 3.5l1.5 1.5M19 19l1.5 1.5M2 12h2M20 12h2M3.5 20.5l1.5-1.5M19 5l1.5-1.5"></path>
  </svg>
);
const MoonIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"></path>
  </svg>
);
// System = follow the device: a half-light/half-dark disc.
const AutoIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2"></circle>
    <path d="M12 3 a9 9 0 0 1 0 18 Z" fill="currentColor"></path>
  </svg>
);

// Settings: a cog.
const CogIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3"></circle>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"></path>
  </svg>
);
// Docs: a question mark in a ring.
const HelpIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9.5"></circle>
    <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"></path>
    <path d="M12 17h.01"></path>
  </svg>
);

/**
 * The chrome's icon controls (Docs, Settings): the theme button's shape, a
 * 44px target (unless the pointer is a mouse) around a 28px chip, and the control's name drawn
 * under it on hover and on keyboard focus. The name is the accessible name
 * too (`aria-label`), so the drawn copy is hidden from a screen reader rather
 * than read twice. Not `title=`: a native tooltip never shows to the keyboard.
 *
 * 🛑 EVERY COLOUR ON THE CHROME IS A CHROME TOKEN (ds/tokens.html, Application
 * chrome): words in --chrome-fg, quieter words and idle controls in
 * --chrome-dim, lines in --chrome-line, a chip or a hover in --chrome-field.
 * Never a white alpha: the chrome is the same dark in both themes, and the
 * tokens are what keep it one set of values.
 */
const CHROME_ICON = "group relative flex min-h-11 min-w-11 items-center justify-center no-underline transition-colors pointer-fine:min-h-0 pointer-fine:min-w-0";
const CHROME_CHIP = "flex h-7 w-7 items-center justify-center rounded";
const BellIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0" />
  </svg>
);
const CHROME_TIP =
  "pointer-events-none absolute left-1/2 top-full z-30 mt-1 -translate-x-1/2 whitespace-nowrap rounded-(--radius-lg) border border-[var(--chrome-line)] bg-chrome px-2 py-1 text-ui-xs font-medium text-chrome-fg opacity-0 shadow-(--shadow-e2) transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100";

const THEME_OPTIONS: { value: "light" | "dark" | null; label: string; title: string; icon: ReactNode }[] = [
  { value: "light", label: "Light", title: "Light mode", icon: SunIcon },
  { value: "dark", label: "Dark", title: "Dark mode", icon: MoonIcon },
  { value: null, label: "System", title: "System — match your device's light/dark setting", icon: AutoIcon },
];
// Cycle order for the single toggle button: Light → Dark → System → …
const THEME_CYCLE: ("light" | "dark" | null)[] = ["light", "dark", null];

/**
 * A section-nav anchor. 44px UNLESS THE POINTER IS A MOUSE (design §61): below
 * `lg` these are the rows of the burger panel; from `lg` up they are the inline
 * nav in a 64px bar, dense with a mouse, 44px with a finger (a tablet). `.hm-control` rather than a bare `min-h-11` because these are
 * bare `<a>` elements and a stylesheet cannot tell a control from a word in a
 * sentence — the class is how one says which it is (global.css, design §13).
 * It sets size, not colour, so each caller keeps its own chrome foreground.
 *
 * The label sits in an inner span so the active underline still hugs the WORD.
 * On a 44px anchor the border would sit ~11px clear of the text and read as a
 * divider between sections, which is what `self-start` prevents.
 */
const NAV_LINK = "hm-control self-start no-underline pointer-fine:min-h-0";

/** The OS/browser light-dark preference via the standard media query (false in
 *  non-browser/SSR contexts). */
const prefersDark = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;

function NotificationBell() {
  const { data, error } = useNotifications();
  const active = /^\/notifications\/?$/.test(useLocation().pathname);
  if (!data?.enabled) return null;
  const count = error ? null : data.items.filter((item) => item.state !== "resolved").length;
  return (
    <Link to="/notifications" aria-label={count === null ? "Notifications" : `Notifications, ${count} open`} aria-current={active ? "page" : undefined} className={`${CHROME_ICON} ${active ? "text-chrome-fg" : "text-[var(--chrome-dim)] hover:text-chrome-fg"}`}>
      <span className={`${CHROME_CHIP} ${active ? "bg-[var(--chrome-line)]" : "bg-[var(--chrome-field)]"}`}>{BellIcon}</span>
      {count !== null && count > 0 && <span aria-hidden="true" className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold text-onfill">{count}</span>}
      <span aria-hidden="true" className={CHROME_TIP}>Notifications</span>
    </Link>
  );
}

export function Shell({ active, me, children }: { active: string; me: Me; children: ReactNode }) {
  // Dark mode is scoped to the admin via a `.dark` class on this root (token
  // swap in global.css). With no manual choice it follows the device's
  // light/dark setting (prefers-color-scheme) — the OS already does any
  // scheduling/sundown the user wants, at their real location. The toggle below
  // sets a persisted override (localStorage `harbour-theme`) that wins until
  // cleared; the same key is used by tooling/screenshots.
  const [override, setOverride] = useState<"dark" | "light" | null>(() => {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem("harbour-theme") : null;
    return v === "dark" || v === "light" ? v : null;
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  // The section nav collapses to a burger below `lg`. Six items is some
  // 380px of unbreakable flex row against a 375px phone, which would run off
  // the screen and drag every admin page into a sideways scroll; wrapping it
  // fixes the overflow and looks like a mistake. This is the public site's
  // pattern, on the staff side.
  const [navOpen, setNavOpen] = useState(false);
  const navBtnRef = useRef<HTMLButtonElement>(null);
  const [systemDark, setSystemDark] = useState<boolean>(prefersDark);
  // Esc closes the account menu and returns focus to its trigger (keyboard-first,
  // docs/keyboard.md) — a keyboard user is never stranded inside an open menu.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        menuBtnRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);
  // Same contract for the section burger (docs/keyboard.md): Esc closes it and
  // puts focus back on the trigger rather than stranding it in a closed menu.
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNavOpen(false);
        navBtnRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navOpen]);
  // Picking a section closes it. Without this the panel stays open over the page
  // you just asked for.
  useEffect(() => setNavOpen(false), [active]);
  // Persist a manual choice so it survives reloads (it's read back at init above).
  // Without an override the theme follows the device automatically.
  useEffect(() => {
    if (override) localStorage.setItem("harbour-theme", override);
    else localStorage.removeItem("harbour-theme");
  }, [override]);
  // Track the OS preference live — flips the instant the user toggles their
  // device theme (no polling, no day-rollover edge cases).
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  const dark = override ? override === "dark" : systemDark;

  return (
    // 🛑 THE PROVIDER WRAPS THE HEADER **AND** THE ROUTES, and it has to be both.
    // The header's ring and the campaign editor's status area render the same
    // live send and must never disagree about it, so they share one poller
    // (useActiveSends.tsx). A provider inside the header would leave the editor
    // polling on its own, which is two requests every two seconds and two
    // answers a tick apart.
    <ActiveSendsProvider roles={me.roles}>
    <div className={`admin-shell flex min-h-screen flex-col bg-surface ${dark ? "dark" : ""}`}>
      {/* Keyboard-first (docs/keyboard.md): first Tab stop jumps past the chrome. */}
      <a
        href="#admin-main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-primary focus:px-4 focus:py-2 focus:text-onfill"
      >
        Skip to content
      </a>
      {/* `relative` so the send-progress panel can hang from the BAR's right
          gutter rather than from its own 28px trigger — see SendProgress.tsx.
          The account menu keeps its own positioning context and is unaffected. */}
      <header className="relative flex flex-wrap items-center gap-x-7 gap-y-3 bg-chrome px-7 py-3.5 text-chrome-fg">
        {/* The organisation's mark + Harbour as one lockup, so the staff side reads as the
            Society's, and as a sibling of the public site rather than a
            separate product. `marks.adminLight` is the REVERSED artwork
            for dark grounds — not the coloured mark filtered white, which
            flattens the shading. It is the designer's off-white logo without its name,
            smaller here than
            on the public site by necessity: the chrome is a 3.5rem bar with a
            nav under it. Width is the artwork's own ratio (viewBox 605 × 291
            = 2.08), stated rather than guessed so a re-export can't stretch it. */}
        <Link to="/" className="flex min-h-11 items-center gap-2.5 no-underline pointer-fine:min-h-0" aria-label={`Harbour — ${ORG_NAME}`}>
          <img src={MARK_ADMIN_LIGHT_PATH} alt="" width={52} height={25} className="h-[25px] w-[52px] shrink-0" aria-hidden="true" />
          <span className="font-serif text-ui-page font-semibold tracking-[-0.01em] text-chrome-fg">Harbour</span>
        </Link>
        {/* WRAPS. As one unbreakable flex row this nav measures 429px against a
            375px viewport, which forces the document wider than the window and
            scrolls EVERY admin page sideways. */}
        {/* Below lg: a burger that names the section you are in, so collapsing
            the nav doesn't also hide where you are. From lg up it is gone and
            the nav sits inline. */}
        {/* No `pointer-fine:min-h-0` on the target: this button only exists below `lg`, a phone's layout. */}
        <button
          ref={navBtnRef}
          type="button"
          className="flex min-h-11 items-center gap-2 text-ui-sm text-chrome-fg lg:hidden"
          aria-expanded={navOpen}
          aria-controls="admin-sections"
          onClick={() => setNavOpen((o) => !o)}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            {navOpen ? <path d="M18 6 6 18M6 6l12 12" /> : <path d="M3 6h18M3 12h18M3 18h18" />}
          </svg>
          <span className="font-medium">{active}</span>
        </button>
        <nav
          id="admin-sections"
          className={`${navOpen ? "flex" : "hidden"} w-full flex-col text-ui-sm lg:flex lg:w-auto lg:flex-row lg:gap-x-[22px]`}
        >
          {/* Settings is the cog at the top right, not a word in this row. */}
          {navItems(me.roles).filter((i) => i !== "Settings").map((i) => {
            const path = i === "People" ? peopleHomeFor(me) : NAV_PATH[i];
            // `self-start` so the active item's underline hugs its word in the
            // stacked mobile panel. As a full-width block it would read as a divider
            // between sections rather than as "you are here".
            const activeCls = `${NAV_LINK} font-medium text-chrome-fg`;
            const idleCls = `${NAV_LINK} text-[var(--chrome-dim)] hover:text-chrome-fg`;
            // `path` is null only for People when the role has no people home,
            // and `navItems` leaves People out then.
            return path ? (
              <Link key={i} to={path} className={i === active ? activeCls : idleCls}>
                <span className={i === active ? "border-b-[1.5px] border-chrome-fg pb-1" : "pb-1"}>{i}</span>
              </Link>
            ) : null;
          })}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          {/* Out to the PUBLIC site (newsite.*), not Harbour's own root — a real
              <a>, not a router Link (the router's basename is /admin). href="/"
              wrongly resolved to harbour.*; baseUrl() is PUBLIC_BASE_URL. New tab
              keeps the admin where the staff member was. */}
          <a
            href={baseUrl()}
            target="_blank"
            rel="noreferrer"
            className="hm-control text-ui-sm text-[var(--chrome-dim)] no-underline hover:text-chrome-fg pointer-fine:min-h-0"
          >
            View site ↗
          </a>
          {/* The knowledge base is a separate app (Outline, Harbour-SSO'd): a
              real <a> out of the SPA, and every staff role can reach it. */}
          {STAFF_DOCS_URL && (
            <a href={STAFF_DOCS_URL} target="_blank" rel="noreferrer" aria-label="Docs (opens in a new tab)" className={`${CHROME_ICON} text-[var(--chrome-dim)] hover:text-chrome-fg`}>
              <span className={`${CHROME_CHIP} bg-[var(--chrome-field)]`}>{HelpIcon}</span>
              <span aria-hidden="true" className={CHROME_TIP}>
                Docs
              </span>
            </a>
          )}
          {navItems(me.roles).includes("Settings") && (
            <Link
              to="/settings"
              aria-label="Settings"
              aria-current={active === "Settings" ? "page" : undefined}
              className={`${CHROME_ICON} ${active === "Settings" ? "text-chrome-fg" : "text-[var(--chrome-dim)] hover:text-chrome-fg"}`}
            >
              <span className={`${CHROME_CHIP} ${active === "Settings" ? "bg-[var(--chrome-line)]" : "bg-[var(--chrome-field)]"}`}>{CogIcon}</span>
              <span aria-hidden="true" className={CHROME_TIP}>
                Settings
              </span>
            </Link>
          )}
          {/* Theme: one compact button cycling Light → Dark → System (System
              follows the device's setting). Shows the current mode's icon. */}
          {(() => {
            const i = THEME_CYCLE.indexOf(override);
            const current = THEME_OPTIONS.find((o) => o.value === override) ?? THEME_OPTIONS[2]!;
            return (
              // 44px BELOW lg is the TARGET, not the chip: the button is a
              // transparent 44px box and the 28px disc sits inside it. Growing
              // the disc itself put a 44px slab and a 44px coral circle in a
              // 390px bar, which is a design change the rule never asked for.
              // Same shape for the avatar beside it.
              <button
                type="button"
                onClick={() => setOverride(THEME_CYCLE[(i + 1) % THEME_CYCLE.length]!)}
                aria-label={`Theme: ${current.label} — click to change`}
                title={`${current.title} · click to change`}
                className="flex min-h-11 min-w-11 items-center justify-center text-[var(--chrome-dim)] transition-colors hover:text-chrome-fg pointer-fine:min-h-0 pointer-fine:min-w-0"
              >
                <span className="flex h-7 w-7 items-center justify-center rounded bg-[var(--chrome-field)]">{current.icon}</span>
              </button>
            );
          })()}
          {/* The live bulk send, beside the account control.
              It is in the DOM only while a send is running, counting down,
              paused, or finished in the last minute — see SendProgress.tsx for
              why it is absent rather than idle the rest of the time. */}
          <SendRing />
          <NotificationBell />
          <div className="relative">
            <button
              ref={menuBtnRef}
              type="button"
              onClick={() => setMenuOpen((o) => !o)}
              aria-label="Account menu"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="flex min-h-11 min-w-11 items-center justify-center pointer-fine:min-h-0 pointer-fine:min-w-0"
            >
              <span className="relative flex h-7 w-7 items-center justify-center rounded-full bg-primary text-ui-xs text-onfill">
                {me.initials}
              </span>
            </button>
            {menuOpen && (
              <>
                <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-10 cursor-default" onClick={() => setMenuOpen(false)} />
                {/* The trigger is 44px unless the pointer is a mouse, so top-9
                    (36px) would open the menu ON it. 52px keeps the same 8px
                    gap either side. */}
                <div className="absolute right-0 top-13 z-20 w-56 overflow-hidden rounded-(--radius-lg) border border-[var(--chrome-line)] bg-chrome py-1 text-chrome-fg shadow-(--shadow-e2) pointer-fine:top-9">
                  <div className="border-b border-[var(--chrome-line)] px-3 py-2">
                    <div className="text-ui-sm font-medium">{me.name}</div>
                    <div className="text-ui-xs text-[var(--chrome-dim)]">{me.role}</div>
                  </div>
                  {/* 🛑 ONE PROFILE, NOT TWO: the account the person actually
                      has, not an admin-only profile screen of its own. Same
                      origin, so it is one hop. */}
                  {/* /account, the same place the PUBLIC nav's identically-worded
                      item goes (TopNav.astro), so the same label in the same
                      corner of two products lands in the same place. */}
                  <a href="/account" className="flex min-h-11 items-center px-3 py-1.5 text-ui-sm no-underline hover:bg-[var(--chrome-field)] pointer-fine:min-h-0">
                    Your account
                  </a>
                  {/* Real sign-out: POST clears the session cookie server-side. */}
                  <form method="POST" action="/api/auth/logout">
                    <button type="submit" className="flex min-h-11 w-full items-center px-3 py-1.5 text-left text-ui-sm hover:bg-[var(--chrome-field)] pointer-fine:min-h-0">
                      Sign out
                    </button>
                  </form>
                </div>
              </>
            )}
          </div>
        </div>
      </header>
      <main id="admin-main" tabIndex={-1} className="flex flex-1 flex-col">
        {children}
      </main>
    </div>
    </ActiveSendsProvider>
  );
}

export function StatusTag({ s, freeYearStage }: { s: Status; freeYearStage?: string | null }) {
  // Active = a current member (good). Former member = an ex-member (neutral, not
  // an error). Pending = a join awaiting first payment (needs a nudge) — unless
  // it is a free-year application, which is a different wait and says which one
  // (`memberStatusLabel`). The COLOUR still comes from the
  // status: both waits are amber, because both are somebody's move.
  return <span className={`tag ${MEMBER_STATUS_TAG[s]}`}>● {memberStatusLabel(s, freeYearStage)}</span>;
}

/**
 * Archived, said where the eye already is — beside the membership status, in
 * both the People row and the record header.
 *
 * Archiving is consequential (out of the directory, out of every mailing,
 * sign-in disabled), so an archived person must not read as an ordinary former
 * member everywhere you actually look. Amber, not coral: this is a deliberate
 * filing decision, not a fault — loud enough to stop you, not so loud it reads
 * as an error. Carries its word, like every other tag, so it never rests on
 * colour alone.
 */
export function ArchivedTag() {
  return <span className="tag tag-warn">▪ Archived</span>;
}

export function KV({ k, v, mono = false }: { k: string; v: ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-3 border-b border-border py-2">
      <span className="kicker">{k}</span>
      <span className={`${mono ? "mono text-ui-sm" : "text-ui"} text-foreground`}>{v}</span>
    </div>
  );
}
