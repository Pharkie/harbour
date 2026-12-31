import { extname } from "node:path";

import { asc } from "drizzle-orm";

import { db } from "../db/client.js";
import { siteFiles, sitePages } from "../db/schema/index.js";
import { sanitizePageHtml } from "../lib/html-sanitize.js";
import { splitPageBody, withLiveFigures, type FigureKind } from "../lib/page-body.js";
import { figureKindsInBody } from "../lib/page-nodes.js";
import { parsePageContent, withLiveLinks, type SitePageContent } from "../lib/site-blocks.js";
import { membersOnlyFolderIds } from "./site-media.js";
import { isPictureType } from "../lib/site-files.js";
import { FIELD_PAGES, fieldText, isFieldPage } from "../lib/site-fields.js";
import { toAscii } from "../lib/journal-archive.js";
import { makeZip, type ZipEntry } from "../lib/zip.js";
import { longDayKey } from "../lib/format.js";
import { navLabel } from "../lib/site-nav.js";
import { listNav } from "./site-nav.js";
import { recordAudit } from "./audit.js";
import { assertSection, type Actor } from "./authz.js";
import { listedTherapistCount } from "./directory.js";
import { activeMemberCount } from "./members.js";
import { getObject } from "./storage.js";
import { ORG_SHORT_NAME, orgFileName } from "../lib/org.js";
import { NEWSLETTER } from "../lib/modules.js";

/**
 * THE OFF-RAMP THIS SECTION OWES (docs/website-editing.md, "off-ramp
 * obligation"). The site's words live in the database, not the repository, so
 * this is how anyone reads, copies or re-hosts them without Harbour.
 *
 * One zip holding every page as readable HTML, every published document and
 * every image, with a README that says what is in it. A browser opens the HTML
 * and a file manager opens the rest.
 */

// The website's type and colours for a folder of pages opened from a disk
// (ds/typography.html, "Outside the browser"): each face named first, in case
// the reader has it installed, then the fallback it names; a section page's
// prose sizes; ink headings at 600; the section rule; the callout, the notice
// in teal (teal-700 rule on teal-100).
const PAGE_CSS = `body{font-family:"Source Sans 3",-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-size:1.125rem;max-width:46rem;margin:3rem auto;padding:0 1.5rem;line-height:1.6;color:#16120f;background:#f7f6f4}
h1,h2,h3,h4{font-family:Lora,Georgia,'Times New Roman',serif;font-weight:600;color:#16120f}
h1{font-size:2.5rem;line-height:1.15;margin:.5rem 0 1rem}h2{font-size:1.875rem;line-height:1.2;margin-top:2.25rem}h3{font-size:1.25rem;line-height:1.3}
a{color:#1c7073}b,strong{font-weight:600}hr{border:0;border-top:1px solid #706861;margin:2.5rem 0 1rem}
.kicker{font-family:'JetBrains Mono',ui-monospace,'SF Mono',Menlo,monospace;font-size:.75rem;letter-spacing:.12em;text-transform:uppercase;color:#706861}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #e2dbd5;padding:.5rem 1rem .5rem 0;text-align:left}
figure{margin:2rem 0}img{max-width:100%}figcaption{font-size:.875rem;color:#706861}
.callout,aside[data-callout]{display:block;margin:1.5rem 0;border-left:3px solid #1c7073;background:#e6f4f4;padding:1rem 1.25rem}
aside[data-callout] p{margin:0}aside[data-callout] p+p{margin-top:.6rem}`;

const escape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A page's address as one flat filename. Slashes become "__" so a nested
 * address is a single file a browser opens from a folder, with no server.
 *
 * Only ever called for a page that is actually written to `pages/`, which is
 * why it needs no empty-slug case — see the field-page skip below.
 */
const flatName = (slug: string): string => `${slug.replace(/\//g, "__")}.html`;

