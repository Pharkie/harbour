// Branded HTML email for Harbour. Email clients are hostile to modern CSS, so
// everything here is table-based with inline styles and email-safe fonts: the
// fallbacks the site's faces name (Georgia for Lora's headings, the system sans
// for Source Sans). The palette is the site's tokens
// (src/styles/global.css); the rules are docs/design-source/ds/patterns.html,
// "Email, in the new brand".
//
// ONE locked frame, two consumers:
//   - Transactional templates (noticeEmail / actionEmail / detailsEmail): the
//     automated mail the platform sends itself (receipts, resets, confirmations).
//     These ignore marketing consent, so they carry NO unsubscribe link.
//   - Campaigns (renderCampaign, built from blocks): marketing mail staff
//     compose and send to an audience. These ALWAYS carry the one-click
//     unsubscribe + view-in-browser links in the locked footer.
// The header chrome and footer are the same fixed standard for both; only the
// body area differs. Staff can't edit or remove the frame.

// The footer's "why you're getting this" line, ONE copy for the HTML and the
// text version alike. Presence of footer links is what marks an email as
// marketing. The service line names no account: a guest's booking
// confirmation or proposal receipt is a service email to somebody who has none.
const MARKETING_WHY_LINE = `You’re receiving this because you’re a member or contact of the ${ORG_SHORT_NAME}.`;
const SERVICE_WHY_LINE = "This is a service email, so it has no unsubscribe link.";
const whyLineFor = (footerLinks: FooterLinks | undefined): string => (footerLinks ? MARKETING_WHY_LINE : SERVICE_WHY_LINE);

// The design system's own values, inlined. Email clients don't support CSS
// custom properties, so the ramp cannot be referenced here the way a page
// references --ink-950, but the HEX must still be the ramp's hex, or the
// Society's mail drifts into a second palette. Each is the real step from
// styles/tokens.css, named in a comment so the correspondence survives edits.
//
// If a value changes in the ramp, change it here too: there is no build-time
// link between the two.
const COLORS = {
  bg: "#f7f6f4", // ink-25   · --bg-page
  surface: "#ffffff", // ink-0    · --bg-surface
  border: "#e2dbd5", // ink-200  · --border-subtle
  desk: "#e2dbd5", // ink-200  · the ground the message sits on
  ink: "#16120f", // ink-950  · --text-primary
  muted: "#3b3630", // ink-800  · --text-secondary
  subtle: "#5b554e", // ink-700  · --text-muted
  // Coral is BRAND, and in email it appears as a 4px RULE at the very top and
  // in the logo, nothing else. Design Rev B §15: a filled coral header reads as
  // marketing in an inbox, and a coloured band is the first thing a dark-mode
  // client mangles. A 4px rule survives inversion.
  coral: "#ea5153", // coral-500· the top rule
  // Information's notice tint (the callout's ground); its edge is `action`.
  infoTint: "#e6f4f4", // teal-100 · --info-bg
  // Success's notice, for the before-launch preview box above the call-out.
  goodTint: "#dff3e3", // sage-100 · --success-bg
  goodEdge: "#307346", // sage-700 · --success
  ink3: "#706861", // ink-600  · facts-panel labels
  // the designer's dark ground, the one the logo page sets the off-white logo on.
  dark: "#2c2722", // ink-850  · the footer ground
  darkText: "#e2dbd5", // ink-200  · 10.79:1 on the footer
  darkLegal: "#b9b0a6", // ink-400  · 6.92:1
  darkLink: "#8bced1", // teal-300 · her dark theme's link, 8.34:1
  darkRule: "#4a423b", // Harbour dark --border-subtle
  // Gold, for the status row on a system email carrying bad news. Design
  // Rev B §15: "Bad news gets a status row and a deadline, not a red header."
  warnTint: "#f7eebc", // gold-100 · --warning-bg
  warnEdge: "#726400", // gold-700
  // Teal, for anything the reader can act on. Coral is brand and never
  // interactive ("a coral button is a bug"). The top rule stays coral: that is
  // the brand, not a control.
  action: "#1c7073", // teal-700 · --action, 5.81:1 on white
  onAction: "#ffffff", // ink-0
};

// GEORGIA, AND NO WEBFONT — the substitution is the design, not a fallback
// (design Rev B §15). Lora does not load in Outlook or desktop Gmail, and
// naming it first means most readers get a silent, unchosen substitute while
// the design is drawn against one nobody sees. So the email names only the
// fallbacks the site's faces name: Georgia for Lora, the system sans for
// Source Sans 3, the button labels' face too.
const FONT_SERIF = "Georgia, 'Times New Roman', serif";
const FONT_SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

// THE REAL LOGO, not an approximation of it (design Rev B §14):
// the organisation's email mark (`marks.email` in the site configuration) is its
// logo without its name, rasterised once and committed.
// Under 100px wide the name drops (the logo page's size rule), and the masthead
// draws it at 72px, the website's phone header.
//
// 144×70 raster DECLARED AT 72×35: retina density for the file, CSS pixels for
// the attributes. Both width and height are required or Outlook sizes it itself.
//
// Coral on transparency, ONE FILE FOR BOTH GROUNDS: 3.35:1 on the paper
// masthead and 5.17:1 against a client's inverted near-black, so there is no
// dark-mode swap to get wrong. Absolute URL because email needs one.
const LOGO_URL = `${baseUrl()}${MARK_EMAIL_PATH}`;
const LOGO_W = 72;
const LOGO_H = 35;

