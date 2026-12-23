import { siteConfig } from "../site/config.js";
import { env } from "./env.js";

// ─────────────────────────────────────────────────────────────────────────────
// WHO IS RUNNING THIS INSTALLATION.
//
// Harbour is Apache-2.0 and the Society is one deployment of it, so everything that
// names the Society lives HERE and nowhere else. To run Harbour for a different
// organisation, replace the site configuration in `src/site/config.ts` (typed
// by `SiteConfig`, `src/lib/site-config.ts`): the mailboxes, hostnames, footer
// line, email From headers, PDF certificates and directory User-Agent all
// derive from the constants below, which this file derives from that config.
//
// A Society or journal identity re-typed in two places drifts, and a wrong
// ISSN or DOI in a published feed is hard to retract. The same argument
// applies to every other copy of the name.
//
// Client-safe: `env()` guards `process`, so this module is reachable from the
// admin bundle. Note the consequence — a NON-`PUBLIC_` env override applies on
// the server only, and the client sees the default. Values that must agree on
// both sides are therefore plain constants below, not env reads.
//
// The live, admin-editable copies of some of these are in Settings; these are
// the code-level defaults.
// ─────────────────────────────────────────────────────────────────────────────

/** Full legal name. Used in From headers, PDFs and structured data. */
export const ORG_NAME = siteConfig.org.name;
/** Short form for UI labels where the full name is too long ("<short name> no-reply"). */
export const ORG_SHORT_NAME = siteConfig.org.shortName;
/** A short name as a file-name prefix: lower case, anything else a hyphen. */
export const filePrefix = (shortName: string): string => shortName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** A file name for a download, carrying the organisation's short name as its
 *  prefix: `orgFileName("payments.csv")` is "acme-payments.csv" for a short name
 *  of "ACME". */
export const orgFileName = (name: string): string => `${filePrefix(ORG_SHORT_NAME)}-${name}`;

/** The domain every role mailbox and hostname is derived from. A plain constant,
 *  not an env read: `mailbox()` results must match on the server and the client. */
export const ORG_DOMAIN = siteConfig.org.domain;

/** A role mailbox on the organisation's domain. One place, so a domain change
 *  moves every address instead of leaving a few behind. */
export const mailbox = (local: string): string => `${local}@${ORG_DOMAIN}`;

/** The contact mailbox (Crossref depositor, OAI adminEmail, Settings default).
 *  Reconciled to one value — was split info@ vs office@. Env-overridable, so
 *  server-side only; `contact-topics.ts` derives the client-visible copy from
 *  `mailbox("info")` instead, which is the same address. */
export const ORG_CONTACT_EMAIL = env("ORG_CONTACT_EMAIL") ?? mailbox(siteConfig.org.contactMailbox);

/** Registered charity number, and the year the Society was founded. Rendered in
 *  the footer, on the about page and along the foot of CPD certificates. Set
 *  both to null for an organisation that is not a registered charity — every
 *  consumer omits the line rather than printing an empty one. */
export const ORG_CHARITY_NUMBER: string | null = siteConfig.org.charityNumber;
export const ORG_FOUNDED_YEAR: number | null = siteConfig.org.foundedYear;
/** The founding as the facts panel words it, or null for no line. */
export const ORG_FOUNDED_LINE: string | null = siteConfig.org.foundedLine ?? (ORG_FOUNDED_YEAR ? String(ORG_FOUNDED_YEAR) : null);

/** The line a receipt names the payee by: the full name and, where there is
 *  one, the charity number in the same words the email footer uses. One string
 *  here rather than a template re-typing the number, so a receipt can never
 *  print a charity number the footer under it disagrees with. */
export const ORG_RECEIPT_LINE: string = ORG_CHARITY_NUMBER ? `${ORG_NAME}, registered charity ${ORG_CHARITY_NUMBER}` : ORG_NAME;

/** Optional geographic description beside the active member count. */
export const ORG_MEMBER_REGION = siteConfig.org.memberRegion ?? null;

/** Postal address, as it appears on the contact page and in email footers. */
export const ORG_POSTAL_ADDRESS = siteConfig.org.postalAddress;