/** One stable name per exported file, including on case-insensitive filesystems. */
function exportNames(files: { id: string; filename: string }[]): Map<string, string> {
  // The ZIP writer requires printable ASCII. Old filenames may also contain
  // path separators, traversal segments or characters that Windows rejects.
  const safeName = (filename: string): string => {
    const name = toAscii(filename).replace(/[<>:"/\\|?*]/g, "-").replace(/\.\./g, "-").trim().replace(/[. ]+$/, "") || "file";
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name;
  };
  const nameKey = (name: string): string => name.toLowerCase();
  const names = files.map((file) => ({ id: file.id, name: safeName(file.filename) }));
  // Reserve the library's natural names before allocating any suffix, so a
  // duplicate foo.pdf cannot take an existing foo-2.pdf's name.
  const reserved = new Set(names.map(({ name }) => nameKey(name)));
  const nextSuffix = new Map<string, number>();
  const result = new Map<string, string>();
  for (const { id, name } of names) {
    let candidate = name;
    const key = nameKey(name);
    let suffix = nextSuffix.get(key) ?? 1;
    if (suffix > 1) {
      const ext = extname(name);
      const stem = name.slice(0, name.length - ext.length);
      do {
        candidate = `${stem}-${suffix++}${ext}`;
      } while (reserved.has(nameKey(candidate)));
    }
    nextSuffix.set(key, suffix === 1 ? 2 : suffix);
    reserved.add(nameKey(candidate));
    result.set(id, candidate);
  }
  return result;
}

export type SiteExport = { filename: string; bytes: Uint8Array; counts: { pages: number; images: number; files: number } };

export async function exportWebsite(actor: Actor, now: Date = new Date()): Promise<SiteExport> {
  assertSection(actor, "website", "read");

  const [pages, files] = await Promise.all([
    db.select().from(sitePages).orderBy(asc(sitePages.slug)),
    db.select().from(siteFiles).orderBy(asc(siteFiles.title), asc(siteFiles.id)),
  ]);
  // One library in the database, two folders in the zip: somebody opening it
  // wants the pictures apart from the policies, whatever the table looks like.
  /**
   * 🛑 MEMBERS-ONLY FILES ARE NOT IN THE ZIP, for size before privacy.
   *
   * This export reads every file's bytes into memory and builds ONE
   * `Uint8Array`. The newsletter archive is 26 issues and 264 MB, so
   * including it would hold half a gigabyte of buffers in one request, enough to
   * take the site down from a screen that gives no hint of it.
   *
   * Nothing is lost: the archive is in the nightly backup and mirrored to R2 like
   * the rest of the uploads directory, which is the real off-ramp. This zip is a
   * copy of the PUBLISHED pages and the documents on them, and the README says
   * so. And a members-only file should not arrive in a Downloads folder as a
   * side effect of exporting the website. Pictures in a members-only folder are
   * left out the same way.
   */
  const membersOnly = await membersOnlyFolderIds();
  const isMembersOnly = (f: (typeof files)[number]): boolean => Boolean(f.folderId && membersOnly.has(f.folderId));
  const published = files.filter((f) => !isMembersOnly(f));
  const images = published.filter((f) => isPictureType(f.contentType));
  const documents = published.filter((f) => !isPictureType(f.contentType));
  const withheld = files.length - published.length;

  /**
   * 🛑 A FIELD PAGE IS NOT A PAGE, and exporting it as one produces a lie.
   *
   * The homepage's row (slug = the empty string) carries no body by design: `/`
   * is a code route, `src/pages/index.astro`, and the Society owns its
   * SENTENCES through named fields (lib/site-fields.ts). Through the page
   * path it would come out as an empty shell named `pages/.html`, and as
   * `index.html` it would be a blank page at the very file a browser opens for
   * the folder. So it is skipped, and its words go to `fields.md`.
   */
  const contentPages = pages.filter((p) => !isFieldPage(p.slug));
  const fieldPages = pages.filter((p) => isFieldPage(p.slug));

  const imageNames = exportNames(images);
  const docNames = exportNames(documents);

  const pageLinks = new Map(pages.map((p) => [p.id, { slug: p.slug }]));
  // What is IN the zip, which is not every row — see the field-page note above.
  const slugSet = new Set(contentPages.map((p) => p.slug));
  const flatHref = (slug: string): string => `./${flatName(slug)}`;

  // The two live figures a body can quote, fetched once and only if a page
  // actually asks — the export should cost what the pages cost.
  let figuresCache: Promise<Partial<Record<FigureKind, number>>> | null = null;
  const figures = () =>
    (figuresCache ??= (async () => ({
      listedTherapists: await listedTherapistCount(),
      activeMembers: await activeMemberCount(),
    }))());

  /**
   * A page's ONE BODY as standalone HTML — the same sanitise →
   * resolve → substitute order as PageBlocks.astro, then media addresses
   * rewritten to the zip's own folders so the file works with no server.
   */
  const bodyExportHtml = async (content: SitePageContent): Promise<string> => {
    let html = withLiveLinks(sanitizePageHtml(content.body), pageLinks);
    html = withLiveFigures(html, figureKindsInBody(html).length ? await figures() : {});
    html = html.replace(/src="\/api\/website\/image\/([0-9a-fA-F-]{36})"/g, (whole, id: string) => {
      const name = imageNames.get(id);
      return name ? `src="../images/${escape(encodeURIComponent(name))}"` : whole;
    });
    html = html.replace(/href="\/api\/website\/document\/([0-9a-fA-F-]{36})"/g, (whole, id: string) => {
      const name = docNames.get(id);
      return name ? `href="../files/${escape(encodeURIComponent(name))}"` : whole;
    });
    // Internal links withLiveLinks just resolved to /slug point at pages that
    // are IN the zip — send them to the sibling file instead of the live site.
    // `slugSet` is what was WRITTEN, so a link to the homepage — `href="/"`,
    // the empty slug — is left pointing at the live site, which is the only
    // true answer: its layout is code and no file in here renders it.
    html = html.replace(/href="\/([^"#?]*)"/g, (whole, slug: string) => (slugSet.has(slug) ? `href="${flatHref(slug)}"` : whole));
    return splitPageBody(html)
      .map((seg) => {
        if (seg.kind === "html") return seg.html;
        if (seg.kind === "documents") return `<p class="callout"><em>A live folder listing appears here on the site. See the files folder.</em></p>`;
        // 🛑 A BUTTON IS THE ONE PLACED OBJECT THAT EXPORTS AS ITSELF, because
        // it is a link with a style and the style is the only part that cannot
        // travel. Writing "a button lives here" would lose the words and the
        // address — the two things somebody re-hosting these files needs — over
        // a colour. The others carry no content to lose: a contact form and an
        // events teaser are machinery and a live query.
        if (seg.kind === "button") {
          const target = seg.pageId ? pageLinks.get(seg.pageId) : null;
          // A button whose page is gone loses its address, exactly as the live
          // page drops it. Its words survive here rather than vanishing: an
          // export is the off-ramp, so it errs towards keeping things.
          if (seg.pageId && !target) return `<p><em>${escape(seg.label)}</em></p>`;
          const href = target ? flatHref(target.slug) : seg.href;
          return `<p><a href="${escape(href)}">${escape(seg.label)}</a></p>`;
        }
        if (seg.kind === "contact") return `<p class="callout"><em>A “send us a message” form lives here on the live site.</em></p>`;
        if (seg.kind === "events") return `<p class="callout"><em>The next ${seg.count} events appear here on the live site. See Harbour → Events.</em></p>`;
        return `<p class="callout"><em>A form lives here on the live site.</em></p>`;
      })
      .join("\n");
  };

  const entries: ZipEntry[] = [];
  let pageCount = 0;

  for (const row of contentPages) {
    // The PUBLISHED version, falling back to the draft for a page that has
    // never been published — an off-ramp that dropped unpublished work would be
    // an off-ramp with a hole in it.
    const content = parsePageContent(row.published ?? row.draft);
    const body = await bodyExportHtml(content);
    const state = row.published ? "" : "\n  <p><em>This page was a draft and was not on the site.</em></p>";
    entries.push({
      path: `pages/${flatName(row.slug)}`,
      data: `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(content.title || content.heading)}</title>
  <style>${PAGE_CSS}</style>
</head>
<body>
  <h1>${escape(content.heading)}</h1>
  ${content.date ? `<p class="kicker">${escape(longDayKey(content.date))}</p>\n  ` : ""}${state}
${body}
  <hr>
  <p class="kicker">Published at /${escape(row.slug)}</p>
</body>
</html>
`,
    });
    pageCount++;
  }

  // The bytes themselves. A missing object is skipped rather than failing the
  // export: a partial off-ramp beats none, and the README says what is missing.
  const missing: string[] = [];
  for (const img of images) {
    const bytes = await getObject(img.storageKey);
    if (bytes) entries.push({ path: `images/${imageNames.get(img.id)!}`, data: bytes });
    else missing.push(`images/${imageNames.get(img.id)!}`);
  }
  for (const doc of documents) {
    const bytes = await getObject(doc.storageKey);
    if (bytes) entries.push({ path: `files/${docNames.get(doc.id)!}`, data: bytes });
    else missing.push(`files/${docNames.get(doc.id)!}`);
  }

  // 🛑 THE MENU IS IN THE ZIP because it lives in the database, where nothing
  // outside Harbour can see it. The exported pages are flat files with no
  // navigation of their own, so this is a LIST rather than a rendered menu:
  // enough to rebuild the order.
  const menu = await listNav(actor);
  entries.push({
    path: "menu.md",
    data: `# The top menu

The row across the top of the public site, in order, on ${now.toISOString().slice(0, 10)}.

${menu.length ? menu.map((i, n) => `${n + 1}. **${navLabel({ kind: i.pageId ? "page" : "route", label: i.label, name: i.name })}** → /${i.slug}${i.label && i.label !== i.name ? ` (the page itself is called "${i.name}")` : ""}`).join("\n") : "_The menu is empty, so the site is showing the one it shipped with._"}

The footer is not here: it is built in code and lives in the Harbour source
repository, not in the database.
`,
  });

  // 🛑 THE WORDS ON A CODE-BUILT PAGE ARE IN THE ZIP TOO. The homepage's
  // headline, lead and section prose are the Society's copy, stored as fields
  // on a row with no body, so the page export does not carry them: the same
  // off-ramp obligation (docs/website-editing.md).
  //
  // What the SITE shows, not what the database holds: an unset field falls back
  // to the copy the page shipped with, so `fieldText` is the honest reading.
  // The layout stays in the source repository, and this file says so.
  if (fieldPages.length) {
    const sections = fieldPages
      .map((row) => {
        const stored = parsePageContent(row.published ?? row.draft).fields;
        const groups = FIELD_PAGES[row.slug] ?? [];
        const body = groups
          .map(
            (g) =>
              `### ${g.title}\n\n` +
              g.fields.map((f) => `**${f.label}**\n\n${fieldText(row.slug, stored, f.key)}\n`).join("\n"),
          )
          .join("\n");
        return `## ${row.slug === "" ? "The home page" : `The /${row.slug} page`} (/${row.slug})\n\n${body}`;
      })
      .join("\n");
    entries.push({
      path: "fields.md",
      data: `# The words on the pages built in code

These pages are a designed layout in the Harbour source repository, and the
Society owns the sentences in them rather than the whole page. This is what the
site is showing on ${now.toISOString().slice(0, 10)}: what the ${ORG_SHORT_NAME} typed, or the copy
the page shipped with where nobody has changed it.

${sections}`,
    });
  }

  entries.push({
    path: "README.md",
    data: `# The ${ORG_SHORT_NAME} website, as files

Everything the Society's own website editor holds, on ${now.toISOString().slice(0, 10)}.
Nothing here needs Harbour: open a page in any browser.

- \`pages/\` — ${pageCount} page${pageCount === 1 ? "" : "s"} as HTML. A page's address is in its
  filename, with \`__\` where the address has a \`/\`, and again at the foot of the page.
- \`images/\` — ${images.length} image${images.length === 1 ? "" : "s"}, named from the library, with suffixes for collisions.
- \`files/\` — ${documents.length} published document${documents.length === 1 ? "" : "s"}: policies, member forms, accounts.${withheld ? `\n- Not included: ${withheld} members-only item${withheld === 1 ? "" : "s"}, files or pictures (the ${NEWSLETTER.name} archive among them). They are on the site for signed-in members, and in the nightly backup.` : ""}
- \`menu.md\` — the site's top menu, in order.${fieldPages.length ? "\n- `fields.md` — the words on the homepage, whose layout is code." : ""}

What is NOT here: the pages built in code rather than in the editor — the
homepage, Find a therapist, events and the journal — which live in the Harbour
source repository. The homepage is the one whose WORDS the Society owns, and
they are in \`fields.md\`; its design is not here. Nor is the footer, which is
built in code too, or version history, which is Harbour's record of who
published what.
${missing.length ? `\n**Missing files.** The database lists these and storage did not return them:\n${missing.map((m) => `- ${m}`).join("\n")}\n` : ""}`,
  });

  await recordAudit({ actor, action: "export.website", subjectLabel: `${pageCount} pages`, detail: { pages: pageCount, images: images.length, files: documents.length } });

  return {
    filename: orgFileName(`website-${now.toISOString().slice(0, 10)}.zip`),
    bytes: await makeZip(entries, now),
    counts: { pages: pageCount, images: images.length, files: documents.length },
  };
}
