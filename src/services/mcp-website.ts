import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { baseUrl } from "../lib/env.js";
import { FILE_KINDS, FILE_SORTS, isPictureType } from "../lib/site-files.js";
import { APP_SECTION_KEYS_HERE } from "../lib/site-sections.js";
import { mcpToolRequest } from "../lib/mcp-tools.js";
import { assertSection, ServiceError } from "./authz.js";
import { FILES_LINK, ORGANISE_ACTS, type OrganiseArgs } from "./agent-website.js";
import { FOLDER_ACTS } from "./agent-website-files.js";
import { pageInHarbour } from "./agent-changes.js";
import { changesOf, DRAFT_NOTE, READ_ONLY, screened, UNTRUSTED, untrusted, uuid, WRITE_ARGS, type McpCaller, INLINE_BASE64_MAX, INLINE_NOTE } from "./mcp-shared.js";
import { BIN_DAYS } from "./site-file-bin.js";
import { DOWNLOAD_LINK_MINUTES, PDF_MAX_BYTES, PREVIEW_LINK_MINUTES, UPLOAD_KINDS, UPLOAD_LINK_MINUTES, UPLOAD_MAX_BYTES, UPLOAD_TYPES } from "./agent-links.js";
import type { UploadFor } from "../db/schema/api-keys.js";
import { DOCUMENT_MAX_BYTES, IMAGE_MAX_BYTES } from "../lib/site-blocks.js";

// THE MCP ENDPOINT'S WEBSITE TOOLS (services/mcp.ts): draft pages
// (services/agent-drafts.ts), the words of a page on the site
// (services/agent-changes.ts), the top menu (services/agent-menu.ts), each
// change (phase B), and a page's address, unpublishing, deleting,
// redirects, the files the site shows, the homepage's named fields and a
// section or the whole site offline (services/agent-website.ts)
// (phase 3a).

const PAGE_ARGS = {
  heading: z.string().min(1).max(300).optional(),
  title: z.string().max(300).optional(),
  description: z.string().max(500).optional(),
  body: z.string().max(200_000).optional(),
};
/** A page's words, by the argument that sets each: as an edit's dry run compares them. */
const PAGE_FIELDS = Object.fromEntries(Object.keys(PAGE_ARGS).map((k) => [k, k]));
const PAGE_LINK_NOTE = "The answer carries the page's Harbour link: pass it on to the person.";

