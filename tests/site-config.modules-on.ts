import type { SiteConfig } from "../src/lib/site-config.js";
import { siteConfig as example, siteServerConfig } from "../src/site/config.ts";

// The example configuration with every optional module on, which the test
// suite reads in its place (vitest.config.ts): most tests exercise the
// journal, UKCP or the newsletter. The shipped configuration keeps them off.
export { siteServerConfig };
export const siteConfig: SiteConfig = { ...example, modules: { ukcp: true, journal: true, circular: true } };
