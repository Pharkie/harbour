// THE OPTIONAL MODULES (docs/open-source-split.md §1): UKCP, the journal and
// the newsletter. An installation turns each on in its site
// configuration (`src/site/config.ts`, `modules`); one it leaves out is off.
// The Society's own configuration turns all three on.
//
// A module that is off has no admin nav entry, its addresses answer 404
// (`moduleOffPath`, asked by middleware.ts and the admin's router), its jobs
// are not registered (services/jobs.ts), its MCP tools are not listed
// (services/mcp.ts) and its reports are hidden (lib/reports.ts
// `canOpenReport`). The UKCP renewals switch (lib/ukcp-renewals.ts) stays
// beneath the flag: with UKCP off it reads as Off (services/settings.ts).
//
// Client-safe: plain data from the site configuration, no env reads. It is
// fixed for the life of the process, so nothing needs a restart hook.

import { siteConfig } from "../site/config.js";
import { ukcpRenewalsPath, ukcpSupervisorPath } from "./ukcp-renewals.js";

export const MODULES = ["ukcp", "journal", "circular"] as const;
export type ModuleName = (typeof MODULES)[number];
export type ModuleFlags = Record<ModuleName, boolean>;

/** The public default: every module off. */
export const MODULES_OFF: ModuleFlags = { ukcp: false, journal: false, circular: false };

/** This installation's modules: the default, overlaid with its config. */
export const SITE_MODULES: ModuleFlags = { ...MODULES_OFF, ...siteConfig.modules };

/** The printed newsletter the `circular` module runs: its name and its archive
 *  page's address (SiteConfig.newsletter). */
export const NEWSLETTER: { name: string; path: string } = siteConfig.newsletter ?? { name: "Newsletter", path: "/newsletter" };

/** Is `name` on here? A thing that belongs to no module (null) is. */
export function moduleOn(name: ModuleName | null | undefined): boolean {
  return name == null || SITE_MODULES[name];
}

/** Each module's addresses, page and API alike, as prefixes: the path itself
 *  and everything under it. Admin screens are under `/admin`. */
const MODULE_PREFIXES: Record<ModuleName, readonly string[]> = {
  journal: ["/journal", "/oai", "/api/journal", "/api/archive-checker", "/api/exports/journal-archive", "/admin/journal", "/admin/reports/journal-readership"],
  // With the renewal feature's own addresses (`ukcpRenewalsPath`,
  // `ukcpSupervisorPath`), asked in `moduleOfPath`.
  ukcp: ["/admin/renewals", "/admin/reports/cpd", "/admin/reports/ukcp-register"],
  // The newsletter's page only when it is configured or on: an installation
  // with neither may have a /newsletter page of its own.
  circular: [...(siteConfig.newsletter || SITE_MODULES.circular ? [NEWSLETTER.path] : []), "/api/reports/postal-list"],
};

/** Addresses a prefix cannot say: one person's UKCP renewal on the admin,
 *  and the renewal feature's own (lib/ukcp-renewals.ts). */
const MODULE_MATCHERS: Record<ModuleName, readonly ((p: string) => boolean)[]> = {
  journal: [],
  ukcp: [(p) => /^\/admin\/(members|people)\/[^/]+\/renewals(\/|$)/.test(p), ukcpRenewalsPath, ukcpSupervisorPath],
  circular: [],
};

/** The module an address belongs to, or null for one that belongs to none. */
export function moduleOfPath(pathname: string): ModuleName | null {
  const p = pathname.replace(/\/+$/, "") || "/";
  for (const name of MODULES) {
    if (MODULE_PREFIXES[name].some((pre) => p === pre || p.startsWith(`${pre}/`))) return name;
    if (MODULE_MATCHERS[name].some((match) => match(p))) return name;
  }
  return null;
}

/** Whether an address answers 404 because its module is off here. */
export function moduleOffPath(pathname: string): boolean {
  const name = moduleOfPath(pathname);
  return name !== null && !SITE_MODULES[name];
}