// ── Hostnames ────────────────────────────────────────────────────────────────
// The admin's canonical address is the harbour host; the public site answers on
// the others. Both derive from ORG_DOMAIN and the configured subdomains.

const onDomain = (sub: string | null): string => (sub === null ? ORG_DOMAIN : `${sub}.${ORG_DOMAIN}`);

export const ORG_ADMIN_HOST = onDomain(siteConfig.hosts.adminSubdomain);
export const ORG_PUBLIC_HOSTS = siteConfig.hosts.publicSubdomains.map(onDomain);

// ── Journal ──────────────────────────────────────────────────────────────────

export const JOURNAL_TITLE = siteConfig.journal.title;
export const JOURNAL_ARCHIVE_START_YEAR = siteConfig.journal.archiveStartYear ?? null;
/** The paragraph under the journal's title on its page. */
export const JOURNAL_ABOUT: string = siteConfig.journal.about ?? `${JOURNAL_TITLE} is the journal of the ${siteConfig.org.name}.`;
export const JOURNAL_ISSN_ONLINE = env("CROSSREF_JOURNAL_ISSN") ?? siteConfig.journal.issnOnline;
export const JOURNAL_ISSN_PRINT = siteConfig.journal.issnPrint;
export const DOI_PREFIX = env("CROSSREF_DOI_PREFIX") ?? siteConfig.journal.doiPrefix;

// ── Marks ────────────────────────────────────────────────────────────────────
// The files the code itself draws: the email masthead, the admin bar and the
// CPD certificate. Harbour ships plain placeholders at these defaults.

export const MARK_EMAIL_PATH: string = siteConfig.marks?.email ?? "/email-mark.png";
export const MARK_ADMIN_LIGHT_PATH: string = siteConfig.marks?.adminLight ?? "/brand/mark-light.svg";
export const MARK_PRINT_PATH: string = siteConfig.marks?.print ?? "/mark-print.png";

// ── Emails and services (phase 2b) ───────────────────────────────────────────

/** The organisation's own words, which no password may be (lib/password-rules.ts). */
export const ORG_PASSWORD_WORDS: readonly string[] = siteConfig.services.passwordWords;

// ── Pages and layouts ────────────────────────────────────────────────────────

/** The student bursary the homepage appeal and the membership page name. */
export const BURSARY_NAME = siteConfig.pages.bursaryName;

/** The explainer under the Find a Therapist heading, or null for none. */
export const DIRECTORY_EXPLAINER = siteConfig.pages.directoryExplainer ?? null;

/** The organisation's own wording of the member-welcome email, or null for
 *  Harbour's plain default (lib/system-email-templates.ts). */
export const MEMBER_WELCOME_EMAIL = siteConfig.memberWelcomeEmail ?? null;

/** The introduction and website card on the welcome step. */
export const ONBOARDING_WELCOME_INTRO = siteConfig.onboarding?.welcomeIntro ?? null;
export const ONBOARDING_WEBSITE = siteConfig.onboarding?.website ?? {
  heading: "The website",
  description: "Find information about the Society and its activities.",
};
/** The signed-in onboarding tour, or null when the installation has none. */
export const ONBOARDING_FILM = siteConfig.onboarding?.film ?? null;

// ── Admin, middleware, redirects and analytics (phase 2b, batch 3) ──────────

/** The staff knowledge base's front page and its exports guide, or null where
 *  this installation has none (the admin then shows neither link). */
export const STAFF_DOCS_URL: string | null = siteConfig.staffDocs?.url ?? null;
export const EXPORTS_GUIDE_URL: string | null = siteConfig.staffDocs?.exportsGuideUrl ?? null;

/** Self-hosted Umami: the script and the website id per request hostname, or
 *  null for no analytics. */
export const UMAMI = siteConfig.analytics;

// ── Components (phase 2b, batch 5) ───────────────────────────────────────────

/** The sentence the footer's charity strip opens with (Footer.astro). */
export const FOOTER_ABOUT_LINE = siteConfig.footer.aboutLine;
