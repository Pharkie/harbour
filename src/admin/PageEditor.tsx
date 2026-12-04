import { Suspense, lazy, useContext, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { Dialog } from "./Dialog";
import { SaveButton, useSaveFlash } from "./SaveButton";
import { Status } from "./Status";
import { LINKABLE_CODE_PAGES, nameFromSlug, siteOpenHref } from "../lib/site-routes";
import { PageSits } from "./PageSits";
import { isOnSite } from "../lib/site-blocks";
import { isRequiredFooterPage, type NavPlacement } from "../lib/site-nav";
import { FIELD_PAGES } from "../lib/site-fields";
import { useFiles } from "./WebsiteFiles";
import { MeContext } from "./me-context";
import { roleCan } from "../lib/capabilities";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import type { PageLibrary } from "./page-nodes";
import { shortDateTime } from "../lib/format";
import {
  PAGE_PUBLISH_LABEL,
  PAGE_STATUS_LABELS,
  PAGE_STATUS_TAG,
  PAGE_UNPUBLISH_LABEL,
  parsePageContent,
  TITLE_SUFFIX,
  type PageStatus,
  type SitePageContent,
} from "../lib/site-blocks";
import { ORG_DOMAIN } from "../lib/org";

// One editable page.
//
// The screen is in three parts, in the order somebody thinks in: what the page
// SAYS, then the page itself, then the settings that decide how it is found.
//
// 🛑 A PAGE IS ONE BODY, NOT A LIST OF BLOCKS. The only placed objects are
// what cannot be text: a live documents list, a form embed, a picture, a
// callout, a counted number. Those are INSERTED INTO the body from the
// editor's own Insert menu (admin/page-nodes.tsx).
//
// Version history is a button in the header: a different mode, not a footnote.

// ProseMirror is ~440 kB and only this screen uses it. Loaded on demand so a
// People or Events admin does not download a text editor to look at a member
// record.
const RichText = lazy(() => import("./RichText").then((m) => ({ default: m.RichText })));

type LinkablePage = { id: string; heading: string; slug: string; pageId?: string };

type PageDetail = {
  id: string;
  slug: string;
  status: PageStatus;
  /** Sent back on save so a second editor cannot be overwritten in silence. */
  updatedAt: string;
  draft: SitePageContent;
  published: SitePageContent | null;
};

/** One canonical string for a page's content, whatever order its keys are in. */
const normalise = (content: unknown): string => JSON.stringify(parsePageContent(content));


export function PageEditor({ home = "website" }: { home?: "website" | "journal" }) {
  // A Journal admin opens the journal's own pages from Admin > Journal and
  // holds no Website access: the address, its old addresses and Delete are
  // Website's, so they are not drawn for a person who cannot use them.
  const me = useContext(MeContext);
  const websiteWriter = !!me && roleCan(me.roles, "website", "write");
  const homePath = home === "journal" ? "/journal/pages" : "/website";
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [page, setPage] = useState<PageDetail | null>(null);
  const [slug, setSlug] = useState("");
  const [meta, setMeta] = useState<Omit<SitePageContent, "body">>({ title: "", heading: "", description: "" });
  // 🛑 null means NOT LOADED YET, and it is not the same as an empty page.
  // An empty string here would put an empty editor on screen and let Save wipe
  // the page.
  const [body, setBody] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The consequences of unpublishing this page, while the dialog naming them
   *  is open. Null when it is not. */
  const [hiding, setHiding] = useState<string[] | null>(null);
  /** The pages that would come off the site with this one — everything under it
   *  in the navigation that is on the site today. Named in the confirmation
   *  BEFORE the consequences, and taken by the same rule the service uses
   *  (lib/site-nav.ts, `pageIdsUnderPage`). */
  const [alsoOff, setAlsoOff] = useState<{ id: string; name: string }[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** The unsaved-edits question, while it is on screen: what is about to
   *  happen, and the caller waiting on the answer. Null when nothing is asking.
   *  See `confirmDiscard`. */
  const [discard, setDiscard] = useState<{ what: string; resolve: (leave: boolean) => void } | null>(null);
  // Fetched once for the whole editor: the toolbar's internal-link picker
  // offers every page on the site.
  const [editablePages, setEditablePages] = useState<EditablePage[]>([]);
  const { saved, flash } = useSaveFlash();
  // What the server last gave us, as a string, so "has this changed?" is one
  // comparison rather than a field-by-field guess. Anything that replaces the
  // form checks it first, so unsaved edits are never overwritten in silence.
  const [savedSnapshot, setSavedSnapshot] = useState("");
  const [moving, setMoving] = useState(false);
  // The address is edited in two halves: the parent is FIXED (see the dialog),
  // and only the last segment is typed. `moveTo` is what gets sent, composed
  // from both, so nothing downstream has to know the field was split.
  const [moveLast, setMoveLast] = useState("");
  // Which pages link here. Loaded up front so the two destructive controls can
  // say what stops working, rather than finding out afterwards.
  const [inbound, setInbound] = useState<string[]>([]);
  // What the TOP MENU calls this page, or null if it is not in it. A page in
  // the menu cannot be deleted (the service refuses), so the control has to say
  // so rather than fail on the round trip. It CAN be unpublished, in one act,
  // and the header stops drawing it.
  const [inMenu, setInMenu] = useState<string | null>(null);
  // Where the page sits in the site's navigation, each place named by its trail
  // ("Top menu → About → Governance"). Read off `site_nav_entries`, because the
  // office moves and hides entries from Website → Navigation and a list kept in
  // source could only ever describe the navigation the site shipped with.
  const [inNav, setInNav] = useState<NavPlacement[]>([]);
  // 🛑 HAS THE ANSWER ARRIVED YET? `inMenu` starts null, which is also the value
  // meaning "not in the menu" — so the two destructive controls would spend the
  // first moments of every page load offering a delete they are about to
  // refuse. Same rule as the kill switch in WebsitePages: a control whose
  // behaviour depends on state it does not have yet should not be on screen.
  const [linksLoaded, setLinksLoaded] = useState(false);
  // ONE fetch of the library for the whole screen. The node views read it
  // through context, so six pictures are one request and an upload in one
  // picker shows in every other.
  const library = useFiles();
  const deleteBtnRef = useRef<HTMLButtonElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const hideBtnRef = useRef<HTMLButtonElement>(null);

  const apply = (p: PageDetail) => {
    setPage(p);
    setSlug(p.slug);
    const { body: stored, ...rest } = p.draft;
    setMeta(rest);
    setFields(p.draft.fields ?? {});
    setBody(stored);
    setSavedSnapshot(normalise(p.draft));
  };

  useEffect(() => {
    // 🛑 Guarded, because `apply` REPLACES the whole form. Without it, opening
    // page A and clicking straight through to page B can land A's slower
    // response after B's — and the next Save PATCHes B's id with A's content.
    let live = true;
    api<PageDetail>("GET", `/api/website/pages/${id}`)
      .then((p) => live && apply(p))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [id]);

  useEffect(() => {
    setLinksLoaded(false);
    api<{ pages: string[]; menu: string | null; nav: NavPlacement[]; alsoOff: { id: string; name: string }[] }>(
      "GET",
      `/api/website/pages/${id}/inbound-links`,
    )
      .then((d) => {
        setInbound(d.pages);
        setInMenu(d.menu);
        setInNav(d.nav);
        setAlsoOff(d.alsoOff ?? []);
      })
      .catch(() => {
        setInbound([]);
        setInMenu(null);
        setInNav([]);
        setAlsoOff([]);
      })
      // Loaded either way. A failed read must not leave the two controls hidden
      // for good — the service is the authority and refuses on its own.
      .finally(() => setLinksLoaded(true));
  }, [id, page?.slug]);

  useEffect(() => {
    (home === "journal"
      ? api<{ pages: EditablePage[] }>("GET", "/api/journal/linkable-pages")
      : api<{ pages: EditablePage[] }>("GET", "/api/website/linkable-pages")
    )
      .then((d) => setEditablePages(d.pages))
      .catch(() => setEditablePages([]));
  }, []);

  /**
   * EVERYWHERE on the site a link can point: the editable pages, which carry an
   * id so a link follows them when they move, and the developer pages, whose
   * addresses are fixed and need none.
   *
   * Both belong here: /membership is a developer page, and a link to it is
   * every bit as internal as a link to one of ours. A page only a one-time
   * link reaches is not (`ONE_TIME_PAGES`).
   */
  const linkablePages: LinkablePage[] = [
    ...editablePages.map((p) => ({ id: p.id, heading: p.heading, slug: p.slug, pageId: p.id })),
    ...LINKABLE_CODE_PAGES.filter((slug) => !editablePages.some((p) => p.slug === slug)).map((slug) => ({
      id: `dev:${slug}`,
      heading: nameFromSlug(slug),
      slug,
    })),
  ].sort((a, b) => a.heading.localeCompare(b.heading, "en-GB"));

  const content = (): SitePageContent => (fieldGroups ? { ...meta, body: "", fields } : { ...meta, body: body ?? "" });

  /** The library, handed to the editor's node views. */
  const media: PageLibrary = {
    files: library.files ?? [],
    folders: library.folders,
    uploadImage: async (file: File) => {
      const uploaded = await library.upload(file);
      return uploaded ? { id: uploaded.id, label: uploaded.title } : null;
    },
  };

  // A page whose layout is code edits its NAMED TEXTS, not a body. Which one
  // this is comes from the slug, so the editor cannot offer a hero field on a
  // page that has no hero and cannot offer nothing on a page that does.
  const fieldGroups = page && Object.hasOwn(FIELD_PAGES, page.slug) ? FIELD_PAGES[page.slug] : undefined;

  // Through parsePageContent on BOTH sides: it writes the keys in a fixed
  // order, so a field page does not report "Unsaved edits" the moment it loads
  // just because the editor built the object in a different key order from the
  // one the database stored.
  const dirty = !!page && normalise(content()) !== savedSnapshot;

  /**
   * Anything that is about to replace the form asks first, in the house dialog
   * and never a browser `confirm()`. It keeps its own dialog rather than
   * `useConfirm` because it is the only guard that has to CLOSE the dialog that
   * asked it.
   *
   * 🛑 SO IT IS A PROMISE. A Dialog cannot block and hand back a boolean, so
   * every caller awaits, and the one that is a `<Link>` prevents its default
   * ALWAYS and navigates when the answer comes back.
   *
   * 🛑 AND IT CLOSES WHATEVER ASKED IT. Two of the four callers are already
   * inside a Dialog — Version history and Change the web address — and two
   * stacked Dialogs are two focus traps: shift-Tab out of the top one lands in
   * the bottom one, and Esc closes both. Both are one click to reopen and
   * neither loses what was typed into it, so closing is the cheap side.
   */
  const confirmDiscard = (what: string): Promise<boolean> => {
    if (!dirty) return Promise.resolve(true);
    setHistoryOpen(false);
    setMoving(false);
    return new Promise<boolean>((resolve) => setDiscard({ what, resolve }));
  };

  /** Answer the question and take it off the screen. */
  const answerDiscard = (leave: boolean) => {
    discard?.resolve(leave);
    setDiscard(null);
  };

  // The browser's own guard, for closing the tab or following a link out of the
  // admin. React Router owns in-app navigation; this catches everything else.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // Nothing writes before the page has loaded: `content()` would send an empty
  // body. Preview calls save() without going through a button, so the
  // functions check this as well as the buttons.
  const ready = !!page;

  /** Whether the save actually landed — Preview needs to know, see below. */
  const save = async (): Promise<boolean> => {
    if (!ready) return false;
    setBusy(true);
    setError(null);
    try {
      apply(await api<PageDetail>("PATCH", `/api/website/pages/${id}`, { content: content(), expectedUpdatedAt: page?.updatedAt ?? null }));
      flash();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Publish saves first. Otherwise "Publish now" would put the LAST SAVED
  // version live while the person is looking at a newer one on screen.
  const publish = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api<PageDetail>("PATCH", `/api/website/pages/${id}`, { content: content(), expectedUpdatedAt: page?.updatedAt ?? null });
      apply(await api<PageDetail>("POST", `/api/website/pages/${id}/publish`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * What the site's navigation loses if this page goes, naming the places.
   * Null when nothing points here. Semicolons between the trails, not commas:
   * a trail is already a chain of arrows, and a comma would be the weakest
   * punctuation at the one join that matters.
   */
  const navWarning = inNav.length ? `It comes out of the site’s navigation: ${inNav.map((p) => p.trail).join("; ")}.` : null;

  const takeOffline = async () => {
    if (!page) return;
    // 🛑 NO REFUSAL FOR THE TOP MENU. A page in the menu unpublishes like any
    // other: the header stops drawing it, and the confirmation below names the
    // top menu among the places it leaves.
    if (!(await confirmDiscard("Unpublishing the page"))) return;
    // The navigation is a consequence, not a breakage: the footer and the About
    // rail drop an unpublished page themselves (lib/site-routes.ts,
    // chromeLinkIsLive), so what is worth saying is where the page leaves, by
    // name, which is not the same sentence as a link that stops working.
    const warnings = [
      ...(navWarning ? [navWarning] : []),
      ...(inbound.length ? [`${inbound.join(", ")} link to this page, and those links will stop working.`] : []),
    ];
    // 🛑 THE HOUSE DIALOG, never a browser `confirm()`, which has none of
    // `Dialog`'s focus trap or Escape handling.
    // 🛑 IT ALWAYS ASKS WHEN SOMETHING GOES WITH IT. The pages under this one
    // come off the site too, and a section unpublished without being asked is the
    // one act on this screen that can take six pages down at once.
    if (warnings.length || alsoOff.length) {
      setHiding(warnings);
      return;
    }
    await hideNow();
  };

  const hideNow = async () => {
    setHiding(null);
    setBusy(true);
    try {
      apply(await api<PageDetail>("DELETE", `/api/website/pages/${id}/publish`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const slugParent = slug.includes("/") ? slug.slice(0, slug.lastIndexOf("/")) : "";
  const moveTo = `${slugParent ? `${slugParent}/` : ""}${moveLast.trim().replace(/^\/+|\/+$/g, "")}`;

  const changeAddress = async () => {
    // `apply` overwrites the body with the stored draft, so this asks about
    // unsaved edits first, like every handler that replaces the form.
    if (!(await confirmDiscard("Changing the address"))) return;
    setBusy(true);
    setError(null);
    try {
      apply(await api<PageDetail>("PUT", `/api/website/pages/${id}`, { slug: moveTo }));
      setMoving(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    try {
      await api("DELETE", `/api/website/pages/${id}`);
      navigate(homePath);
    } catch (e) {
      setError((e as Error).message);
      setConfirmDelete(false);
    }
  };

  if (!page) {
    return (
      <div className="flex flex-1 flex-col px-7 py-6">
        <Status message={error} className="text-ui-sm text-bad" />
        {!error && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
      </div>
    );
  }

  return (
    // A `<div>`: `Shell` already wraps every route in `<main id="admin-main">`,
    // so a `<main>` here is a second landmark inside the first (SectionNav.tsx).
    <div className="flex flex-1 flex-col">
      <div className="border-b border-border px-7 py-5">
        <Link
          to={homePath}
          // §13: a standalone link has to declare itself as a control — it is
          // not in running text, and on a phone it is how you leave the editor.
          className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0"
          onClick={(e) => {
            // 🛑 ALWAYS PREVENTED, THEN NAVIGATED BY HAND. The answer arrives a
            // dialog later and the click is over by then, so cancelling on it
            // is not available: the route out is taken when — and only when —
            // the promise says so. A modifier click is left alone, because
            // opening the list in a NEW tab leaves these edits exactly where
            // they are and there is nothing to warn about.
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            void confirmDiscard("Leaving this page").then((leave) => {
              if (leave) navigate(homePath);
            });
          }}
        >
          {home === "journal" ? "← Journal pages" : "← Pages"}
        </Link>
        <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-serif text-ui-page font-semibold">{meta.heading || "Untitled"}</h1>
            {/* 🛑 NOTHING FOR `published`: the page is open, it is live, and the
                only control near it says so. A draft, unpublished edits and a hidden
                page are all invisible from the page itself, which is exactly when a
                label earns its place. */}
            {/* The state is a pill: `.tag` is what every other status in the admin
                wears, and `PAGE_STATUS_TAG` is the list's own map, so the pill on this
                screen and the pill on the row that opened it cannot differ. */}
            {/* 🛑 THE PILL AND NOTHING ELSE. No sentence of mechanism beside it,
                which is the helper sentence docs/copy-style.md bans: the pill names
                the state and the button says the act. */}
            <p className="mt-1 flex flex-wrap items-center gap-2 text-ui-xs">
              {page.status !== "published" && (
                <span className={PAGE_STATUS_TAG[page.status]}>{PAGE_STATUS_LABELS[page.status]}</span>
              )}
              {dirty && <span className="text-warn">Unsaved edits</span>}
            </p>
            {websiteWriter && page.slug !== "" && (
              <div className="mt-3">
                <PageSits
                  pageId={page.id}
                  slug={page.slug}
                  label={meta.heading || page.slug}
                  onSite={isOnSite(page.status)}
                  onChanged={() => void api<PageDetail>("GET", `/api/website/pages/${id}`).then((p) => { setPage(p); setSlug(p.slug); })}
                />
              </div>
            )}
          </div>
          {/* 🛑 IT WRAPS. Four buttons in a nowrap row are wider than a 390px
              screen, which would put Publish, the one decision on the header, off
              the right-hand edge and scroll the whole editor sideways behind it. */}
          <div className="flex flex-wrap items-center gap-2">
            <button ref={historyBtnRef} type="button" className="btn btn-ghost" onClick={() => setHistoryOpen(true)}>
              Version history
            </button>
            {/* Saves first. Preview reads the stored DRAFT, so without this it
                would show the last save and not what is on screen — the one thing a
                preview must never do. */}
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy || !ready}
              onClick={async () => {
                // If the save failed, opening anyway shows the LAST SAVED copy
                // and not what is on screen — precisely what the comment above
                // says preview must never do. The error is already on screen.
                if (dirty && !(await save())) return;
                window.open(`/${page.slug}?preview=1`, "_blank", "noreferrer");
              }}
            >
              Preview
            </button>
            {siteOpenHref(page.slug, isOnSite(page.status)) !== null && (
              <a href={siteOpenHref(page.slug, isOnSite(page.status))!} target="_blank" rel="noreferrer" className="btn btn-ghost">
                Open on the site ↗
              </a>
            )}
            {/* ONE primary button. Saving is private; publishing is the decision. */}
            <SaveButton saving={busy || !ready} saved={saved} onClick={save} variant="ghost">
              Save draft
            </SaveButton>
            {/* 🛑 BESIDE THE PILL, NOT IN A DANGER ZONE, so taking a page off the
                site does not read as the same kind of act as destroying it.
                `linksLoaded` gates it because until the links answer is in, it does
                not know what it has to ask first.

                🛑 A RED OUTLINE, THE ROWS' OWN STYLE: Unpublish is `btn-destructive`
                on every row of Website → Pages, so it is here too. The solid red is
                the confirm in its dialog.

                🛑 NOT ON THE HOMEPAGE. Its layout is code and `/` always serves, so
                Unpublish would take nothing down: the Society's words would go and the
                shipped copy come back. The service refuses it too (`unpublishPage`). */}
            {page.published && linksLoaded && !fieldGroups && (
              <button ref={hideBtnRef} type="button" className="btn btn-destructive" disabled={busy} onClick={takeOffline}>
                {PAGE_UNPUBLISH_LABEL}
              </button>
            )}
            {/* 🛑 ONE WORD, WHATEVER STATE THE PAGE IS IN: one button writing one
                endpoint, which makes the page live with the words in the editor. */}
            <button type="button" className="btn btn-primary" disabled={busy || !ready} onClick={publish}>
              {PAGE_PUBLISH_LABEL}
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-3xl px-7 py-6">
        <Status message={error} className="text-ui-sm text-bad" />

        {/* A field page has no heading of its own: its layout places it. Showing
            the box anyway would be a control that does nothing. */}
        {!fieldGroups && (
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Page heading</span>
            <input className={inputCls} value={meta.heading} onChange={(e) => setMeta((m) => ({ ...m, heading: e.target.value }))} />
          </label>
          {/* Shown under the heading, and it orders the page among the pages
              beside it, newest first: the News section (lib/page-date.ts).
              Empty is no date, which is most pages. */}
          <label className="flex flex-col gap-1">
            <span className={lbl}>Date</span>
            <input type="date" className={inputCls} value={meta.date ?? ""} onChange={(e) => setMeta((m) => ({ ...m, date: e.target.value }))} />
          </label>
        </div>
        )}

        {/* 🛑 A STRUCTURED PAGE, and the form has to LOOK like the page it edits.
            This page's layout is code, so it edits NAMED TEXTS rather than one
            body, and each section is a bounded card carrying the name of the part
            of the homepage it fills in, so the screen shows where each field
            lands. */}
        {fieldGroups && (
          <div className="mt-8 flex max-w-3xl flex-col gap-5">
            {/* No paragraph explaining the screen, and no per-field hints. The
                named cards say which part of the page each group fills in, and the
                grey placeholder in every box is the live copy — clearing a box puts
                it back. */}
            {fieldGroups.map((group) => (
              <section key={group.title} className="rounded border border-border p-4">
                <h2 className="font-serif text-ui-lg font-semibold">{group.title}</h2>
                <div className="mt-3 flex flex-col gap-3">
                  {group.fields.map((f) => (
                    <label key={f.key} className="flex flex-col gap-1">
                      <span className={lbl}>{f.label}</span>
                      {f.multiline ? (
                        <textarea
                          className={`${inputCls} min-h-20 w-full`}
                          value={fields[f.key] ?? ""}
                          placeholder={f.fallback}
                          onChange={(e) => setFields((s) => ({ ...s, [f.key]: e.target.value }))}
                        />
                      ) : (
                        <input
                          className={`${inputCls} w-full`}
                          value={fields[f.key] ?? ""}
                          placeholder={f.fallback}
                          onChange={(e) => setFields((s) => ({ ...s, [f.key]: e.target.value }))}
                        />
                      )}
                    </label>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {!fieldGroups && (
          <div className="mt-8">
            <Suspense fallback={<div className="min-h-[24rem] rounded border border-border bg-surface" />}>
              {body === null ? (
                <div className="min-h-[24rem] rounded border border-border bg-surface" />
              ) : (
                <RichText html={body} onChange={setBody} pages={linkablePages} media={media} />
              )}
            </Suspense>
            {page.slug === "contact" && (
              <p className="mt-3 text-ui-sm text-foreground-muted">
                The address beside the form is changed in <Link to="/settings" className="underline">Settings › Society</Link>.
              </p>
            )}
          </div>
        )}

        {/* SETTINGS, below the content and separate from it. How the page is
            found, not what it says. */}
        {!fieldGroups && (
        <section className="mt-12 border-t border-border pt-5">
          <h2 className="font-serif text-ui-lg font-semibold">Page settings</h2>
          <div className="mt-3 grid gap-3">
            {/* Read-only, with its own action, so "Save draft" never moves the live
                page. Moving is one deliberate act with its own confirmation. */}
            <div className="flex flex-col gap-1">
              <span className={lbl}>Web address</span>
              <div className="flex flex-wrap items-center gap-2">
                <span className="mono text-ui-sm text-foreground">{ORG_DOMAIN}/{slug}</span>
                {/* 44px unless the pointer is a mouse (§61): it is the only way to move a page. Absent
                    on Privacy and Terms: the footer finds them by their address, and
                    the service refuses to move it. */}
                {websiteWriter && !isRequiredFooterPage(page.slug) && (
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center text-ui-xs text-primary hover:underline pointer-fine:min-h-0"
                    onClick={() => {
                      setMoveLast(slug.split("/").pop() ?? "");
                      setMoving(true);
                    }}
                  >
                    Change
                  </button>
                )}
              </div>
            </div>
            {websiteWriter && <OldAddresses pageId={page.id} slug={page.slug} />}
            <label className="flex flex-col gap-1">
              <span className={lbl}>Browser tab title</span>
              <div className="flex items-center gap-1">
                <input
                  className={`${inputCls} min-w-0 flex-1`}
                  value={meta.title}
                  placeholder={meta.heading}
                  onChange={(e) => setMeta((m) => ({ ...m, title: e.target.value }))}
                />
                {/* The Society's name is appended in code, so the pattern every
                    other page follows cannot be broken from here. */}
                <span className="mono shrink-0 text-ui-xs text-foreground-subtle">{TITLE_SUFFIX}</span>
              </div>
            </label>
            <label className="flex flex-col gap-1">
              <span className={lbl}>Search description</span>
              <input className={inputCls} value={meta.description} onChange={(e) => setMeta((m) => ({ ...m, description: e.target.value }))} />
            </label>
          </div>
        </section>
        )}

        {/* `linksLoaded` gates it: until the menu answer is in, the control
            does not know whether it is allowed to do what it says. */}
        {websiteWriter && !fieldGroups && linksLoaded && (
        <div className="mt-10 flex items-center gap-4 border-t border-border pt-4">
          {/* 🛑 DELETING IS ALL THAT IS LEFT DOWN HERE. Unpublish sits beside the
              pill in the header, next to the Publish it undoes, so taking a page
              off the site does not read as the same kind of act as destroying it.

              Quiet, but still 44px with a finger (§61): a control you are meant to
              reach for rarely is not a control you are meant to miss. */}
          <button
            ref={deleteBtnRef}
            type="button"
            className="inline-flex min-h-11 items-center text-ui-xs text-foreground-subtle hover:text-bad pointer-fine:min-h-0"
            onClick={() => setConfirmDelete(true)}
          >
            Delete this page
          </button>
        </div>
        )}
      </div>

      <VersionHistory
        published={!!page.published}
        pageId={page.id}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onRestored={apply}
        onRestoreFailed={setError}
        canDiscard={() => confirmDiscard("Restoring an earlier version")}
        returnFocusRef={historyBtnRef}
      />

      <Dialog
        open={moving}
        onClose={() => setMoving(false)}
        title="Change the web address"
        actions={
          <>
            <button type="button" className="btn btn-primary" disabled={busy || !moveTo.trim() || moveTo === slug} onClick={changeAddress}>
              Change
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMoving(false)}>
              Keep this address
            </button>
          </>
        }
      >
        <Status message={error} className="text-ui-sm text-bad" />
        {/* 🛑 ONLY THE LAST PART IS EDITABLE, so a page cannot leave its
            section by accident, taking its place in the About sidebar with it
            and leaving a redirect from an address that was never wrong.

            Moving a page BETWEEN sections is "Move to…" on the page's row in
            Website → Pages. The pages under this one follow a change made here
            too, each keeping its own last part (services/site-pages.ts,
            `movePage`). */}
        <label className="flex flex-col gap-1">
          <span className={lbl}>New address</span>
          <div className="flex items-center gap-1">
            <span className="mono shrink-0 text-ui-xs text-foreground-subtle">
              {ORG_DOMAIN}/{slugParent ? `${slugParent}/` : ""}
            </span>
            <input
              className={`${inputCls} min-w-0 flex-1`}
              value={moveLast}
              aria-label="The last part of the address"
              onChange={(e) => setMoveLast(e.target.value)}
            />
          </div>
          {/* Under the field it qualifies, not above it as a warning. */}
          <span className="text-ui-xs text-foreground-subtle">
            {page.published ? "The old address will redirect here, and is listed on this page." : "This page isn't on the site yet, so nothing redirects."}
          </span>
        </label>
      </Dialog>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete /${page.slug}?`}
        consequence={
          inMenu
            ? // Not a consequence at all when it can't happen: the dialog says
              // why the button below it is dead, and where to undo that.
              `“${inMenu}” is in the top menu. Move it out of the menu before deleting this page.`
            : [
                navWarning ?? "",
                inbound.length ? `Linked to from ${inbound.join(", ")}.` : "",
                "The page, its text and its history are gone for good.",
              ]
                .filter(Boolean)
                .join(" ")
        }
        returnFocusRef={deleteBtnRef}
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" disabled={inMenu !== null} onClick={remove}>
              Delete
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(false)}>
              Keep it
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      {/* 🛑 THE SAME SHAPE AS THE PAGES SCREEN'S, because it is the same act
          arriving from the other screen: the pages that go with it BY NAME
          first, then what this one costs. A dialog lists files, not themes
          (docs/copy-style.md) — the same rule about pages. */}
      <Dialog
        open={hiding !== null}
        onClose={() => setHiding(null)}
        title={`Unpublish /${page.slug}?`}
        size="confirm"
        returnFocusRef={hideBtnRef}
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" disabled={busy} onClick={() => void hideNow()}>
              {PAGE_UNPUBLISH_LABEL}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setHiding(null)}>
              Keep it on the site
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-ui-sm">
          {alsoOff.length > 0 && (
            <>
              <span className={lbl}>These pages come off the site too</span>
              <ul className="flex list-disc flex-col gap-1 pl-5 text-foreground">
                {alsoOff.map((p) => (
                  <li key={p.id}>{p.name}</li>
                ))}
              </ul>
            </>
          )}
          {/* A rule between the pages and what happens, for the reason the
              Pages screen's copy of this dialog has one.

              No line saying the text stays and Publish puts it back: that is the
              mechanism, under a button already called Unpublish. So the list can
              be empty, and is then not drawn. */}
          {(hiding ?? []).length > 0 && (
            <ul
              className={`flex list-disc flex-col gap-1 pl-5 text-foreground${alsoOff.length > 0 ? " mt-1 border-t border-border pt-3" : ""}`}
            >
              {(hiding ?? []).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      </Dialog>

      {/* The unsaved-edits guard (`confirmDiscard`). One dialog for all four
          acts that replace the form: the act names itself in the title, and the
          two buttons are the only two answers. "Keep editing" rather than
          "Cancel" — Cancel next to "Changing the address" reads as cancelling
          the move, which is not what the safe button does. */}
      <Dialog
        open={discard !== null}
        onClose={() => answerDiscard(false)}
        title={`${discard?.what ?? "This"} will lose your unsaved edits`}
        size="confirm"
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" onClick={() => answerDiscard(true)}>
              Leave without saving
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => answerDiscard(false)}>
              Keep editing
            </button>
          </>
        }
      >
        {null}
      </Dialog>
    </div>
  );
}

type Redirect = { id: string; fromSlug: string; createdAt: string };

/**
 * The addresses this page used to have, each still forwarding here. Written
 * automatically when the address changes — nobody has to know a redirect is a
 * thing — and shown because the Society should be able to see what its own site
 * is doing, and stop one: a redirect kept forever holds an address hostage.
 */
function OldAddresses({ pageId, slug }: { pageId: string; slug: string }) {
  const [redirects, setRedirects] = useState<Redirect[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Redirect | null>(null);

  // Re-read when the address changes: saving a move writes a redirect, and the
  // list underneath the field should show it without a reload.
  useEffect(() => {
    let live = true;
    api<{ redirects: Redirect[] }>("GET", `/api/website/pages/${pageId}/redirects`)
      .then((d) => live && setRedirects(d.redirects))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [pageId, slug]);

  // 🛑 CONFIRMED, and for the same reason as on the Redirects screen: nothing in
  // Harbour ADDS a redirect. They are only ever written as a side effect of
  // moving a page, so stopping one by mistake means an address that worked this
  // morning now 404s, and the only way back is to move the page there and move
  // it back again. One action, one behaviour, wherever it is pressed.
  const stop = async () => {
    const r = confirming;
    setConfirming(null);
    if (!r) return;
    try {
      await api("DELETE", `/api/website/pages/${pageId}/redirects`, { redirectId: r.id });
      const d = await api<{ redirects: Redirect[] }>("GET", `/api/website/pages/${pageId}/redirects`);
      setRedirects(d.redirects);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!redirects?.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className={lbl}>Redirects to this page</span>
      <Status message={error} className="text-ui-sm text-bad" />
      <ul className="flex flex-col">
        {redirects.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-4 border-b border-border py-2 text-ui-sm">
            <span className="mono text-ui-xs text-foreground-subtle">/{r.fromSlug} → /{slug}</span>
            {/* 44px unless the pointer is a mouse (§61), like "Change" and "Delete this page". */}
            <button
              type="button"
              className="inline-flex min-h-11 shrink-0 items-center text-ui-xs text-foreground-subtle hover:text-bad pointer-fine:min-h-0"
              onClick={() => setConfirming(r)}
            >
              Stop forwarding
            </button>
          </li>
        ))}
      </ul>

      <Dialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={confirming ? `Stop forwarding /${confirming.fromSlug}?` : ""}
        consequence={
          confirming
            ? `Anything still pointing at /${confirming.fromSlug} — an email, a back issue, a printed leaflet — will get "page not found" instead of this page. Harbour cannot put it back.`
            : ""
        }
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" onClick={stop}>
              Stop forwarding
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirming(null)}>
              Keep forwarding
            </button>
          </>
        }
      >
        {null}
      </Dialog>
    </div>
  );
}

type EditablePage = { id: string; heading: string; slug: string };

type Version = { id: string; publishedBy: string | null; createdAt: string; isCurrent: boolean };

const when = (iso: string): string =>
  shortDateTime(new Date(iso));

/**
 * Every time this page was published, newest first. A dialog off a header
 * button, not a disclosure at the foot of the form: looking at history is a
 * different mode from editing.
 *
 * Restoring loads that version into the draft. It does not put it back on the
 * site — publishing it does, which is the same rule as every other change here.
 */
function VersionHistory({
  pageId,
  published,
  open,
  onClose,
  onRestored,
  onRestoreFailed,
  canDiscard,
  returnFocusRef,
}: {
  pageId: string;
  /** A page can be live and have no history: the imported one was published by
   *  a migration, not by anybody pressing Publish. "Hasn't been published yet"
   *  is the wrong sentence for it. */
  published: boolean;
  open: boolean;
  onClose: () => void;
  onRestored: (p: PageDetail) => void;
  /** A failed RESTORE, reported to the page rather than to this dialog. Loading
   *  the list is the other way round, below: "couldn't load the history" is
   *  about the dialog and belongs in it, whereas by the time a restore fails
   *  `canDiscard` may have closed the dialog to ask its question — and an error
   *  written into a shut dialog is an error nobody is shown. */
  onRestoreFailed: (message: string) => void;
  /** Asks about unsaved edits before a restore replaces them. Resolves true to
   *  go ahead; it may CLOSE this dialog on the way, so nothing after the await
   *  should assume the list is still on screen. */
  canDiscard: () => Promise<boolean>;
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setVersions(null);
    api<{ versions: Version[] }>("GET", `/api/website/pages/${pageId}/versions`)
      .then((d) => setVersions(d.versions))
      .catch((e: Error) => setError(e.message));
  }, [open, pageId]);

  const restore = async (versionId: string) => {
    setError(null);
    if (!(await canDiscard())) return;
    try {
      onRestored(await api<PageDetail>("POST", `/api/website/pages/${pageId}/versions`, { versionId }));
      onClose();
    } catch (e) {
      onRestoreFailed((e as Error).message);
      onClose();
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Version history"
      size="inventory"
      returnFocusRef={returnFocusRef}
      actions={
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
      }
    >
      <Status message={error} className="text-ui-sm text-bad" />
      {versions === null && !error && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
      {versions?.length === 0 && (
        <p className="text-ui-sm text-foreground-subtle">
          {published
            ? "Nothing to go back to yet. The version on the site now will be kept here the next time you publish."
            : "This page hasn't been published yet, so there's nothing to go back to."}
        </p>
      )}
      <ul className="flex flex-col">
        {(versions ?? []).map((v) => (
          <li key={v.id} className="flex items-center justify-between gap-4 border-b border-border py-2.5 text-ui-sm">
            <span className="text-foreground">
              {when(v.createdAt)}
              {v.publishedBy && <span className="text-foreground-subtle"> · {v.publishedBy}</span>}
              {v.isCurrent && <span className="text-good"> · on the site now</span>}
            </span>
            {!v.isCurrent && (
              <button type="button" className="shrink-0 text-ui-xs text-primary hover:underline" onClick={() => restore(v.id)}>
                Restore into draft
              </button>
            )}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}