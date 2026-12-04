import type { SiteConfig, SiteServerConfig } from "../lib/site-config.js";

// This installation's site configuration. `src/lib/org.ts` reads it; nothing
// else should. This is the example one that ships with Harbour: an
// organisation called "Example Society" on example.org, every optional module
// off. Replace the values with your own; the code needs no other change.
// `src/lib/site-config.ts` documents every field.

export const siteConfig: SiteConfig = {
  org: {
    name: "Example Society",
    shortName: "Example",
    domain: "example.org",
    contactMailbox: "info",
    charityNumber: null,
    foundedYear: null,
    postalAddress: ["1 Example Street", "Exampleton", "United Kingdom"],
  },
  hosts: {
    // The admin answers on harbour.example.org; the public site on example.org
    // and www.example.org.
    adminSubdomain: "harbour",
    publicSubdomains: [null, "www"],
  },
  journal: {
    title: "Journal of Example Studies",
    issnOnline: "0000-0000",
    issnPrint: "0000-0001",
    doiPrefix: "10.5555",
  },
  services: {
    passwordWords: ["example", "examplesociety"],
  },
  pages: {
    bursaryName: "Example Bursary",
  },
  // No staff knowledge base and no web analytics: both links and the tracker
  // are left out when null.
  staffDocs: null,
  analytics: null,
  footer: {
    aboutLine: "Example Society is a membership organisation.",
  },
  // Every optional module is off. Turn one on by setting it to true.
  modules: {
    ukcp: false,
    journal: false,
    circular: false,
  },
  newsletter: {
    name: "Newsletter",
    path: "/newsletter",
  },
};

// Server-only values: addresses that belong to a person, never sent to a
// browser. Left empty, contact messages go to the office mailbox.
export const siteServerConfig: SiteServerConfig = {};