// Imported (and re-exported, so existing `import { escapeHtml } from
// "./email-templates"` keeps working) — the implementation lives in one place.
import { baseUrl } from "../lib/env.js";
import { escapeHtml } from "../lib/escape.js";
import { MARK_EMAIL_PATH, ORG_CHARITY_NUMBER, ORG_FOUNDED_YEAR, ORG_NAME, ORG_POSTAL_ADDRESS, ORG_SHORT_NAME } from "../lib/org.js";
export { escapeHtml };

/** The second line of the legal footer. Both parts are optional (lib/org.ts),
 *  so an organisation that is neither a charity nor dated gets no second line
 *  rather than "Registered charity  · Founded ". */
const orgStatusLine = [
  ORG_CHARITY_NUMBER ? `Registered charity ${ORG_CHARITY_NUMBER}` : null,
  ORG_FOUNDED_YEAR ? `Founded ${ORG_FOUNDED_YEAR}` : null,
]
  .filter(Boolean)
  .join(" · ");

/** Split a free-text message into trimmed, non-empty blocks (blank line = new block). */
const blocks = (message: string): string[] => message.trim().split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

/** A line that opens with "- " is a list item, as in Markdown. */
const LIST_ITEM = /^- +/;

/**
 * A free-text message → escaped HTML (blank line = new block, single newline =
 * <br>). A block whose every line opens with "- " is a bulleted list; the
 * plain-text part keeps the hyphens, which is how a text email draws one.
 *
 * The list's indent is a left MARGIN, not padding: Outlook for Windows ignores
 * padding on a <ul>, and the bullets hang in the margin in every client.
 */
function messageToHtml(message: string): string {
  return blocks(message)
    .map((para) => {
      const lines = para.split("\n").map((l) => l.trim());
      if (lines.every((l) => LIST_ITEM.test(l))) {
        const items = lines.map((l, i) => `<li style="margin:0 0 ${i < lines.length - 1 ? 8 : 0}px;">${emphasis(escapeHtml(l.replace(LIST_ITEM, "")))}</li>`).join("");
        return `<ul style="margin:0 0 16px 24px;padding:0;color:${COLORS.muted};font-size:16px;line-height:1.65;">${items}</ul>`;
      }
      return `<p style="margin:0 0 16px;color:${COLORS.muted};font-size:16px;line-height:1.65;">${emphasis(escapeHtml(para)).replace(/\n/g, "<br/>")}</p>`;
    })
    .join("");
}

// THE KEY FACT IN BOLD: `**14 August 2027**` in a message, as in Markdown,
// sets those words in ink at 600 (the date a renewal falls on, the address a
// sign-in moved to). Run on ESCAPED text, so the tag is the only markup; the
// plain-text part drops the asterisks (`plainEmphasis`).
const EMPHASIS = /\*\*(.+?)\*\*/g;
const emphasis = (escaped: string): string => escaped.replace(EMPHASIS, `<strong style="font-weight:600;color:${COLORS.ink};">$1</strong>`);
const plainEmphasis = (text: string): string => text.replace(EMPHASIS, "$1");

export type DetailRow = { label: string; value: string };

