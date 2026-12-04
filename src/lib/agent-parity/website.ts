// Website's rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import { type AreaParity } from "./types.js";

export const WEBSITE_PARITY: AreaParity = {
  agentTools: {
    "GET /api/website/pages": ["find_pages"],
    "POST /api/website/pages": ["create_page_draft"],
    "GET /api/website/pages/[id]": ["get_page"],
    "POST /api/website/pages/[id]/publish": ["publish_page"],
    "GET /api/website/linkable-pages": ["find_pages"],
    "GET /api/website/nav": ["get_menu"],
    "PUT /api/website/nav": ["reorder_menu", "add_menu_item", "remove_menu_item"],
    "POST /api/website/nav-entries": ["add_menu_item"],
    "PUT /api/website/nav-entries": ["reorder_menu"],
    "PATCH /api/website/nav-entries": ["move_menu_item"],
    "DELETE /api/website/nav-entries/[id]": ["remove_menu_item"],
    "GET /api/website/pages/[id]/versions": ["page_versions"],
    "GET /api/website/pages/[id]/inbound-links": ["page_links_here"],
    "GET /api/website/pages/[id]/redirects": ["website_redirects"],
    "GET /api/website/redirects": ["website_redirects"],
    "GET /api/website/files": ["website_files"],
    "GET /api/website/folders": ["website_files"],
    "POST /api/website/pages/[id]/versions": ["restore_page_version"],
    "PUT /api/website/pages/[id]": ["move_page"],
    "DELETE /api/website/pages/[id]": ["delete_page"],
    "DELETE /api/website/pages/[id]/publish": ["unpublish_page"],
    "DELETE /api/website/pages/[id]/redirects": ["stop_redirect"],
    "DELETE /api/website/redirects": ["stop_redirect"],
    "PATCH /api/website/files/[id]": ["organise_files"],
    "POST /api/website/files/move": ["organise_files"],
    "POST /api/website/folders": ["organise_files"],
    "PATCH /api/website/pages/[id]": ["update_page_draft", "change_live_page", "change_named_page"],
    "GET /api/website/sections": ["take_section_offline", "take_site_offline"],
    "PUT /api/website/sections": ["take_section_offline"],
    "POST /api/website/sections": ["take_site_offline"],
    "DELETE /api/website/files/[id]": ["delete_file"],
    "GET /api/website/files/[id]": ["delete_file"],
    "PATCH /api/website/folders/[id]": ["organise_files", "folder_access"],
    "DELETE /api/website/folders/[id]": ["folder_access"],
  },
  websiteOnly: {
    "POST /api/website/files": "Not planned: uploading a file (W19)",
    "POST /api/website/files/[id]/replace": "Not planned: replacing a file's bytes, an upload like W19",
    "GET /api/website/export": "Not planned: the website as a zip (W25)",
  },
  knownGaps: {},
};
