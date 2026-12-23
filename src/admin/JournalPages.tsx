import { type ReactNode } from "react";

import { PAGE_STATUS_LABELS, PAGE_STATUS_TAG, type PageStatus } from "../lib/site-blocks";
import { pageMenuName } from "../lib/site-nav";
import { SettingsSubPage } from "./SectionNav";
import { ListLayout } from "./ListLayout";
import { JournalSidebar } from "./SectionRails";
import { WebsiteSidebar } from "./WebsiteNav";
import { Status } from "./Status";
import { Headings, PlainRow } from "./WebsiteNavTree";
import { useLoad } from "./useLoad";

type JournalPage = { id: string; slug: string; title: string; heading: string; status: PageStatus };

// Journal → Pages: the journal's own pages on the public site, edited here by
// the people who write them. The rows are Website → Pages' (`PlainRow`): a row
// opens the page, where Publish, Unpublish and Open on the site are. No grip
// and no Order, because the pages' place in the menu is Website's.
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
  const { data, error } = useLoad<{ pages: JournalPage[] }>(noun, url);
  return wrap(
    <>
      <Status message={error} className="text-ui-sm text-bad" />
      {data && (
        <section data-journal-pages>
          <Headings />
          <ul className="m-0 list-none p-0">
            {data.pages.map((p) => (
              <PlainRow key={p.id} name={pageMenuName(p.title, p.heading, p.slug)} slug={p.slug} status={<span className={PAGE_STATUS_TAG[p.status]}>{PAGE_STATUS_LABELS[p.status]}</span>} nameTo={editTo(p.id)} attrs={{ "data-page-row": p.slug }} />
            ))}
          </ul>
        </section>
      )}
    </>,
  );
}