// THE WEBSITE'S BUTTON: square, teal, its label in capitals at 600 and
// letter-spaced (ds/components.html, Buttons). The label is written in
// sentence case, and the plain-text part keeps it so; the capitals are style.
//
// THE FILL AND THE PADDING ARE THE CELL'S (ds/patterns.html, Email): Outlook
// for Windows draws neither padding nor inline-block on a link, so a padded
// link collapses to its label there. `bgcolor` as well as `background`, for
// the same client. Every client that reads the frame's non-Outlook stylesheet
// moves the padding onto the link (`.btn-cell`, `.btn`), so the whole button
// is the target. Full width under 480px: the TABLE as well as the link, or the
// cell keeps the label's width.
const buttonHtml = (label: string, url: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" class="btn-table" style="margin:8px 0 8px;"><tr>` +
  `<td class="btn-cell" align="center" bgcolor="${COLORS.action}" style="background:${COLORS.action};padding:16px 24px;">` +
  `<a class="btn" href="${escapeHtml(url)}" style="display:inline-block;font-family:${FONT_SANS};font-size:15px;font-weight:600;line-height:16px;color:${COLORS.onAction};text-decoration:none;text-align:center;">${escapeHtml(label)}</a>` +
  `</td></tr></table>`;

// A label of one or two words never breaks ("Received by" wrapped to two lines
// beside a long value on a phone). A longer one wraps as text: held to one line
// it pushes a phone's column wider than the screen.
//
// 🛑 A LABEL IS A NAME, NOT A SENTENCE. The table gives each column room in
// proportion to its longest line, so one long label ("Amount if you're still
// training") takes half a phone's width and breaks every short value beside it
// ("1 October / 2027"). Name the fact in a word or two and let the prose carry
// the condition.
const labelNowrap = (label: string): string => (label.trim().split(/\s+/).length <= 2 ? "white-space:nowrap;" : "");

// An address may break after its "@" first (`<wbr>`), so a long one wraps to
// "registry@" over "example.org" rather than splitting its domain; the break
// rule on the value cell is the last resort. Escaped first, so the tag is the
// only markup.
const breakableValue = (value: string): string => escapeHtml(value).replace(/@(?=\S)/g, "@<wbr>");

// `fact`: the board's phone padding (16px a side), set by the frame's stylesheet.
//
// 🛑 A VALUE MAY BREAK INSIDE A WORD, and only where nothing else fits: an
// email address or a joining link has no space to wrap at, and unbroken it
// pushes a phone's column wider than the screen. `overflow-wrap:anywhere`
// breaks only a line that would otherwise overflow, so "14 August 2027"
// still wraps at its spaces or not at all; `word-break:break-word` is the
// same rule for the clients that predate it.
const detailsHtml = (rows: DetailRow[]): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 20px;background:${COLORS.bg};border:1px solid ${COLORS.border};">` +
  rows
    .map(
      (r, i) =>
        `<tr><td class="fact" style="padding:12px 18px;${i ? `border-top:1px solid ${COLORS.border};` : ""}font-family:${FONT_SANS};font-size:13.5px;color:${COLORS.ink3};${labelNowrap(r.label)}">${escapeHtml(r.label)}</td>` +
        `<td class="fact" align="right" style="padding:12px 18px;${i ? `border-top:1px solid ${COLORS.border};` : ""}font-family:${FONT_SANS};font-size:14.5px;font-weight:600;color:${COLORS.ink};word-break:break-word;overflow-wrap:anywhere;">${breakableValue(r.value)}</td></tr>`,
    )
    .join("") +
  `</table>`;

/**
 * ANSWERS, STACKED: each label above its value, full width. The details panel
 * beside it is built for short facts (a date, an amount) set right-aligned in
 * bold, and a 200-word programme biography set that way is unreadable — so a
 * form's answers get their own shape rather than being squeezed into that one.
 */
const answersHtml = (rows: DetailRow[]): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 20px;border-top:1px solid ${COLORS.border};">` +
  rows
    .map(
      (r) =>
        `<tr><td style="padding:14px 0;border-bottom:1px solid ${COLORS.border};font-family:${FONT_SANS};">` +
        `<div style="font-size:13px;line-height:1.5;color:${COLORS.ink3};margin:0 0 4px;">${escapeHtml(r.label)}</div>` +
        `<div style="font-size:15px;line-height:1.6;color:${COLORS.ink};">${escapeHtml(r.value).replace(/\n/g, "<br/>")}</div>` +
        `</td></tr>`,
    )
    .join("") +
  `</table>`;

// 600, the ceiling both products stop at; Georgia draws it as its bold.
// 30px: the heading says the one thing the email is for, and is the first
// thing read after the logo.
const headingHtml = (heading: string, size = 30): string =>
  `<h1 style="margin:0 0 18px;font-family:${FONT_SERIF};font-size:${size}px;font-weight:600;line-height:1.2;letter-spacing:-0.01em;color:${COLORS.ink};">${escapeHtml(heading)}</h1>`;

// ── The locked frame ───────────────────────────────────────────────────────
// Society badge logo header + the supplied body + footer (address + unsubscribe).
// "View in browser" sits at the top (the standard place), not the footer.
// Identical chrome for every email.
function chromeFrame(opts: { title: string; bodyHtml: string; footerNote?: string; footerLinks?: FooterLinks; viewUrl?: string; bleed?: boolean }): string {
  const footerNote = opts.footerNote
    ? `<p style="margin:0 0 10px;color:${COLORS.darkText};">${escapeHtml(opts.footerNote)}</p>`
    : "";
  // Preheader: "View in browser", top-aligned (campaigns only).
  const preheader = opts.viewUrl
    ? `<tr><td style="padding:0 4px 8px;text-align:right;"><a href="${escapeHtml(opts.viewUrl)}" style="font-family:${FONT_SANS};font-size:11px;color:${COLORS.subtle};text-decoration:underline;">View in browser</a></td></tr>`
    : "";
  // Marketing footer: a category-scoped unsubscribe ("Unsubscribe from
  // Events") + a "Manage email preferences" link (both no-sign-in). Omitted
  // for transactional mail (no footerLinks).
  const linkStyle = `color:${COLORS.darkLink};text-decoration:underline;`;
  const links: string[] = [];
  if (opts.footerLinks?.unsubscribe) links.push(`<a href="${escapeHtml(opts.footerLinks.unsubscribe.url)}" style="${linkStyle}">Unsubscribe from ${escapeHtml(opts.footerLinks.unsubscribe.label)}</a>`);
  if (opts.footerLinks?.preferencesUrl) links.push(`<a href="${escapeHtml(opts.footerLinks.preferencesUrl)}" style="${linkStyle}">Manage email preferences</a>`);
  const unsubscribe = links.length
    ? `<p style="margin:0;">${links.join(" &middot; ")}</p>`
    : "";
  // One "why you're getting this" line, consistent across every email — marketing
  // vs service (transactional). Marketing carries the unsubscribe above; service
  // mail says plainly that there's nothing to unsubscribe from. Presence of
  // footerLinks is what marks an email as marketing.
  const whyLine = whyLineFor(opts.footerLinks);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(opts.title)}</title><style>@media only screen and (max-width:480px){.stack{display:block!important;width:100%!important;max-width:100%!important;padding:0 0 12px 0!important}.stack-img img{width:100%!important;max-width:100%!important}.pad{padding-left:20px!important;padding-right:20px!important}.fact{padding-left:16px!important;padding-right:16px!important}.btn-table{width:100%!important}.btn{display:block!important;width:100%!important;box-sizing:border-box!important}}</style><!--[if !mso]><!--><style>.btn-cell{padding:0!important}.btn{display:block!important;padding:16px 24px!important}</style><!--<![endif]--></head>
<body style="margin:0;padding:0;background:${COLORS.desk};">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${COLORS.desk};">
<tr><td align="center" style="padding:24px 16px 32px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;">
${preheader}
<tr><td>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${COLORS.surface};">
<!-- THE CORAL IS A 4px RULE, NOT A BAND (design Rev B §15). A filled coral
     header reads as marketing in an inbox and is the first thing a dark-mode
     client mangles; a rule survives inversion. -->
<tr><td style="height:4px;line-height:4px;font-size:0;background:${COLORS.coral};">&nbsp;</td></tr>
<tr><td class="pad" style="background:${COLORS.bg};border-bottom:1px solid ${COLORS.border};padding:28px 32px;">
<img src="${LOGO_URL}" alt="${escapeHtml(ORG_NAME)}" width="${LOGO_W}" height="${LOGO_H}" style="display:block;border:0;outline:none;text-decoration:none;" />
<div style="margin:10px 0 0;font-family:${FONT_SANS};font-size:12.5px;font-weight:600;letter-spacing:0.02em;line-height:1.3;color:${COLORS.subtle};">${escapeHtml(ORG_NAME)}</div>
</td></tr>
<tr><td class="${opts.bleed ? "" : "pad"}" style="padding:${opts.bleed ? "0 0 28px" : "32px 32px 28px"};font-family:${FONT_SANS};font-size:16px;line-height:1.65;color:${COLORS.muted};">
${opts.bodyHtml}
</td></tr>
<!-- Dark footer: the legal minimum and nothing else, and no logo (the
     masthead's is the email's one). The unsubscribe is the whole difference between
     transactional and campaign mail in law as well as in design, so it is
     driven by footerLinks rather than defaulted on. -->
<tr><td class="pad" style="background:${COLORS.dark};padding:28px 32px;font-family:${FONT_SANS};font-size:12.5px;line-height:1.6;color:${COLORS.darkText};">
<p style="margin:0 0 12px;color:${COLORS.darkText};">${escapeHtml(whyLine)}</p>
${footerNote}
${unsubscribe}
<p style="margin:16px 0 0;padding-top:14px;border-top:1px solid ${COLORS.darkRule};font-size:11px;letter-spacing:0.05em;text-transform:uppercase;color:${COLORS.darkLegal};">${escapeHtml(ORG_NAME)} &middot; ${escapeHtml(ORG_POSTAL_ADDRESS.map((part) => part.replace(/ /g, "\u00a0")).join(", "))}${orgStatusLine ? `<br/>${escapeHtml(orgStatusLine)}` : ""}</p>
</td></tr>
</table>
</td></tr>
</table></td></tr></table></body></html>`;
}

// ── Transactional templates ────────────────────────────────────────────────
/** Marketing footer links: a category-scoped unsubscribe + a manage-preferences
 *  link. Omit for transactional mail (no unsubscribe). */
export type FooterLinks = { unsubscribe?: { url: string; label: string }; preferencesUrl?: string };

/** Who signed it. System mail is signed by a PERSON — design Rev B §15 has the
 *  named sign-off as one of the things that distinguishes a notice about your
 *  membership from a mailing. Campaigns are signed by the Society, which is to
 *  say not signed at all. */
export type SignOff = { name: string; role?: string; closing?: string };

/** The Society's own sign-off, for a system email nobody in particular signs:
 *  the closing the Registration Officer's emails already use, then the
 *  Society's name. */
export const SOCIETY_SIGN_OFF: SignOff = { closing: "With best wishes,", name: `The ${ORG_NAME}` };

/** A call-out on a coloured ground, under the button: why the email matters
 *  beyond its errand. One short paragraph; `**bold**` as in the message. */
export type Callout = string;

/** A short list under its own heading, each item a bold lead-in and one
 *  line: "**The journal.** Every issue of the journal…". */
export type Highlights = { title: string; items: { lead: string; text: string }[] };

/** The status row: one sentence of fact at the top of a system email carrying
 *  bad news. `strong` is the fact itself; `rest` is what it means. Gold and a
 *  deadline, never a red header — a failed payment is not an emergency until the
 *  deadline passes, and a template that shouts on day one has nothing left. */
export type StatusRow = { strong: string; rest?: string };

type BaseInput = {
  heading: string;
  message: string;
  ctaLabel?: string;
  ctaUrl?: string;
  details?: DetailRow[];
  detailsFirst?: boolean;
  /** A form's answers, stacked under the message (see `answersHtml`). */
  answers?: DetailRow[];
  footerNote?: string;
  footerLinks?: FooterLinks;
  signOff?: SignOff;
  status?: StatusRow;
  callout?: Callout;
  /** The before-launch preview box, in green, above the call-out. */
  preview?: Callout;
  /** A short paragraph directly under the message (`bodyNote` in the catalogue). */
  bodyNote?: string;
  highlights?: Highlights;
};

// THE NOTICE, one shape in every hue (ds/patterns.html, Email): the hue's 100
// tint with a 3px rule in the hue down its left, and no hairline round it; its
// words are ink. The edge is what survives a client's inversion. `bgcolor` as well as the
// background, for Outlook for Windows, as on the button's cell.
const noticeHtml = (tint: string, edge: string, margin: string, cellStyle: string, inner: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:${margin};"><tr>` +
  `<td bgcolor="${tint}" style="background:${tint};border-left:3px solid ${edge};${cellStyle}">${inner}</td>` +
  `</tr></table>`;

const statusHtml = (s: StatusRow): string =>
  noticeHtml(
    COLORS.warnTint,
    COLORS.warnEdge,
    "0 0 20px",
    `padding:14px 18px;font-size:14.5px;line-height:1.6;color:${COLORS.ink};`,
    `<strong>${escapeHtml(s.strong)}</strong>${s.rest ? ` ${escapeHtml(s.rest)}` : ""}`,
  );

// "Yours," then a person. The divider above it is the artboard's — a sign-off
// that runs straight on from the last paragraph reads as part of the message.
const signOffHtml = (s: SignOff): string =>
  `<div style="margin:28px 0 0;padding-top:24px;border-top:1px solid ${COLORS.border};font-size:14.5px;line-height:1.6;color:${COLORS.subtle};">` +
  `<div>${escapeHtml(s.closing ?? "Yours,")}</div>` +
  `<div style="font-family:${FONT_SERIF};font-size:16.5px;color:${COLORS.ink};margin-top:2px;">${escapeHtml(s.name)}</div>` +
  (s.role ? `<div style="font-size:13px;">${escapeHtml(s.role)}</div>` : "") +
  `</div>`;

// THE PREVIEW BOX is the call-out's shape in the success hue, above it: sent
// only before launch (`previewNote` in lib/system-email-templates.ts).
const previewHtml = (c: Callout): string =>
  noticeHtml(
    COLORS.goodTint,
    COLORS.goodEdge,
    "24px 0 4px",
    `padding:18px 20px;font-size:15px;line-height:1.65;color:${COLORS.ink};overflow-wrap:anywhere;word-break:break-word;`,
    emphasis(escapeHtml(c.trim())).replace(/\n/g, "<br/>"),
  );

// THE CALL-OUT is the information notice (teal-100 with the teal edge), the
// same shape as the gold status row, so it survives a client's inversion the
// same way. It sits under the button: the errand first, then why it matters.
const calloutHtml = (c: Callout): string =>
  noticeHtml(
    COLORS.infoTint,
    COLORS.action,
    "24px 0 4px",
    // A long address (the welcome's type-it-in line) may break anywhere, or it
    // pushes a phone's mail app wider than the screen.
    `padding:18px 20px;font-size:15px;line-height:1.65;color:${COLORS.ink};overflow-wrap:anywhere;word-break:break-word;`,
    emphasis(escapeHtml(c.trim())).replace(/\n/g, "<br/>"),
  );

// A list of lead-ins, not bullets: each item opens with its name in bold, so
// a reader scanning down the left edge reads the names alone.
const highlightsHtml = (h: Highlights): string =>
  `<h2 style="margin:28px 0 12px;font-family:${FONT_SERIF};font-size:20px;font-weight:600;line-height:1.3;color:${COLORS.ink};">${escapeHtml(h.title)}</h2>` +
  h.items
    .map(
      (i, n) =>
        `<p style="margin:0 0 ${n < h.items.length - 1 ? 10 : 4}px;font-size:15.5px;line-height:1.6;color:${COLORS.muted};">` +
        `<strong style="font-weight:600;color:${COLORS.ink};">${escapeHtml(i.lead)}</strong> ${escapeHtml(i.text)}</p>`,
    )
    .join("");

function renderBrandedEmail(input: BaseInput): string {
  const cta = input.ctaLabel && input.ctaUrl ? buttonHtml(input.ctaLabel, input.ctaUrl) : "";
  const details = input.details?.length ? detailsHtml(input.details) : "";
  const status = input.status ? statusHtml(input.status) : "";
  const signOff = input.signOff ? signOffHtml(input.signOff) : "";
  const note = input.bodyNote ? messageToHtml(input.bodyNote) : "";
  // The answers go AFTER the button: they are the copy the reader keeps, and
  // the one thing to do belongs with the sentence that asks for it.
  const answers = input.answers?.length ? answersHtml(input.answers) : "";
  // After the errand: why it matters, then what else the reader has.
  const extras = `${input.preview ? previewHtml(input.preview) : ""}${input.callout ? calloutHtml(input.callout) : ""}${input.highlights?.items.length ? highlightsHtml(input.highlights) : ""}`;
  // FACTS THEN ACTION, which is the artboard's order: the reader checks the
  // figures and then decides. `detailsFirst` still hoists the panel above the
  // prose for the cases where the facts ARE the message (a receipt).
  const bodyHtml = input.detailsFirst
    ? `${headingHtml(input.heading)}${status}${details}${messageToHtml(input.message)}${note}${cta}${answers}${extras}${signOff}`
    : `${headingHtml(input.heading)}${status}${messageToHtml(input.message)}${note}${details}${cta}${answers}${extras}${signOff}`;
  return chromeFrame({ title: input.heading, bodyHtml, footerNote: input.footerNote, footerLinks: input.footerLinks });
}

/** Plain-text footer lines for the marketing links. */
function footerLinksText(links?: FooterLinks): string[] {
  const out: string[] = [];
  if (links?.unsubscribe) out.push(`Unsubscribe from ${links.unsubscribe.label}: ${links.unsubscribe.url}`);
  if (links?.preferencesUrl) out.push(`Manage email preferences: ${links.preferencesUrl}`);
  return out;
}

function renderText(input: BaseInput): string {
  const detailLines = input.details?.length ? input.details.map((r) => `${r.label}: ${r.value}`) : [];
  const parts = [input.heading, ""];
  if (input.status) parts.push(`${input.status.strong}${input.status.rest ? ` ${input.status.rest}` : ""}`, "");
  if (input.detailsFirst && detailLines.length) parts.push(...detailLines, "");
  parts.push(plainEmphasis(input.message.trim()));
  if (input.bodyNote) parts.push("", plainEmphasis(input.bodyNote.trim()));
  if (!input.detailsFirst && detailLines.length) parts.push("", ...detailLines);
  if (input.ctaLabel && input.ctaUrl) {
    parts.push("", `${input.ctaLabel}: ${input.ctaUrl}`);
  }
  // After the button, as in the HTML: the answers are the copy the reader
  // keeps, and the one thing to DO sits with the sentence that asks for it.
  // Label on its own line, then the answer: an answer can run to paragraphs,
  // so "Label: value" on one line would bury the next label.
  for (const a of input.answers ?? []) parts.push("", a.label, a.value);
  if (input.preview) parts.push("", plainEmphasis(input.preview.trim()));
  if (input.callout) parts.push("", plainEmphasis(input.callout.trim()));
  if (input.highlights?.items.length) parts.push("", input.highlights.title, "", ...input.highlights.items.map((i) => `- ${i.lead} ${i.text}`));
  if (input.footerNote) parts.push("", input.footerNote);
  const links = footerLinksText(input.footerLinks);
  if (links.length) parts.push("", ...links);
  // The sign-off closes the letter; without one, the Society's name does.
  const closing = input.signOff ? [input.signOff.closing ?? "Yours,", input.signOff.name, ...(input.signOff.role ? [input.signOff.role] : [])] : [`The ${ORG_NAME}`];
  parts.push("", ...closing, whyLineFor(input.footerLinks));
  return parts.join("\n");
}

/** `unsubscribeUrl`: the footer's unsubscribe link, when it has one, for the
 *  sender to repeat in the headers (services/ses.ts `listUnsubscribe`). */
export type RenderedEmail = { html: string; text: string; unsubscribeUrl?: string };
const unsubscribeUrlOf = (links: FooterLinks | undefined): { unsubscribeUrl?: string } => (links?.unsubscribe ? { unsubscribeUrl: links.unsubscribe.url } : {});
const render = (input: BaseInput): RenderedEmail => ({ html: renderBrandedEmail(input), text: renderText(input), ...unsubscribeUrlOf(input.footerLinks) });

/** A branded announcement / message — the plainest template ("just add a message"). */
export function noticeEmail(input: { heading: string; message: string; answers?: DetailRow[]; footerNote?: string; signOff?: SignOff; status?: StatusRow ; callout?: Callout; preview?: Callout; bodyNote?: string; highlights?: Highlights }): RenderedEmail {
  return render(input);
}

/** A message plus one prominent call-to-action button. */
export function actionEmail(input: { heading: string; message: string; ctaLabel: string; ctaUrl: string; answers?: DetailRow[]; footerNote?: string; signOff?: SignOff; status?: StatusRow ; callout?: Callout; preview?: Callout; bodyNote?: string; highlights?: Highlights }): RenderedEmail {
  return render(input);
}

/** A message plus a key/value details panel (receipts, booking/renewal confirmations).
 *  `footerLinks` adds the marketing footer (category unsubscribe + manage prefs) —
 *  set it for marketing mail (e.g. event reminders), leave it off for transactional. */
export function detailsEmail(input: { heading: string; message: string; details: DetailRow[]; detailsFirst?: boolean; answers?: DetailRow[]; ctaLabel?: string; ctaUrl?: string; footerNote?: string; footerLinks?: FooterLinks; signOff?: SignOff; status?: StatusRow ; callout?: Callout; preview?: Callout; bodyNote?: string; highlights?: Highlights }): RenderedEmail {
  return render(input);
}

/**
 * A RELAYED MESSAGE: somebody's own words passed on to the people they wrote
 * to (a listed therapist, an event's organisers, the office), with the sender
 * as reply-to. Who wrote is the facts panel, what they wrote is set as a
 * form's answer is, and `note` (how to answer) closes it.
 *
 * 🛑 EVERY WORD THE SENDER TYPED IS ESCAPED, as in every other template here:
 * the name and the message are a stranger's, and raw they would reach the
 * inbox as the stranger's markup, a link dressed in the Society's frame.
 */
export function relayEmail(input: { heading: string; facts: DetailRow[]; message: string; note: string }): RenderedEmail {
  const said: DetailRow = { label: "Message", value: input.message.trim() };
  const bodyHtml = `${headingHtml(input.heading)}${detailsHtml(input.facts)}${answersHtml([said])}${messageToHtml(input.note)}`;
  const text = [
    input.heading,
    "",
    ...input.facts.map((r) => `${r.label}: ${r.value}`),
    "",
    said.label,
    said.value,
    "",
    input.note,
    "",
    `The ${ORG_NAME}`,
    whyLineFor(undefined),
  ].join("\n");
  return { html: chromeFrame({ title: input.heading, bodyHtml }), text };
}

// ── Campaign designs (marketing) ───────────────────────────────────────────
// Every campaign is built from blocks (text / heading / image / button / divider)
// inside the locked frame — there's no separate "design" to pick.

// A campaign body is a list of blocks. Kept small and email-safe.
export type EmailBlock =
  | { type: "text"; text: string }
  | { type: "heading"; text: string }
  | { type: "image"; url: string; alt?: string; caption?: string; href?: string }
  // No `imageSide`. Design Rev B §15: image + text is ALWAYS stacked, image
  // first, full-bleed. "A phone would unstack it anyway, and offering staff a
  // choice that does not survive is worse than not offering it."
  | { type: "imageText"; url: string; alt?: string; text: string }
  | { type: "callout"; text: string }
  | { type: "button"; label: string; url: string }
  | { type: "divider" };

/** Validate/coerce untrusted JSON into a clean EmailBlock[] (drops unknown shapes). */
// 🛑 A LINK STAFF TYPE IS KEPT ONLY WITH A SCHEME AN INBOX MAY FOLLOW: http(s)
// or mailto for a button or an image's link, http(s) for an image itself
// (uploads come back absolute: services/campaigns.ts). Anything else, a
// `javascript:` above all, is stored as "", which draws no button and no link.
// The body text's own links are held to the same schemes by `inlineText`.
const linkUrl = (u: string): string => (/^(https?:\/\/|mailto:)/i.test(u.trim()) ? u : "");
const imageUrl = (u: string): string => (/^https?:\/\//i.test(u.trim()) ? u : "");

export function parseBlocks(value: unknown): EmailBlock[] {
  if (!Array.isArray(value)) return [];
  const out: EmailBlock[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    const str = (k: string): string => (typeof b[k] === "string" ? (b[k] as string) : "");
    switch (b.type) {
      case "text":
        out.push({ type: "text", text: str("text") });
        break;
      case "heading":
        out.push({ type: "heading", text: str("text") });
        break;
      case "image":
        out.push({ type: "image", url: imageUrl(str("url")), alt: str("alt") || undefined, caption: str("caption") || undefined, href: linkUrl(str("href")) || undefined });
        break;
      case "imageText":
        // `imageSide` on stored blocks is read and discarded: older campaigns
        // carry it, and nothing reads it.
        out.push({ type: "imageText", url: imageUrl(str("url")), alt: str("alt") || undefined, text: str("text") });
        break;
      case "callout":
        out.push({ type: "callout", text: str("text") });
        break;
      case "button":
        out.push({ type: "button", label: str("label"), url: linkUrl(str("url")) });
        break;
      case "divider":
        out.push({ type: "divider" });
        break;
    }
  }
  return out;
}

// Append a campaign-ref (?cref=<campaignId>) to an outbound http(s) link so a
// booking made after the click can be attributed back to the campaign (the
// booking endpoint reads ?cref → recordConversion). Only http/https links are
// decorated (mailto/tel left alone); an existing query string and #hash are
// preserved. No-op without a cref (preview/test renders, transactional emails).
export function withCref(url: string, cref?: string): string {
  if (!cref || !/^https?:\/\//i.test(url)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}cref=${encodeURIComponent(cref)}${hash}`;
}

// Body text is escaped, then a CONSTRAINED markdown-link pass turns [text](url)
// into a styled link (http/https/mailto only) — deliberately the only inline
// formatting staff get. No bold, no raw HTML: the frame keeps every email
// on-brand and hard to mangle. Newlines become <br/>. With a `cref`, outbound
// http(s) links carry the campaign ref for conversion attribution.
export function inlineText(raw: string, cref?: string): string {
  return escapeHtml(raw)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_m, label, url) => `<a href="${withCref(url, cref)}" style="color:${COLORS.action};text-decoration:underline;">${label}</a>`)
    .replace(/\n/g, "<br/>");
}

// Campaign blocks own their horizontal padding, because two of them don't have
// any: image and image+text run FULL-BLEED to the column edge (design Rev B
// §15). The frame is rendered with `bleed: true` for campaigns so this works.
// `pad`, as the masthead and footer carry, so a phone narrows all three alike.
const PAD = (inner: string): string => `<div class="pad" style="padding:0 32px;">${inner}</div>`;
/** The first thing in a bleed body needs the top padding the frame no longer gives. */
const PAD_TOP = (inner: string): string => `<div class="pad" style="padding:32px 32px 0;">${inner}</div>`;
/** A hairline inset to the text measure: the rule is the inner div, so `pad` insets it too. */
const RULE = (margin: string): string => PAD(`<div style="margin:${margin};border-top:1px solid ${COLORS.border};"></div>`);

function blockHtml(b: EmailBlock, cref?: string): string {
  switch (b.type) {
    case "heading":
      // "Preceded by a hairline, never by whitespace alone."
      return RULE("28px 0 18px") +
        PAD(`<h2 style="margin:0 0 10px;font-family:${FONT_SERIF};font-size:20px;font-weight:600;line-height:1.3;color:${COLORS.ink};">${escapeHtml(b.text)}</h2>`);
    case "text":
      return PAD(`<p style="margin:0 0 16px;color:${COLORS.muted};font-size:16px;line-height:1.65;">${inlineText(b.text, cref)}</p>`);
    case "image": {
      // Full-bleed: 600 wide, no radius, no inset. A rounded, inset picture
      // reads as a card, and the design has no cards in email.
      const img = `<img src="${escapeHtml(b.url)}" alt="${escapeHtml(b.alt ?? "")}" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;"/>`;
      const linked = b.href ? `<a href="${escapeHtml(withCref(b.href, cref))}">${img}</a>` : img;
      const caption = b.caption ? PAD(`<p style="margin:8px 0 0;font-family:${FONT_SANS};font-size:12.5px;color:${COLORS.subtle};">${escapeHtml(b.caption)}</p>`) : "";
      return `<div style="margin:0 0 18px;">${linked}${caption}</div>`;
    }
    case "imageText": {
      // ALWAYS STACKED, image first, full-bleed. There is no side-by-side
      // variant: a phone unstacks it anyway, so a two-column choice is one that
      // most readers never see and staff can't predict.
      const img = `<img src="${escapeHtml(b.url)}" alt="${escapeHtml(b.alt ?? "")}" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;"/>`;
      const text = PAD(`<div style="padding-top:18px;font-size:16px;line-height:1.65;color:${COLORS.muted};">${inlineText(b.text, cref)}</div>`);
      return `<div style="margin:0 0 18px;">${img}${text}</div>`;
    }
    case "callout":
      // The notice in teal, the website's callout. ONE PER MESSAGE: it is the
      // accent, so a second one spends it.
      return PAD(noticeHtml(
        COLORS.infoTint,
        COLORS.action,
        "0 0 18px",
        "padding:20px 22px;",
        `<div style="font-size:15px;line-height:1.6;color:${COLORS.muted};">${inlineText(b.text, cref)}</div>`,
      ));
    case "button":
      return b.label && b.url ? PAD(buttonHtml(b.label, withCref(b.url, cref))) : "";
    case "divider":
      // A rule, inset to the text measure. Not a card, not a shadow — a hairline
      // is the only divider that survives every client and both grounds.
      return RULE("28px 0");
  }
}

/** Plain-text fallback for a single block. */
function blockText(b: EmailBlock, cref?: string): string {
  switch (b.type) {
    case "heading":
    case "text":
    case "callout":
      return b.text;
    case "imageText":
      return b.text;
    case "image":
      return b.caption ? `[Image: ${b.caption}]` : "[Image]";
    case "button":
      return b.label && b.url ? `${b.label}: ${withCref(b.url, cref)}` : "";
    case "divider":
      return "—";
  }
}

/** The readable message body (no subject/footer) — for logs and the admin record. */
export function campaignBodyText(blocks: EmailBlock[]): string {
  return blocks.map((b) => blockText(b)).filter(Boolean).join("\n\n");
}

export type CampaignRenderInput = {
  subject: string;
  blocks?: EmailBlock[];
  footerLinks?: FooterLinks;
  viewUrl?: string;
  /** Campaign id → appended as ?cref to content links for conversion attribution.
   *  Set on the real send (drainCampaign); omitted for preview/test renders. */
  cref?: string;
};

/** Render a campaign, built from its blocks, inside the locked frame. */
export function renderCampaign(input: CampaignRenderInput): RenderedEmail {
  const blocks = input.blocks ?? [];
  // PAD the title: the campaign frame is rendered with `bleed`, so nothing gets
  // horizontal padding unless it asks. Only the image blocks want the column
  // edge.
  const body = `${PAD_TOP(headingHtml(input.subject))}${blocks.map((b) => blockHtml(b, input.cref)).join("")}`;
  const textBody = blocks.map((b) => blockText(b, input.cref)).filter(Boolean).join("\n\n");
  // `bleed`: campaign blocks own their padding, so image blocks can run to the
  // column edge as the design requires. Transactional mail keeps the padded cell.
  const html = chromeFrame({ title: input.subject, bodyHtml: body, footerLinks: input.footerLinks, viewUrl: input.viewUrl, bleed: true });
  const textParts = [input.subject, "", textBody, "", `The ${ORG_NAME}`, ...footerLinksText(input.footerLinks)];
  return { html, text: textParts.join("\n"), ...unsubscribeUrlOf(input.footerLinks) };
}
