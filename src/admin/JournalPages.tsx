import { useState, type ReactNode } from "react";

import { PAGE_STATUS_LABELS, PAGE_STATUS_TAG, PAGE_UNPUBLISH_LABEL, isOnSite, type PageStatus, type PublishFrom } from "../lib/site-blocks";
import { siteOpenHref } from "../lib/site-routes";
import { pageMenuName } from "../lib/site-nav";
import { Dialog } from "./Dialog";
import { SettingsSubPage } from "./SectionNav";
import { ListLayout } from "./ListLayout";
import { JournalSidebar } from "./SectionRails";
import { WebsiteSidebar } from "./WebsiteNav";
import { Status } from "./Status";
import { Headings, PlainRow, visibilityAct } from "./WebsiteNavTree";
import { api } from "./apiFetch";
import { lbl } from "./field-styles";
import { useLoad } from "./useLoad";

type JournalPage = { id: string; slug: string; title: string; heading: string; status: PageStatus };
type Unpublishing = { page: JournalPage; name: string; alsoOff: { id: string; name: string }[] };

// Journal → Pages: the journal's own pages on the public site, edited here by
// the people who write them. The rows are Website → Pages' (`PlainRow`), minus
// what a Journal admin may not do: there is no grip and no Order because the
// pages' place in the menu is Website's, and no Move to… for the same reason.
// Publish and Unpublish are theirs, so each row has them.
export function JournalPages() {
  return (
    <HomePages
      noun="the journal's pages"
      url="/api/journal/pages"
      editTo={(id) => `/journal/pages/${id}`}
      wrap={(list) => (
        <SettingsSubPage backTo="/journal" backLabel="Journal" title="Journal pages" rail={<JournalSidebar />}>
          {list}
        </SettingsSubPage>
      )}
    />
  );
}

// Website → Pages for a role whose Website is its own pages (the Circular
// editor, lib/role-homes.ts): the same rows, in the Website section's own
// frame, and the editor is the Website one.
export function CircularPages() {
  return (
    <HomePages
      noun="your pages"
      url="/api/website/pages"
      editTo={(id) => `/website/pages/${id}`}
      wrap={(list) => (
        <ListLayout tools={<WebsiteSidebar />}>
          <div className="border-b border-border px-7 py-5">
            <h1 className="font-serif text-ui-page font-semibold">Pages</h1>
          </div>
          <div className="px-7 py-6">{list}</div>
        </ListLayout>
      )}
    />
  );
}

function HomePages({ noun, url, editTo, wrap }: { noun: string; url: string; editTo: (id: string) => string; wrap: (list: ReactNode) => ReactNode }) {
  const { data, error, reload } = useLoad<{ pages: JournalPage[] }>(noun, url);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [unpublishing, setUnpublishing] = useState<Unpublishing | null>(null);

  const run = async (act: () => Promise<unknown>) => {
    setSaving(true);
    setFailure(null);
    try {
      await act();
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  // A row's Publish puts a page back as it was when it came off; the editor's
  // Publish is the one that puts a draft on the site (as Website → Pages does).
  const publish = (p: JournalPage) => run(() => api("POST", `/api/website/pages/${p.id}/publish`, { from: "last-published" satisfies PublishFrom }));
  const askUnpublish = async (p: JournalPage, name: string) => {
    setFailure(null);
    try {
      const d = await api<{ alsoOff: { id: string; name: string }[] }>("GET", `/api/website/pages/${p.id}/inbound-links`);
      setUnpublishing({ page: p, name, alsoOff: d.alsoOff });
    } catch (e) {
      setFailure((e as Error).message);
    }
  };
  const unpublishNow = async () => {
    const what = unpublishing;
    setUnpublishing(null);
    if (what) await run(() => api("DELETE", `/api/website/pages/${what.page.id}/publish`));
  };

  return wrap(
    <>
      <Status message={error ?? failure} className="text-ui-sm text-bad" />
      {data && (
        <section data-journal-pages>
          <Headings />
          <ul className="m-0 list-none p-0">
            {data.pages.map((p) => {
              const name = pageMenuName(p.title, p.heading, p.slug);
              return (
                <PlainRow
                  key={p.id}
                  name={name}
                  slug={p.slug}
                  openHref={siteOpenHref(p.slug, isOnSite(p.status))}
                  status={<span className={PAGE_STATUS_TAG[p.status]}>{PAGE_STATUS_LABELS[p.status]}</span>}
                  edit={{ label: "Edit here", to: editTo(p.id), here: true }}
                  acts={[
                    visibilityAct({
                      name,
                      published: isOnSite(p.status),
                      disabled: saving,
                      onPublish: () => void publish(p),
                      onUnpublish: () => void askUnpublish(p, name),
                    }),
                  ]}
                  attrs={{ "data-page-row": p.slug }}
                />
              );
            })}
          </ul>
        </section>
      )}
      <Dialog
        open={unpublishing !== null}
        onClose={() => setUnpublishing(null)}
        title={unpublishing ? `Unpublish “${unpublishing.name}”?` : ""}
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
              <li>
                <span className="mono">/{unpublishing.page.slug}</span> stops answering.
              </li>
            </ul>
          </div>
        )}
      </Dialog>
    </>,
  );
}
