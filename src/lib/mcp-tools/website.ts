// Website's tools (services/mcp-website.ts): pages and the navigation. The
// route each call is screened as, and how the key's route table treats it
// (lib/api-key-routes.ts). Client-safe.

import { aloneOf, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const WEBSITE_TOOLS = {
  // The website as a zip, by a single-use link (services/agent-links.ts).
  export_website: { method: "GET", route: "/api/mcp/tools/export_website" },
  // Drafts (services/agent-drafts.ts). A create names no record yet: its
  // request is logged against the new one once made (`noteKeyCreated`).
  create_page_draft: { method: "POST", route: "/api/mcp/tools/create_page_draft" },
  update_page_draft: { method: "POST", route: "/api/mcp/tools/update_page_draft/[id]", id: "page_id" },
  publish_page: { method: "POST", route: "/api/mcp/tools/publish_page/[id]", id: "page_id" },
  // Phase B: live content (services/agent-changes.ts).
  find_pages: { method: "GET", route: "/api/mcp/tools/find_pages" },
  get_page: { method: "GET", route: "/api/mcp/tools/get_page/[id]", id: "page_id" },
  change_live_page: { method: "POST", route: "/api/mcp/tools/change_live_page/[id]", id: "page_id" },
  // Phase 1 reads: a page's versions and what links to it, redirects, files.
  page_versions: { method: "GET", route: "/api/mcp/tools/page_versions/[id]", id: "page_id" },
  page_links_here: { method: "GET", route: "/api/mcp/tools/page_links_here/[id]", id: "page_id" },
  website_redirects: { method: "GET", route: "/api/mcp/tools/website_redirects" },
  website_files: { method: "GET", route: "/api/mcp/tools/website_files" },
  // Phase 2 writes: an old version into a page's draft, and the file library.
  // `organise_files` names the file or folder it changes in its route, so
  // each counts toward the key's bulk limit; a move counts each file it names,
  // and a new folder is a create.
  restore_page_version: { method: "POST", route: "/api/mcp/tools/restore_page_version/[id]", id: "page_id" },
  organise_files: { method: "POST", route: "/api/mcp/tools/organise_files/[id]", id: ["file_id", "folder_id"] },
  // The top menu and the footer (services/agent-menu.ts): read them, and
  //.
  get_menu: { method: "GET", route: "/api/mcp/tools/get_menu" },
  reorder_menu: { method: "POST", route: "/api/mcp/tools/reorder_menu" },
  move_menu_item: { method: "POST", route: "/api/mcp/tools/move_menu_item/[id]", id: "entry_id" },
  add_menu_item: { method: "POST", route: "/api/mcp/tools/add_menu_item" },
  remove_menu_item: { method: "POST", route: "/api/mcp/tools/remove_menu_item/[id]", id: "entry_id" },
  // Phase 3a (services/agent-website.ts): a page's address, off
  // the site, deleted, and an old address that stops forwarding.
  move_page: { method: "POST", route: "/api/mcp/tools/move_page/[id]", id: "page_id" },
  unpublish_page: { method: "POST", route: "/api/mcp/tools/unpublish_page/[id]", id: "page_id" },
  delete_page: { method: "POST", route: "/api/mcp/tools/delete_page/[id]", id: "page_id" },
  stop_redirect: { method: "POST", route: "/api/mcp/tools/stop_redirect/[id]", id: "redirect_id" },
  // The homepage's named fields, and a section or the whole site offline.
  change_named_page: { method: "POST", route: "/api/mcp/tools/change_named_page/[id]", id: "page_id" },
  take_section_offline: { method: "POST", route: "/api/mcp/tools/take_section_offline" },
  take_site_offline: { method: "POST", route: "/api/mcp/tools/take_site_offline" },
  // Phase 3b (services/agent-website-files.ts): a file deleted,
  // and a folder made members only, opened to everyone, or deleted.
  delete_file: { method: "POST", route: "/api/mcp/tools/delete_file/[id]", id: "file_id" },
  // 14 Dec 2026 (services/agent-links.ts): a file added or new bytes
  // for one, the link its bytes are sent to, and a page looked at.
  upload_link: { method: "GET", route: "/api/mcp/tools/upload_link" },
  upload_file: { method: "POST", route: "/api/mcp/tools/upload_file" },
  page_preview: { method: "GET", route: "/api/mcp/tools/page_preview/[id]", id: "page_id" },
  folder_access: { method: "POST", route: "/api/mcp/tools/folder_access/[id]", id: "folder_id" },
} as const satisfies Record<string, McpToolRoute>;

export const WEBSITE_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  "/api/mcp/tools/export_website": "ordinary",
  // Drafts: one record each, under the write limits; publishing runs at once.
  "/api/mcp/tools/create_page_draft": { POST: "ordinary" },
  "/api/mcp/tools/update_page_draft/[id]": { POST: "ordinary" },
  // 🛑 PUBLISHING IS HELD: a key drafts, its owner decides what goes on the site.
  "/api/mcp/tools/publish_page/[id]": { POST: "ordinary" },
  "/api/mcp/tools/find_pages": "ordinary",
  "/api/mcp/tools/get_page/[id]": "ordinary",
  "/api/mcp/tools/change_live_page/[id]": { POST: "ordinary" },
  "/api/mcp/tools/page_versions/[id]": "ordinary",
  "/api/mcp/tools/page_links_here/[id]": "ordinary",
  "/api/mcp/tools/website_redirects": "ordinary",
  "/api/mcp/tools/website_files": "ordinary",
  // Into a draft that says what the site says; the filing of what the
  // website does not show.
  "/api/mcp/tools/restore_page_version/[id]": { POST: "ordinary" },
  "/api/mcp/tools/organise_files/[id]": { POST: "ordinary" },
  // The top menu and the footer: the read, and.
  "/api/mcp/tools/get_menu": "ordinary",
  "/api/mcp/tools/reorder_menu": { POST: "ordinary" },
  "/api/mcp/tools/move_menu_item/[id]": { POST: "ordinary" },
  "/api/mcp/tools/add_menu_item": { POST: "ordinary" },
  "/api/mcp/tools/remove_menu_item/[id]": { POST: "ordinary" },
  // Phase 3a: each goes public or can't be undone, on a record nobody is
  // looking at (risk 3).
  "/api/mcp/tools/move_page/[id]": { POST: "ordinary" },
  "/api/mcp/tools/unpublish_page/[id]": { POST: "ordinary" },
  "/api/mcp/tools/delete_page/[id]": { POST: aloneOf("delete a website page", 3, "Website, Pages") },
  "/api/mcp/tools/stop_redirect/[id]": { POST: aloneOf("stop an old address forwarding", 3, "Website, Pages, on the page") },
  // 🛑 THE HOMEPAGE IS THE FIRST THING THE PUBLIC READS (risk 1: steered by
  // what it read). Offline and back go public either way, and offline is a
  // denial of service a steered key could ask for (risk 1): each is Harbour's alone.
  "/api/mcp/tools/change_named_page/[id]": { POST: "ordinary" },
  "/api/mcp/tools/take_section_offline": { POST: aloneOf("take a section of the website offline, or put it back", 4, "Website, Pages") },
  "/api/mcp/tools/take_site_offline": { POST: aloneOf("take the website offline, or put it back", 4, "Website, Pages, at the foot") },
  // A file deleted goes to the bin, which puts it back (14 Dec 2026);
  // deleting from the bin for good stays Harbour's (no tool reaches it). Who
  // may open a folder's files is public, and opening the members' archive is
  // what a steered key would ask for (risk 1).
  "/api/mcp/tools/delete_file/[id]": { POST: "ordinary" },
  // A file added runs the Files screen's checks unchanged: its bytes are
  // untrusted, as anyone's upload is.
  "/api/mcp/tools/upload_link": "ordinary",
  "/api/mcp/tools/upload_file": { POST: "ordinary" },
  "/api/mcp/tools/page_preview/[id]": "ordinary",
  "/api/mcp/tools/folder_access/[id]": { POST: aloneOf("change who may open a folder's files, or delete it", 4, "Website, Files") },
};
