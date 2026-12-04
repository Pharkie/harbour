// The organisation's published documents — the single source of truth, so the Governance
// pages and the member area can't diverge (docs/harbour-ia.md). The list is the
// site configuration's (`SiteConfig.documents`); the files are self-hosted under
// site/sea/public/documents/ (the overlay). Formats vary (a couple are .doc /
// .xlsx, not PDF).

import { siteConfig } from "../site/config.js";
import type { SiteDocument } from "./site-config.js";

export type SiteDocType = SiteDocument["type"];
export type { SiteDocument };

export const SITE_DOCUMENTS: SiteDocument[] = siteConfig.documents ?? [];
