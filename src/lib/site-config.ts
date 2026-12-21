// The shape of one installation's identity: who runs this Harbour, on which
// domain, and the journal it publishes. The values live in
// `src/site/config.ts`; `src/lib/org.ts` reads them and derives every
// exported constant (mailboxes, hosts, the receipt line) from them.
//
// Client-safe: plain data, no env reads. Env overrides, where a value has one,
// are applied in `org.ts`, on top of these values.

/** A document the organisation publishes, listed on its Governance pages and
 *  imported into the Files library (lib/site-documents.ts). */
export type SiteDocument = {
  title: string;
  href: string;
  type: "policy" | "form" | "accounts";
  /** File extension, for a small format hint next to the link. */
  format: "pdf" | "doc" | "xlsx";
  /** For accounts: the financial year. */
  year?: number;
  /**
   * 🛑 A PINNED library id, for a document a PAGE LINKS DIRECTLY.
   *
   * A file is served at `/api/website/document/<uuid>`, and page content ships
   * as fixed SQL. The importer normally mints a fresh uuid per database, so an
   * href written into a body would be correct only on the laptop that authored
   * it — the /about dangling-link failure (migration `_about_page_links.sql`),
   * which announces itself with nothing at all. Pictures are pinned for exactly
   * this reason; so is any document a page names.
   *
   * Most documents need no id: they are reached through a folder listing, which
   * names a folder and never a file. Pin one only when a body links it, and
   * `tests/unit/site-content-ids.test.ts` fails if a body links one that isn't.
   */
  id?: string;
};

