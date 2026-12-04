import { useContext, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";

import { Dialog } from "./Dialog";
import { PageSits } from "./PageSits";
import { Status } from "./Status";
import { MeContext } from "./me-context";
import { api } from "./apiFetch";
import { lbl } from "./field-styles";
import { editWhere, notEditable, type PageRow } from "./WebsitePages";
import { childrenOf } from "./WebsiteNavTree";
import { PAGE_PUBLISH_LABEL, PAGE_STATUS_LABELS, PAGE_STATUS_TAG, PAGE_UNPUBLISH_LABEL, isOnSite, type PublishFrom } from "../lib/site-blocks";
import { isJournalPage, nameFromSlug, siteOpenHref } from "../lib/site-routes";
import { navSectionOf, pageIdsUnderSection, pageMenuName, type NavTreeEntry } from "../lib/site-nav";
import { sectionForPath, sectionInfo, type AppSectionKey } from "../lib/site-sections";
import { roleCan } from "../lib/capabilities";

type Unpublishing = { alsoOff: { id: string; name: string }[] };

/**
 * The small screen of a page the office does not edit on the Website's own
 * editor: edited in People, Events, the Journal or Membership tiers, built in
 * code, or generated. What its row's three-dot menu used to hold, and nothing
 * more: Open on the site, where it sits (Change), and Unpublish where that page
 * can be unpublished today.
 *
 * 🛑 THE RULES ABOUT WHICH CAN BE UNPUBLISHED ARE THE ROW'S, UNCHANGED. The three
 * app sections (Find a therapist, Events, the Journal) take their addresses
 * offline; a page with a record does, unless it is Privacy or Terms (footer-only,
 * which is a promise about reachability) or a Journal page and the role has no
 * Journal; a plain code route (Contact, Committee) has no way off the site
 * anywhere in Harbour, so it has no control: an absent one is honest, a dead one
 * is not.
 */
export function PageElsewhere() {
  const me = useContext(MeContext);
  const slug = useParams()["*"] ?? "";
  const [pages, setPages] = useState<PageRow[] | null>(null);
  const [tree, setTree] = useState<NavTreeEntry[]>([]);
  const [offline, setOffline] = useState<AppSectionKey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [unpublishing, setUnpublishing] = useState<Unpublishing | null>(null);

  const load = async () => {
    try {
      const [p, n] = await Promise.all([
        api<{ pages: PageRow[] }>("GET", "/api/website/pages"),
        api<{ tree: NavTreeEntry[]; offline: AppSectionKey[] }>("GET", "/api/website/nav"),
      ]);
      setPages(p.pages);
      setTree(n.tree ?? []);
      setOffline(n.offline ?? []);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, [slug]);

  if (!me) return null;
  const back = (
    <Link to="/website" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0">
      ← Pages
    </Link>
  );
  if (pages === null) {
    return (
      <div className="flex flex-1 flex-col px-7 py-6">
        {back}
        <Status message={error} className="text-ui-sm text-bad" />
        {!error && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
      </div>
    );
  }

  const page = pages.find((p) => p.slug === slug);
  const menu = tree.filter((e) => e.root === "menu");
  const entry = menu.find((e) => e.slug === slug && (page ? e.pageId === page.id : e.pageId === null)) ?? null;
  const sectionEntry = menu.find((e) => e.slug === slug && navSectionOf(e)) ?? null;
  const section = sectionEntry ? navSectionOf(sectionEntry) : null;
  const name = page ? pageMenuName(page.title, page.heading, page.slug) : (entry?.label ?? nameFromSlug(slug));
  const edit = page ? editWhere(page, me) : notEditable(slug, me);
  const onSite = section ? !offline.includes(section) : page ? isOnSite(page.status) : true;
  const openHref = siteOpenHref(slug, onSite);
  const mayChange = !isJournalPage(slug) || roleCan(me.roles, "journal", "write");

  /** Whether this page has a way off the site, and which. */
  const control: "section" | "page" | null = section ? "section" : page && mayChange && !menu.some((e) => e.pageId === page.id && e.required) ? "page" : null;
  const required = page ? menu.concat(tree).some((e) => e.pageId === page.id && e.required) : false;

  const askUnpublish = async () => {
    setError(null);
    try {
      if (section && sectionEntry) {
        const filed = new Set(pageIdsUnderSection(menu, section));
        const under = (id: string): NavTreeEntry[] => childrenOf(menu, id, "menu").flatMap((e) => [e, ...under(e.id)]);
        const listed = new Set<string>();
        const alsoOff = under(sectionEntry.id)
          .filter((e) => {
            if (e.pageId) {
              const p = pages.find((x) => x.id === e.pageId);
              if (!filed.has(e.pageId) || !p || !isOnSite(p.status) || listed.has(e.pageId)) return false;
              listed.add(e.pageId);
              return true;
            }
            return e.slug !== null && sectionForPath(`/${e.slug}`) === section;
          })
          .map((e) => ({ id: e.id, name: e.label }));
        setUnpublishing({ alsoOff });
      } else if (page) {
        // 🛑 NO REFUSAL FOR THE TOP MENU: a page in it unpublishes like any other.
        const d = await api<{ alsoOff: { id: string; name: string }[] }>("GET", `/api/website/pages/${page.id}/inbound-links`);
        setUnpublishing({ alsoOff: d.alsoOff });
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const run = async (act: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await act();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const setSection = (key: AppSectionKey, off: boolean) =>
    run(() => api("PUT", "/api/website/sections", { offline: off ? [...offline, key] : offline.filter((k) => k !== key) }));
  const unpublishNow = async () => {
    setUnpublishing(null);
    if (section) await setSection(section, true);
    else if (page) await run(() => api("DELETE", `/api/website/pages/${page.id}/publish`));
  };
  // A page's Publish puts it back as it was (`last-published`): no words nobody has seen.
  const publishNow = () => {
    if (section) return setSection(section, false);
    const from: PublishFrom = "last-published";
    if (page) return run(() => api("POST", `/api/website/pages/${page.id}/publish`, { from }));
  };

  return (
    <div className="flex flex-1 flex-col">
      <div className="border-b border-border px-7 py-5">
        {back}
        <h1 className="mt-1 font-serif text-ui-page font-semibold">{name}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-ui-xs">
          <span className={PAGE_STATUS_TAG[section && !onSite ? "offline" : (page?.status ?? "published")]}>
            {PAGE_STATUS_LABELS[section && !onSite ? "offline" : (page?.status ?? "published")]}
          </span>
          <span className="mono text-foreground-subtle">/{slug}</span>
        </p>
      </div>

      <div className="flex max-w-2xl flex-col gap-5 px-7 py-6">
        <Status message={error} className="text-ui-sm text-bad" />

        <div className="flex flex-col gap-1">
          <span className={lbl}>Edit</span>
          {edit.to ? (
            <Link to={edit.to} className="inline-flex min-h-11 items-center text-ui-sm text-primary no-underline hover:underline pointer-fine:min-h-6">
              {edit.label}
            </Link>
          ) : (
            <span className="text-ui-sm text-foreground-subtle">{edit.label}</span>
          )}
        </div>

        {openHref !== null && (
          <div>
            <a href={openHref} target="_blank" rel="noreferrer" className="btn btn-ghost">
              Open on the site ↗
            </a>
          </div>
        )}

        <PageSits pageId={page?.id ?? null} slug={slug} label={name} onSite={onSite} onChanged={() => void load()} />

        {control && !required && (
          <div>
            {onSite ? (
              <button type="button" className="btn btn-destructive" disabled={saving} onClick={() => void askUnpublish()}>
                {PAGE_UNPUBLISH_LABEL}
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => void publishNow()}>
                {PAGE_PUBLISH_LABEL}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 🛑 THE PAGES GO FIRST, BY NAME. Unpublishing a section takes the pages
          under it with it, and a count would be the dialog asking somebody to go
          and look. Then ONE line of what a visitor loses. */}
      <Dialog
        open={unpublishing !== null}
        onClose={() => setUnpublishing(null)}
        title={`Unpublish “${name}”?`}
        size="confirm"
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" disabled={saving} onClick={() => void unpublishNow()}>
              {PAGE_UNPUBLISH_LABEL}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setUnpublishing(null)}>
              Keep it on the site
            </button>
          </>
        }
      >
        {unpublishing && (
          <div className="flex flex-col gap-2 text-ui-sm">
            {unpublishing.alsoOff.length > 0 && (
              <>
                <span className={lbl}>These pages come off the site too</span>
                <ul className="flex list-disc flex-col gap-1 pl-5 text-foreground">
                  {unpublishing.alsoOff.map((p) => (
                    <li key={p.id}>{p.name}</li>
                  ))}
                </ul>
              </>
            )}
            <ul className={`flex list-disc flex-col gap-1 pl-5 text-foreground${unpublishing.alsoOff.length > 0 ? " mt-1 border-t border-border pt-3" : ""}`}>
              {section ? (
                sectionInfo(section).consequence.map((line) => <li key={line}>{line}</li>)
              ) : (
                <li>
                  <span className="mono">/{slug}</span> stops answering.
                </li>
              )}
            </ul>
          </div>
        )}
      </Dialog>
    </div>
  );
}