export function registerWebsiteTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;
  const MENU_LINK = `${baseUrl()}/admin/website`;

  server.registerTool(
    "create_page_draft",
    {
      description: `Make a new website page as a draft, not on the site and in no menu: its address (for example "about/new-page") and heading, and any of its title, description and body (HTML). Returns its id. ${PAGE_LINK_NOTE} ${DRAFT_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: { slug: z.string().min(1).max(200), ...PAGE_ARGS, heading: z.string().min(1).max(300), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "create_page_draft", args, async () => {
        const { createDraftPage } = await import("./agent-drafts.js");
        const made = await createDraftPage(actor, args);
        const { noteKeyCreated } = await import("./api-key-guard.js");
        await noteKeyCreated(caller.key.id, mcpToolRequest("create_page_draft", args).path, made.id);
        const { pageInHarbour } = await import("./agent-drafts.js");
        return { created: true, id: made.id, address: `/${made.slug}`, published: false, harbour_link: pageInHarbour(made.id) };
      }),
  );

  server.registerTool(
    "update_page_draft",
    {
      description: `Change a draft website page's words by id: give only the fields to change (heading, title, description, body as HTML). A page that is on the site, or has been, is refused: change it in Harbour. ${PAGE_LINK_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { page_id: uuid, ...PAGE_ARGS, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "update_page_draft", args, async () => {
        const { updateDraftPage } = await import("./agent-drafts.js");
        const { page_id, ...fields } = args;
        const saved = await updateDraftPage(actor, page_id, fields);
        const { pageInHarbour } = await import("./agent-drafts.js");
        return { updated: true, id: saved.id, address: `/${saved.slug}`, published: false, harbour_link: pageInHarbour(saved.id) };
      }, async () => {
        const { assertDraftPage } = await import("./agent-drafts.js");
        await assertDraftPage(actor, args.page_id);
        const { getPage } = await import("./site-pages.js");
        const page = await getPage(actor, args.page_id);
        if (!page) throw new ServiceError("not_found", "That page no longer exists");
        return { id: args.page_id, changes: changesOf(page.draft, args, PAGE_FIELDS) };
      }),
  );

  server.registerTool(
    "publish_page",
    {
      description: "Publish a draft website page by id.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "publish_page", args, async () => {
        const { publishDraftPage } = await import("./agent-drafts.js");
        const done = await publishDraftPage(actor, args.page_id);
        return { published: true, id: done.id, address: `/${done.slug}` };
      }),
  );

  server.registerTool(
    "find_pages",
    {
      description: `Website pages by part of their address or heading (all of them without a query): id, address, heading, whether it is on the site and whether it has changes saved in Harbour and not yet published; limit at a time (20 if none, at most 100) from offset, and the total. For a Journal admin, the journal's own pages and the published ones. A heading comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { query: z.string().min(2).max(100).optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).optional() },
    },
    (args) =>
      screened(caller, "find_pages", args, async () => {
        // Every page for Website; the journal's own pages and the published
        // ones for a Journal admin, as their screens show them.
        const { findablePages } = await import("./site-pages.js");
        const q = args.query?.trim().toLowerCase();
        const found = (await findablePages(actor)).filter((p) => !q || p.slug.toLowerCase().includes(q) || p.heading.toLowerCase().includes(q));
        return {
          total: found.length,
          pages: found.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 20)).map((p) => ({ id: p.id, address: `/${p.slug}`, heading: untrusted(p.heading), on_site: p.status === "published" || p.status === "changed", unpublished_changes: p.status === "changed" })),
        };
      }),
  );

  server.registerTool(
    "get_page",
    {
      description: `One website page's words by id, as they are on the site (its draft's, for a page not on the site): title, heading, description and body (HTML), each as {"${UNTRUSTED}": ...}, and its Harbour link.`,
      annotations: READ_ONLY,
      inputSchema: { page_id: uuid },
    },
    (args) =>
      screened(caller, "get_page", args, async () => {
        const { getPage } = await import("./site-pages.js");
        const page = await getPage(actor, args.page_id);
        if (!page) throw new ServiceError("not_found", "That page no longer exists");
        const words = page.published ?? page.draft;
        const { pageInHarbour } = await import("./agent-changes.js");
        return {
          id: page.id,
          address: `/${page.slug}`,
          on_site: page.published !== null,
          unpublished_changes: page.status === "changed",
          words: { title: untrusted(words.title), heading: untrusted(words.heading), description: untrusted(words.description), body: untrusted(words.body) },
          harbour_link: pageInHarbour(page.id, page.slug),
        };
      }),
  );

  server.registerTool(
    "change_live_page",
    {
      description:
        "Change the words of a page that is on the website, by id: give only the fields to change (heading, title, description, body as HTML), each as it should read in full. Its place in the menu and footer is reorder_menu, move_menu_item, add_menu_item and remove_menu_item; its address is move_page, and taking it off the site unpublish_page. One call changes at most 10 places (changes closer than 40 characters are one place), each by at most 400 characters, and 2,000 in all: a bigger change is split into smaller ones, or made in Harbour. A page with changes saved in Harbour and not yet published is refused.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, ...PAGE_ARGS, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "change_live_page", args, async () => {
        const { changeLivePage, pageInHarbour } = await import("./agent-changes.js");
        const { page_id, ...fields } = args;
        const done = await changeLivePage(actor, page_id, fields);
        return { changed: true, id: done.id, address: `/${done.slug}`, fields: done.changed, harbour_link: pageInHarbour(done.id, done.slug) };
      }),
  );

  // Phase 1 reads, each the staff screen's own read (site-pages.ts,
  // site-nav.ts, site-media.ts) behind Website at View.
  const pageOrRefuse = async (id: string) => {
    const { getPage } = await import("./site-pages.js");
    const page = await getPage(actor, id);
    if (!page) throw new ServiceError("not_found", "That page no longer exists");
    return page;
  };

  server.registerTool(
    "page_versions",
    {
      description: `A website page's published versions by page_id, newest first: each version's id, when it went on the site, who published it, and which one is on the site now. restore_page_version puts one back into the page's draft. Who published comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { page_id: uuid },
    },
    (args) =>
      screened(caller, "page_versions", args, async () => {
        const page = await pageOrRefuse(args.page_id);
        const { listVersions } = await import("./site-pages.js");
        const { pageInHarbour } = await import("./agent-changes.js");
        const versions = await listVersions(actor, args.page_id);
        return {
          id: page.id,
          address: `/${page.slug}`,
          versions: versions.map((v) => ({ id: v.id, when: v.createdAt, published_by: v.publishedBy, on_site_now: v.isCurrent })),
          harbour_link: pageInHarbour(page.id, page.slug),
        };
      }),
  );

  server.registerTool(
    "page_links_here",
    {
      description: `What points at a website page, by page_id, as the page editor shows before it is deleted or taken off the site: the addresses of pages whose words link to it, what the top menu calls it (null if it is not in the top menu), every place in the menu and footer that carries it, and the pages under it in the menu that would come off the site with it. Addresses and names come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { page_id: uuid },
    },
    (args) =>
      screened(caller, "page_links_here", args, async () => {
        const page = await pageOrRefuse(args.page_id);
        // pagesLinkingTo is the capability check the rest rides on, as on the
        // inbound-links route.
        const { pagesLinkingTo, pagesUnderPage } = await import("./site-pages.js");
        const { pageInNav, pageNavPlacements } = await import("./site-nav.js");
        const linkedFrom = await pagesLinkingTo(actor, page.id);
        const [menu, nav, under] = await Promise.all([pageInNav(page.id), pageNavPlacements(page.id), pagesUnderPage(page.id)]);
        const { pageInHarbour } = await import("./agent-changes.js");
        return {
          id: page.id,
          address: `/${page.slug}`,
          linked_from_pages: linkedFrom,
          top_menu_label: menu,
          in_navigation: nav.map((n) => ({ kind: n.root, place: n.trail })),
          would_come_off_with_it: under.filter((p) => p.published).map((p) => ({ id: p.id, name: p.name })),
          harbour_link: pageInHarbour(page.id, page.slug),
        };
      }),
  );

  server.registerTool(
    "website_redirects",
    {
      description: `The website's old addresses that forward to a page, newest first: each one's id, the old address, the page it goes to (id, address, heading), whether it works (a page not on the site forwards nowhere) and when it was made. With page_id, only that page's old addresses. query narrows to old addresses containing it. Up to 100 and the total. Addresses and headings come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { page_id: uuid.optional(), query: z.string().min(1).max(200).optional() },
    },
    (args) =>
      screened(caller, "website_redirects", args, async () => {
        const q = args.query?.trim().toLowerCase();
        const matches = (from: string) => !q || from.toLowerCase().includes(q);
        if (args.page_id) {
          const page = await pageOrRefuse(args.page_id);
          const { listRedirects } = await import("./site-pages.js");
          const found = (await listRedirects(actor, page.id)).filter((r) => matches(r.fromSlug));
          return {
            total: found.length,
            redirects: found.slice(0, 100).map((r) => ({ id: r.id, from: `/${r.fromSlug}`, date: r.createdAt })),
            to: { id: page.id, address: `/${page.slug}`, on_site: page.published !== null },
          };
        }
        const { listAllRedirects } = await import("./site-pages.js");
        const found = (await listAllRedirects(actor)).filter((r) => matches(r.fromSlug));
        return {
          total: found.length,
          redirects: found.slice(0, 100).map((r) => ({
            id: r.id,
            from: `/${r.fromSlug}`,
            to: { id: r.pageId, address: `/${r.toSlug}`, heading: r.heading },
            works: r.live,
            date: r.createdAt,
          })),
          harbour_link: `${baseUrl()}/admin/website/redirects`,
        };
      }),
  );

  server.registerTool(
    "website_files",
    {
      description: `The website's file library, as the Files screen shows it; bin true lists the Files screen's bin instead (each deleted file's id, name, the folder it was in, when it was deleted and by whom, and when it goes for good). folders: the folder tree, each folder's id, name, how many files it holds, whether it is members only (set on it, or on a folder above), and the pages whose document list shows it. files: by folder (a folder's id, or "unfiled"), part of the name, and kind (image, pdf, spreadsheet, document, other), sorted by name, newest, oldest, largest or year; each file's id, name, file name, folder, kind, format, size in bytes, year, when it was added, whether it is members only, and the pages it appears on. Up to 50 files (limit) and the total; titles_only true gives each file's id and name alone, without the folders. organise_files renames and moves them. Names and addresses come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: {
        folder: z.union([uuid, z.literal("unfiled")]).optional(),
        query: z.string().min(1).max(100).optional(),
        kind: z.enum(FILE_KINDS).optional(),
        sort: z.enum(FILE_SORTS).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        titles_only: z.boolean().optional(),
        bin: z.boolean().optional(),
      },
    },
    (args) =>
      screened(caller, "website_files", args, async () => {
        if (args.bin) {
          const { listBin } = await import("./site-file-bin.js");
          const bin = await listBin(actor);
          return {
            total: bin.length,
            bin: bin.slice(0, args.limit ?? 50).map((b) => ({ id: b.id, name: b.title, was_in: b.folderName, content_type: b.contentType, size_bytes: b.sizeBytes, deleted_at: b.deletedAt, deleted_by: b.deletedBy, goes_for_good: b.goesAt })),
            harbour_link: `${baseUrl()}/admin/website/files`,
          };
        }
        const { listFilesWithLists, listFoldersWithLists } = await import("./site-media.js");
        const [{ files, listedOn }, folderList] = await Promise.all([
          listFilesWithLists(actor, { ...(args.folder ? { folderId: args.folder } : {}), ...(args.query ? { query: args.query } : {}), ...(args.kind ? { kinds: [args.kind] } : {}), ...(args.sort ? { sort: args.sort } : {}) }),
          listFoldersWithLists(actor),
        ]);
        const { folders } = folderList;
        const membersOnly = new Set(folders.filter((f) => f.membersOnly || f.membersOnlyInherited).map((f) => f.id));
        type Folder = (typeof folders)[number];
        const tree = (parent: string | null): unknown[] =>
          folders
            .filter((f: Folder) => f.parentId === parent)
            .map((f) => ({ id: f.id, name: f.name, files: f.fileCount, members_only: membersOnly.has(f.id), listed_on: folderList.listedOn[f.id] ?? [], folders: tree(f.id) }));
        return {
          ...(args.titles_only ? {} : { folders: tree(null) }),
          total: files.length,
          files: files.slice(0, args.limit ?? 50).map((f) =>
            args.titles_only ? { id: f.id, name: f.title } : {
            id: f.id,
            name: f.title,
            file_name: f.originalFilename ?? f.filename,
            folder: f.folderId ? { id: f.folderId, name: f.folderName } : null,
            kind: f.kind,
            format: f.format,
            size_bytes: f.sizeBytes,
            year: f.year,
            date: f.createdAt,
            members_only: f.folderId !== null && membersOnly.has(f.folderId),
            used_on: f.usedOn,
            listed_on: listedOn[f.id] ?? [],
          }),
          harbour_link: `${baseUrl()}/admin/website/files`,
        };
      }),
  );

  // Phase 2: ordinary writes, each the staff screen's own save (site-pages.ts,
  // site-media.ts) behind Website at Edit, audited as the key's.

  /** 🛑 A RESTORE NEVER REPLACES WORDS KEPT NOWHERE ELSE. A page's draft is a
   *  version only once published, so a key restores only into a draft that
   *  says what the site says; the editor's own Restore asks first instead. */
  const restorable = async (pageId: string, versionId: string) => {
    const page = await pageOrRefuse(pageId);
    const { listVersions } = await import("./site-pages.js");
    const version = (await listVersions(actor, pageId)).find((v) => v.id === versionId);
    if (!version) throw new ServiceError("not_found", "That version no longer exists");
    const { pageInHarbour } = await import("./agent-changes.js");
    if (page.published === null) throw new ServiceError("invalid", `That page is not on the site, so its draft is the only copy of its words: restore it in Harbour. ${pageInHarbour(page.id, page.slug)}`);
    if (page.status === "changed") throw new ServiceError("invalid", `That page has changes saved in Harbour and not yet published, which a restore would replace: restore it in Harbour. ${pageInHarbour(page.id, page.slug)}`);
    return { page, version };
  };

  server.registerTool(
    "restore_page_version",
    {
      description: `Put an earlier published version of a website page (version_id, from page_versions) back into the page's draft, by page_id. Nothing changes on the site: the page's editor in Harbour publishes it. Refused for a page not on the site, or one with changes saved in Harbour and not yet published, as the restore would replace them: those are restored in Harbour. ${PAGE_LINK_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { page_id: uuid, version_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "restore_page_version", args, async () => {
        await restorable(args.page_id, args.version_id);
        const { restoreVersion } = await import("./site-pages.js");
        const { pageInHarbour } = await import("./agent-changes.js");
        const page = await restoreVersion(actor, args.page_id, args.version_id);
        return { restored: true, id: page.id, address: `/${page.slug}`, on_site: page.published !== null, still_to_do_in_harbour: "Publish the page from its editor to put this version on the site.", harbour_link: pageInHarbour(page.id, page.slug) };
      }, async () => {
        const { page, version } = await restorable(args.page_id, args.version_id);
        return { id: page.id, address: `/${page.slug}`, version: { id: version.id, when: version.createdAt, on_site_now: version.isCurrent } };
      }),
  );

  /** What a filing call would change, checked as the call checks it, nothing
   *  written: an ordinary one's dry run. */
  const organisePreview = async (a: OrganiseArgs): Promise<Record<string, unknown>> => {
    const { fileLibrary, organiseCheck } = await import("./agent-website.js");
    assertSection(actor, "website", "write");
    const lib = await fileLibrary();
    organiseCheck(lib, a);
    const folderName = (id: string | null | undefined) => (id ? (lib.folders.find((f) => f.id === id)?.name ?? null) : null);
    if (a.act === "change_file") {
      const file = lib.fileOrRefuse(a.file_id!);
      const picture = isPictureType(file.contentType);
      const now = { name: file.title, description: picture ? file.alt : undefined, year: file.year, cover_id: file.cover?.id ?? null, into: file.folderId };
      const asked = { name: a.name, description: picture ? a.description : undefined, year: a.year, cover_id: a.cover_id, into: a.into };
      const changes = changesOf(now, asked, { name: "name", description: "description", year: "year", cover_id: "cover_id", into: "into" });
      return { id: file.id, changes: changes.map((c) => (c.field === "into" ? { field: "folder", from: folderName(c.from as string | null), to: folderName(c.to as string | null) } : c)) };
    }
    if (a.act === "move_files") {
      const files = lib.files.filter((f) => a.file_ids!.includes(f.id));
      return { moving: files.map((f) => ({ id: f.id, name: f.title, from: folderName(f.folderId), to: folderName(a.into) })) };
    }
    if (a.act === "create_folder") return { would_create: { name: a.name, in: folderName(a.into) } };
    if (a.act === "restore_file") {
      const { listBin } = await import("./site-file-bin.js");
      const binned = (await listBin(actor)).find((b) => b.id === a.file_id);
      if (!binned) throw new ServiceError("not_found", "That file is not in the bin");
      // What the restore itself would refuse a key, said at the dry run.
      if (binned.opensToEveryone || binned.needsFolder) {
        const { refuseKeyOpening } = await import("./site-file-bin.js");
        await refuseKeyOpening();
      }
      return { would_restore: { id: binned.id, name: binned.title, into: binned.folderName } };
    }
    const folder = lib.folderOrRefuse(a.folder_id!);
    return { id: folder.id, changes: changesOf({ name: folder.name, into: folderName(folder.parentId), order: undefined }, { name: a.name, into: a.into === undefined ? undefined : folderName(a.into), order: a.order }, { name: "name", into: "into", order: "order" }) };
  };

  server.registerTool(
    "organise_files",
    {
      description: `Organise the website's file library, as the Files screen does, by act. change_file: a file (file_id) given a new name, a picture's description (its alt text), a year (null clears it), a document's cover picture (cover_id, a picture's id; null clears it), or a folder (into). move_files: files (file_ids, up to 50) into one folder (into). create_folder: a folder called name, inside into or at the top. change_folder: a folder (folder_id) renamed (name), put inside another (into), or moved one place up or down among its neighbours (order). restore_file: a file in the bin (file_id, from website_files with bin true) put back where it was, with the same id, so links to it work again; an earlier version (the bytes a replace took off a file) goes back on its file. A restore that would open a members-only file to everyone is refused and made in Harbour. into is a folder's id from website_files, or null for the top level (a file then sits in no folder). A move that would change who may open a file (members only) is refused and made in Harbour. Adding a file is upload_file; deleting one is delete_file; making a folder members only, opening it, or deleting it is folder_access. Names come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        act: z.enum(ORGANISE_ACTS),
        file_id: uuid.optional(),
        file_ids: z.array(uuid).min(1).max(50).optional(),
        folder_id: uuid.optional(),
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(1_000).optional(),
        year: z.number().int().min(1000).max(9999).nullable().optional(),
        cover_id: uuid.nullable().optional(),
        into: uuid.nullable().optional(),
        order: z.enum(["up", "down"]).optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      const { fileLibrary, organiseCheck } = await import("./agent-website.js");
      return screened(caller, "organise_files", args, async () => {
        const media = await import("./site-media.js");
        const a = args as OrganiseArgs;
        assertSection(actor, "website", "write");
        const lib = await fileLibrary();
        organiseCheck(lib, a);
        const link = FILES_LINK();
        if (a.act === "change_file") {
          const f = await media.updateFile(actor, a.file_id!, {
            ...(a.name !== undefined ? { title: a.name } : {}),
            ...(a.description !== undefined ? { alt: a.description } : {}),
            ...(a.year !== undefined ? { year: a.year } : {}),
            ...(a.cover_id !== undefined ? { coverFileId: a.cover_id } : {}),
            ...(a.into !== undefined ? { folderId: a.into } : {}),
          });
          return { changed: true, id: f.id, name: f.title, file_name: f.filename, description: f.alt, year: f.year, folder: f.folderId ? { id: f.folderId, name: f.folderName } : null, harbour_link: link };
        }
        if (a.act === "move_files") return { moved: await media.moveFiles(actor, a.file_ids!, a.into ?? null), harbour_link: link };
        if (a.act === "restore_file") {
          const { restoreFile } = await import("./site-file-bin.js");
          const back = await restoreFile(actor, a.file_id!);
          return { restored: true, id: back.id, name: back.title, folder: back.folderId ? { id: back.folderId, name: lib.folders.find((x) => x.id === back.folderId)?.name ?? null } : null, harbour_link: link };
        }
        if (a.act === "create_folder") {
          const made = await media.createFolder(actor, { name: a.name!, parentId: a.into ?? null });
          const { noteKeyCreated } = await import("./api-key-guard.js");
          await noteKeyCreated(caller.key.id, mcpToolRequest("organise_files", args).path, made.id);
          return { created: true, id: made.id, name: made.name, harbour_link: link };
        }
        const id = a.folder_id!;
        let folder = a.name !== undefined ? await media.renameFolder(actor, id, { name: a.name }) : null;
        if (a.into !== undefined) await media.moveFolderTo(actor, id, a.into);
        if (a.order) await media.moveFolder(actor, id, a.order);
        folder ??= (await media.listFolders(actor)).find((f) => f.id === id) ?? null;
        if (!folder) throw new ServiceError("not_found", "That folder no longer exists");
        return { changed: true, id: folder.id, name: folder.name, harbour_link: link };
      }, () => organisePreview(args as OrganiseArgs));
    },
  );

  // Phase 3a: a page's address, taking it off the site, deleting it, and an
  // old address that stops forwarding (services/agent-website.ts).

  server.registerTool(
    "move_page",
    {
      description: `Change a website page's address, by page_id: address is the whole new address (for example "about/our-history"), and only its last part may change, as in the page's editor; the pages under it in the menu follow, each keeping its own last part. Each old address forwards to the new one, unless the page has never been on the site. A page moves to another section with move_menu_item. The homepage stays at its address.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, address: z.string().min(1).max(200), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "move_page", args, async () => {
        const { movePageForKey } = await import("./agent-website.js");
        const done = await movePageForKey(actor, args.page_id, args);
        return { moved: true, id: done.id, address: done.address, addresses: done.addresses, harbour_link: pageInHarbour(done.id) };
      }),
  );

  server.registerTool(
    "unpublish_page",
    {
      description: `Take a website page off the site, by page_id. The pages under it in the menu come off with it; its words, draft and place in the menu stay, and publishing it again in Harbour puts it and them back. The homepage is always on the site.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "unpublish_page", args, async () => {
        const { unpublishPageForKey } = await import("./agent-website.js");
        const done = await unpublishPageForKey(actor, args.page_id);
        return { unpublished: true, id: done.id, address: done.address, also_off: done.also_off, harbour_link: pageInHarbour(done.id, done.address.slice(1)) };
      }),
  );

  server.registerTool(
    "delete_page",
    {
      description: `Delete a website page, by page_id: the page, its words and its history are gone for good, and the old addresses forwarding to it stop. A page in the top menu is refused: take it out first with remove_menu_item. The homepage can't be deleted.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_page", args, async () => {
        const { deletePageForKey } = await import("./agent-website.js");
        const done = await deletePageForKey(actor, args.page_id);
        return { deleted: true, address: done.address, harbour_link: `${baseUrl()}/admin/website` };
      }),
  );

  server.registerTool(
    "stop_redirect",
    {
      description: `Stop an old website address forwarding to its page, by redirect_id (an id from website_redirects). Anything still pointing at the old address then gets "page not found", and Harbour cannot put it back.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { redirect_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "stop_redirect", args, async () => {
        const { stopRedirectForKey } = await import("./agent-website.js");
        const done = await stopRedirectForKey(actor, args.redirect_id);
        return { stopped: true, from: done.from, harbour_link: `${baseUrl()}/admin/website/redirects` };
      }),
  );

  server.registerTool(
    "change_named_page",
    {
      description: `Change the words of the homepage, whose layout is code and whose words are named fields, by page_id (find_pages, address "/"): fields maps each field to change to how it should read in full, plain text: heroHeading (the headline; a line break is kept) and heroLead (the paragraph under it). An empty field goes back to the site's own wording. It goes on the site as a new version, which can be put back in Harbour. A field may change by at most 400 characters in one place. A page with changes saved in Harbour and not yet published is refused. Every other page is change_live_page.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { page_id: uuid, fields: z.record(z.string().min(1).max(50), z.string().max(2_000)), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "change_named_page", args, async () => {
        const { changeNamedPageForKey } = await import("./agent-website.js");
        const done = await changeNamedPageForKey(actor, args.page_id, args);
        return { changed: true, id: done.id, address: done.address, fields: done.fields, harbour_link: pageInHarbour(done.id) };
      }),
  );

  const OFFLINE_NOTE = "Harbour, signing in and this tool keep working while it is offline, so it can be put back the same way, or in Harbour on the Pages screen (harbour_link).";

  server.registerTool(
    "take_section_offline",
    {
      description: `Take one of the site's ${APP_SECTION_KEYS_HERE.length === 3 ? "three" : "two"} sections offline, or put it back: section (${APP_SECTION_KEYS_HERE.map((k) => (k === "directory" ? "directory is Find a therapist" : k)).join(", ")}) and offline (true takes it off, false puts it back). Offline, its pages, feeds and forms answer that it is offline, the menu drops it, and the pages filed under it come off the site with it; putting it back puts those pages back. ${OFFLINE_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { section: z.enum(APP_SECTION_KEYS_HERE), offline: z.boolean(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "take_section_offline", args, async () => {
        const { switchSectionForKey, PAGES_LINK } = await import("./agent-website.js");
        const done = await switchSectionForKey(actor, args);
        return { section: done.section, offline: done.offline, pages: done.pages, offline_sections: done.offline_sections, harbour_link: PAGES_LINK() };
      }),
  );

  server.registerTool(
    "take_site_offline",
    {
      description: `Take the whole public site offline, or put it back: offline true or false. Offline, every public page shows a holding message, and nobody can join, book, donate or contact the Society; search engines are told it is down for now. Only a superadmin's key, with Website at Edit. ${OFFLINE_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { offline: z.boolean(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "take_site_offline", args, async () => {
        const { switchSiteForKey, PAGES_LINK } = await import("./agent-website.js");
        const done = await switchSiteForKey(actor, args);
        return { offline: done.offline, harbour_link: PAGES_LINK() };
      }),
  );

  // The navigation (services/agent-menu.ts): what the Menu and Footer screens do.
  const PLACE = "parent_id (an entry's id from get_menu, or null for a root's own level) and, at a root's own level, root (menu, the default, or footer)";
  const NOT_HERE = `An entry is called what its page is called (change_live_page renames it); a page's address is move_page, and taking it off the site unpublish_page: ${MENU_LINK}`;

  server.registerTool(
    "get_menu",
    {
      description: `The website's top menu and footer as trees: each entry's id, label, kind (page, route or heading), address, page id, whether it is on the site, its position at its level and the entries under it, each level in the order the site draws it. A label comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "get_menu", args, async () => {
        const { menuTree, menuInHarbour } = await import("./agent-menu.js");
        type Node = Awaited<ReturnType<typeof menuTree>>["menu"][number];
        const marked = (n: Node): unknown => ({ ...n, label: untrusted(n.label), children: n.children.map(marked) });
        const { menu, footer } = await menuTree(actor);
        return { menu: menu.map(marked), footer: footer.map(marked), harbour_link: menuInHarbour() };
      }),
  );

  const root = z.enum(["menu", "footer"]).optional();
  const position = z.number().int().min(0).max(50).optional();

  server.registerTool(
    "reorder_menu",
    {
      description: `Put one level of the website's top menu or footer in a new order: ${PLACE}, and ids, every entry at that level once, in the new order. ${NOT_HERE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { parent_id: uuid.nullable(), root, ids: z.array(uuid).min(2).max(50), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "reorder_menu", args, async () => {
        const { reorderMenuForKey, menuInHarbour } = await import("./agent-menu.js");
        const done = await reorderMenuForKey(actor, args);
        return { reordered: true, level: untrusted(done.level), harbour_link: menuInHarbour() };
      }),
  );

  server.registerTool(
    "move_menu_item",
    {
      description: `Move an entry of the website's navigation, with the entries under it, to another place: entry_id, ${PLACE}, and position there, counting from 0 (last if left out). A page's address follows where it sits in the top menu, and each old address forwards to the new one. A new order at the same level is reorder_menu. ${NOT_HERE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { entry_id: uuid, parent_id: uuid.nullable(), root, position, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "move_menu_item", args, async () => {
        const { moveMenuEntryForKey, menuInHarbour } = await import("./agent-menu.js");
        const { entry_id, ...rest } = args;
        const done = await moveMenuEntryForKey(actor, entry_id, rest);
        return { moved: true, at_position: done.placed, entry: untrusted(done.label), level: untrusted(done.level), addresses: done.addresses, harbour_link: menuInHarbour() };
      }),
  );

  server.registerTool(
    "add_menu_item",
    {
      description: `Add a page that is on the site (page_id, from find_pages) or one of the site's own sections (address, such as "/events") to the website's top menu or footer: ${PLACE}, and position there, counting from 0 (last if left out). A page in no menu takes its address from its new place in the top menu, its old one forwarding. The screens make no headings or outside links, and nor does this. ${NOT_HERE}`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: { page_id: uuid.optional(), address: z.string().min(1).max(100).optional(), parent_id: uuid.nullable(), root, position, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "add_menu_item", args, async () => {
        const { addMenuEntryForKey, menuInHarbour } = await import("./agent-menu.js");
        const done = await addMenuEntryForKey(actor, args);
        return { added: true, id: done.id, at_position: done.placed, level: untrusted(done.level), harbour_link: menuInHarbour() };
      }),
  );

  server.registerTool(
    "remove_menu_item",
    {
      description: `Take an entry out of the website's top menu or footer by entry_id. The page stays on the site at its address. An entry with entries under it, a heading, and Privacy or Terms in the footer are refused. ${NOT_HERE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { entry_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "remove_menu_item", args, async () => {
        const { removeMenuEntryForKey, menuInHarbour } = await import("./agent-menu.js");
        const done = await removeMenuEntryForKey(actor, args.entry_id);
        return { removed: true, entry: untrusted(done.label), level: untrusted(done.level), harbour_link: menuInHarbour() };
      }),
  );

  // 14 Dec 2026: a file added or replaced, and a page looked at, as on
  // screen (services/agent-links.ts).
  server.registerTool(
    "upload_link",
    {
      description: `A link to send one file's bytes to: an HTTP POST of the file as the body with its Content-Type, for example curl --data-binary @report.pdf -H "Content-Type: application/pdf" <upload_url>. for says what the upload is, and record_id the record it goes on; the link takes only that, and only its tool can use it. website_file (the default, no record_id; upload_file): ${UPLOAD_TYPES.join(", ")}, at most ${UPLOAD_MAX_BYTES / 1024 / 1024} MB. person_photo and speaker_photo (record_id the person; add_person_photo or replace_person_photo): JPEG, PNG or WebP, 5 MB. event_picture (the event; upload_event_file): JPEG or PNG, ${IMAGE_MAX_BYTES / 1024 / 1024} MB. event_file (the event; upload_event_file): PDF, Word or an image, 15 MB. email_image (the campaign; add_campaign_image): JPEG, PNG, WebP or GIF, 8 MB. new_article_pdf (the issue), article_pdf (the article) and issue_pdf (no record_id), all upload_journal_pdf: PDF, ${PDF_MAX_BYTES / 1024 / 1024} MB. Single use, good for ${UPLOAD_LINK_MINUTES} minutes. Harbour never fetches a file from an address you give it.`,
      annotations: READ_ONLY,
      inputSchema: { for: z.enum(Object.keys(UPLOAD_KINDS) as [UploadFor, ...UploadFor[]]).optional(), record_id: uuid.optional() },
    },
    (args) =>
      screened(caller, "upload_link", args, async () => {
        const uploadFor = args.for ?? "website_file";
        const recordId = args.record_id ?? null;
        const { assertUploadTarget } = await import("./agent-uploads.js");
        await assertUploadTarget(actor, uploadFor, recordId);
        const { createUploadLink } = await import("./agent-links.js");
        return createUploadLink(caller.key.id, { uploadFor, recordId });
      }),
  );

  server.registerTool(
    "export_website",
    {
      description: `The website as a zip, as Website, Pages downloads it: every page as HTML, every image and document as itself. Answers a link to fetch it from, for example curl -o website.zip <download_url>. Single use, good for ${DOWNLOAD_LINK_MINUTES} minutes; the download is recorded in Activity.`,
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "export_website", args, async () => {
        assertSection(actor, "website", "read");
        const { createDownloadLink } = await import("./agent-links.js");
        return createDownloadLink(caller.key.id);
      }),
  );

  server.registerTool(
    "upload_file",
    {
      description: `Add a file to the website's library, as the Files screen's Upload does, with the same checks: a picture (JPEG or PNG, ${IMAGE_MAX_BYTES / 1024 / 1024} MB) is resized to fit a page; a document (PDF, Word, Excel or CSV, ${DOCUMENT_MAX_BYTES / 1024 / 1024} MB) must be what its type says; the same file twice is refused. The bytes: upload_id, after sending them to upload_link's address, or content_base64 with content_type. ${INLINE_NOTE} file_name is the file's own name, with its extension. name is what the library calls it (from file_name if left out), into a folder's id from website_files (top level if left out), year and description as organise_files. replace_file_id puts the new bytes in an existing file instead, keeping its id, name, folder and every page that shows it: a picture for a picture, a document of the same type for a document. The old bytes go to the bin as an earlier version, which organise_files (restore_file) puts back. Returns the file's id, and its address on the site.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        upload_id: uuid.optional(),
        content_base64: z.string().min(1).max(INLINE_BASE64_MAX).optional(),
        content_type: z.enum(UPLOAD_TYPES as [string, ...string[]]).optional(),
        file_name: z.string().min(1).max(200),
        name: z.string().min(1).max(200).optional(),
        into: uuid.nullable().optional(),
        year: z.number().int().min(1000).max(9999).nullable().optional(),
        description: z.string().max(1_000).optional(),
        replace_file_id: uuid.optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "upload_file", args, async () => {
        const { uploadForKey } = await import("./agent-website-files.js");
        const out = await uploadForKey(actor, caller.key.id, args);
        if (!args.replace_file_id) {
          const { noteKeyCreated } = await import("./api-key-guard.js");
          await noteKeyCreated(caller.key.id, mcpToolRequest("upload_file", args).path, out.id);
        }
        return out;
      }, async () => {
        const { uploadCheck } = await import("./agent-website-files.js");
        return uploadCheck(actor, caller.key.id, args);
      }),
  );

  server.registerTool(
    "page_preview",
    {
      description: `A link to look at a website page by page_id, as a signed-out visitor would see it, or with as member as a signed-in member would (lists of members-only documents drawn as theirs; the files themselves still need a member signed in): version draft (its saved draft, as the editor's Preview shows it) or live (what the site shows now). Read-only, good for ${PREVIEW_LINK_MINUTES} minutes, and works while the site is Signed-in only, pictures included: open it in your own browser to check how a change looks. Not the homepage, whose named fields change_named_page's dry_run shows. Nothing on the page changes.`,
      annotations: READ_ONLY,
      inputSchema: { page_id: uuid, version: z.enum(["draft", "live"]).optional(), as: z.enum(["visitor", "member"]).optional() },
    },
    (args) =>
      screened(caller, "page_preview", args, async () => {
        const { getPage } = await import("./site-pages.js");
        const page = await getPage(actor, args.page_id);
        if (!page) throw new ServiceError("not_found", "That page no longer exists");
        // The homepage is drawn from its named fields by its own route, not as a page of blocks.
        const { isFieldPage } = await import("../lib/site-fields.js");
        if (isFieldPage(page.slug)) throw new ServiceError("invalid", "The homepage can't be previewed here: change_named_page's dry_run shows each field before and after.");
        const draft = (args.version ?? "draft") === "draft";
        if (!draft && !page.published) throw new ServiceError("invalid", "That page is not on the site: ask for its draft.");
        const { createPreviewLink } = await import("./agent-links.js");
        return { ...(await createPreviewLink(caller.key.id, page.id, draft, args.as === "member")), as: args.as ?? "visitor", version: draft ? "draft" : "live", address: `/${page.slug}`, harbour_link: pageInHarbour(page.id, page.slug) };
      }),
  );

  // Phase 3b: a file deleted, and a folder's access or the folder itself
  // (services/agent-website-files.ts).
  server.registerTool(
    "delete_file",
    {
      description: `Delete a file from the website's library, by file_id (from website_files), into the Files screen's bin: nothing serves it from then on, and organise_files (restore_file) puts it back for ${BIN_DAYS} days, after which it goes for good. A file placed on a page or event, or a document's cover, is refused: take it off there first. Deleting from the bin for good is done in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { file_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_file", args, async () => {
        const { deleteFileForKey } = await import("./agent-website-files.js");
        const done = await deleteFileForKey(actor, args.file_id);
        const { roleCan } = await import("../lib/capabilities.js");
        // A home role's key deletes into a bin it does not reach: Website staff put it back.
        const restore = roleCan(actor, "website", "write") ? "organise_files, act restore_file" : "Website staff can restore it from the Files screen's bin";
        return { deleted: true, in_bin: true, name: done.name, restore_with: restore, harbour_link: FILES_LINK() };
      }, async () => {
        const { assertFileDelete } = await import("./agent-website-files.js");
        await assertFileDelete(actor, args.file_id);
        const { fileLinkLines } = await import("./site-media.js");
        return { id: args.file_id, into_bin: true, links_that_stop_working: await fileLinkLines(actor, args.file_id) };
      }),
  );

  server.registerTool(
    "folder_access",
    {
      description: `Change who may open a website folder's files, or delete the folder, by folder_id (from website_files) and act. members_only: members_only true makes the folder and every folder inside it members only; false opens it to everyone (a folder above it that is members only still covers it). delete: the folder goes, and its files and folders move up a level; a folder a page's document list shows is refused. Names come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { folder_id: uuid, act: z.enum(FOLDER_ACTS), members_only: z.boolean().optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "folder_access", args, async () => {
        const { folderAccessForKey } = await import("./agent-website-files.js");
        return folderAccessForKey(actor, args.folder_id, args);
      }),
  );
}
