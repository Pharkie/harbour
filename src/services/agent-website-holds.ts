import type { HoldEntry } from "./agent-holds.js";

// Website's held tools (lib/mcp-tools/website.ts): the check made before every
// call and its dry run (services/agent-holds.ts).

export const WEBSITE_HOLDS: Record<string, HoldEntry> = {
  // Publishing: a draft the key may change (services/agent-drafts.ts).
  "/api/mcp/tools/publish_page/[id]": {
    check: async (actor, id) => (await import("./agent-drafts.js")).assertDraftPage(actor, id),
  },
  // Phase B (services/agent-changes.ts).
  "/api/mcp/tools/change_live_page/[id]": {
    check: async (actor, id, body) => (await import("./agent-changes.js")).assertLivePageChange(actor, id, body),
  },
  // The navigation (services/agent-menu.ts).
  "/api/mcp/tools/reorder_menu": {
    check: async (actor, _id, body) => (await import("./agent-menu.js")).assertMenuReorder(actor, body),
  },
  "/api/mcp/tools/move_menu_item/[id]": {
    check: async (actor, id, body) => (await import("./agent-menu.js")).assertMenuMove(actor, id, body),
  },
  "/api/mcp/tools/add_menu_item": {
    check: async (actor, _id, body) => (await import("./agent-menu.js")).assertMenuAdd(actor, body),
  },
  "/api/mcp/tools/remove_menu_item/[id]": {
    check: async (actor, id) => (await import("./agent-menu.js")).assertMenuRemove(actor, id),
  },
  // Phase 3a (services/agent-website.ts).
  "/api/mcp/tools/organise_files/[id]": {
    check: async (actor, _id, body) => (await import("./agent-website.js")).assertOrganise(actor, body),
  },
  "/api/mcp/tools/move_page/[id]": {
    check: async (actor, id, body) => (await import("./agent-website.js")).assertPageMove(actor, id, body),
  },
  "/api/mcp/tools/unpublish_page/[id]": {
    check: async (actor, id) => (await import("./agent-website.js")).assertPageUnpublish(actor, id),
  },
  "/api/mcp/tools/delete_page/[id]": {
    check: async (actor, id) => (await import("./agent-website.js")).assertPageDelete(actor, id),
  },
  "/api/mcp/tools/stop_redirect/[id]": {
    check: async (actor, id) => (await import("./agent-website.js")).assertRedirectStop(actor, id),
  },
  "/api/mcp/tools/change_named_page/[id]": {
    check: async (actor, id, body) => (await import("./agent-website.js")).assertNamedPageChange(actor, id, body),
  },
  // Offline and back: the way back is the same switch, on the Pages screen.
  "/api/mcp/tools/take_section_offline": {
    check: async (actor, _id, body) => (await import("./agent-website.js")).assertSectionSwitch(actor, body),
  },
  "/api/mcp/tools/take_site_offline": {
    check: async (actor, _id, body) => (await import("./agent-website.js")).assertSiteSwitchForKey(actor, body),
  },
  // Phase 3b (services/agent-website-files.ts). File and folder names may be
  // the key's own words (`organise_files`), so an alert quotes them as such.
  "/api/mcp/tools/delete_file/[id]": {
    check: async (actor, id) => (await import("./agent-website-files.js")).assertFileDelete(actor, id),
  },
  "/api/mcp/tools/folder_access/[id]": {
    check: async (actor, id, body) => (await import("./agent-website-files.js")).assertFolderAccess(actor, id, body),
  },
};