export interface SiteConfig {
  org: {
    /** Full legal name. Used in From headers, PDFs and structured data. */
    name: string;
    /** Short form for UI labels where the full name is too long. */
    shortName: string;
    /** The domain every role mailbox and hostname derives from. */
    domain: string;
    /** Local part of the contact mailbox on `domain`. */
    contactMailbox: string;
    /** Registered charity number, or null for an organisation that is not a
     *  registered charity (every consumer then omits the line). */
    charityNumber: string | null;
    /** Year founded, or null to omit it. */
    foundedYear: number | null;
    /** The founding as the organisation's facts panel words it;
     *  left out, the year alone, or no line where there is no year. */
    foundedLine?: string;
    /** Optional geographic description beside the active member count. */
    memberRegion?: string;
    /** Postal address, one line per entry. */
    postalAddress: string[];
  };
  hosts: {
    /** Subdomain of `org.domain` the admin answers on. */
    adminSubdomain: string;
    /** Subdomains of `org.domain` the public site answers on; `null` is the
     *  bare domain itself. Order is kept. */
    publicSubdomains: (string | null)[];
  };
  journal: {
    title: string;
    issnOnline: string;
    issnPrint: string;
    doiPrefix: string;
    /** First year of the journal archive, if known and published in full. */
    archiveStartYear?: number;
    /** The journal's own description, the paragraph under its title on the
     *  journal page. Left out, one plain sentence naming the title. */
    about?: string;
    /** Author names the generic split gets wrong (lib/author-name.ts): a
     *  two-word family name the rule would cut to its last word, or a name
     *  printed family name first. Keyed by the name as stored. */
    namesSplitByHand?: Record<string, { given: string; family: string }>;
  };
  // ── Emails and services (phase 2b) ──
  services: {
    /** Words a password may not be, beyond the generic list: the
     *  organisation's own name and domain words, in lower case. */
    passwordWords: string[];
  };
  // ── Pages and layouts (phase 2b, batch 1) ──────────────────────────────────
  pages: {
    /** The student bursary the homepage appeal and the membership page name,
     *  without "Fund" ("Example Bursary"). */
    bursaryName: string;
    /** A short explainer of the profession, drawn under the heading of the
     *  Find a Therapist page (the visitor from a search engine may see only
     *  that page). Left out, none. */
    directoryExplainer?: {
      text: string;
      linkLabel: string;
      linkHref: string;
    };
  };
  // ── Admin, middleware, redirects and analytics (phase 2b, batch 3) ────────
  /** The staff knowledge base, linked from the admin chrome and the export
   *  dialogs; null shows neither link. */
  staffDocs: {
    /** Its front page. */
    url: string;
    /** The page explaining what each export zip holds. */
    exportsGuideUrl: string;
  } | null;
  /** Self-hosted Umami web analytics; null tags no page. */
  analytics: {
    /** The tracker script. astro.config allows its origin in script-src
     *  (csp.scriptDirective). */
    umamiScriptUrl: string;
    /** Umami website id per exact request hostname. A host not listed here
     *  gets no tag. */
    websiteIds: Record<string, string>;
  } | null;
  // ── Components (phase 2b, batch 5) ─────────────────────────────────────────
  /** The marks the code draws itself, as the paths they are served at (the
   *  organisation's files, in `public/site/`; an install with none shows
   *  Harbour's plain placeholders). */
  marks?: {
    /** The masthead of every email: a 144x70 PNG. Default `/email-mark.png`. */
    email?: string;
    /** The reversed mark on the admin's dark bar: an SVG about 2:1. Default
     *  `/brand/mark-light.svg`. */
    adminLight?: string;
    /** The mark on CPD certificates, printed: a 512x222 PNG. Default
     *  `/mark-print.png`. */
    print?: string;
  };
  footer: {
    /** The sentence the footer's charity strip opens with, before the
     *  founding year and the charity number. */
    aboutLine: string;
  };
  // ── Modules (phase 4a) ──────────────────────────────────────────────────
  /** The optional modules this installation runs (lib/modules.ts). One left
   *  out, or the whole field, is off. */
  modules?: {
    /** UKCP: the renewal round, five-year re-accreditation, CPD and the
     *  register. */
    ukcp?: boolean;
    /** The journal: issues, articles, DOIs, OAI and readership. */
    journal?: boolean;
    /** The printed newsletter (`newsletter` below): its archive page, its
     *  postal list and its editor. */
    circular?: boolean;
  };
  /** The printed newsletter posted to members, which the `circular` module
   *  runs: its name as members read it, and the address of its archive page.
   *  Left out, it is "Newsletter" at /newsletter. */
  newsletter?: {
    /** Without "The" ("Members' Circular"). */
    name: string;
    path: string;
  };
  /** The wording of the one-off email that welcomes every inherited member to
   *  the new site (system email "member-welcome"), where the organisation has
   *  its own. Left out, Harbour's plain default. The body may use
   *  {first_name}, {article_count} and {issue_count}. */
  memberWelcomeEmail?: { subject: string; heading: string; body: string };
  /** Organisation-specific welcome copy and optional onboarding film. */
  onboarding?: {
    welcomeIntro?: string;
    website?: { heading: string; description: string };
    /** The signed-in tour, stored under media/ in the uploads store. Omit it
     *  when there is no film. The text alternative follows the film in order. */
    film?: {
      title: string;
      file: string;
      poster: string;
      seconds: number;
      transcript: readonly string[];
    };
  };
  /** The documents the organisation publishes (lib/site-documents.ts). Left
   *  out, none. */
  documents?: SiteDocument[];
  /** The person the development seed makes superadmin (src/db/seed.ts). Left
   *  out, an example.org login. */
  devOwner?: { email: string; firstName: string; lastName: string };
}

/**
 * The installation's server-only values: addresses that are a PERSON's, which a
 * browser must never download. `src/site/config.ts` exports them as
 * `siteServerConfig`, apart from `siteConfig`, so a client bundle that imports
 * `org.ts` never carries them. Read only from `src/services/**`.
 */
export interface SiteServerConfig {
  /** Where "Book and film reviews" contact messages go. Left out, they go to
   *  the office. `BOOK_REVIEWS_EMAIL` overrides it. */
  bookReviewsEmail?: string;
}
