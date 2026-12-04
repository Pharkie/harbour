/**
 * Links that carry a credential must never be click-tracked.
 *
 * The SES configuration set rewrites every link in an HTML part to an
 * `awstrack.me` redirect, which would put a sign-in or password token through
 * AWS's redirector and its logs, and would make a button that the email says
 * "goes to an address ending" in the Society's own domain go somewhere else.
 * SES skips a link whose `<a>` carries `ses:no-track`.
 *
 * One home: `sendSes` runs `markCredentialLinksUntracked` on the final HTML, so
 * every caller is covered and no template has to remember. A new token path
 * goes in the list below.
 */

/** Path prefixes whose next segment is a single-use token. */
export const CREDENTIAL_LINK_PATHS = [
  "/welcome/",
  "/reset-password/",
  "/verify-email/",
  "/confirm-email/",
  "/confirm-supervision/",
  "/proposals/claim/",
  "/subscribe/",
] as const;

const A_TAG = /<a\s[^>]*>/gi;
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

function carriesCredential(href: string): boolean {
  let path: string;
  try {
    path = new URL(href.replaceAll("&amp;", "&"), "https://x.invalid").pathname;
  } catch {
    return false;
  }
  return CREDENTIAL_LINK_PATHS.some((p) => path.startsWith(p) && path.length > p.length);
}

export function markCredentialLinksUntracked(html: string): string {
  return html.replace(A_TAG, (tag) => {
    if (/\sses:no-track\b/i.test(tag)) return tag;
    const m = HREF.exec(tag);
    const href = m?.[1] ?? m?.[2];
    if (!href || !carriesCredential(href)) return tag;
    return `${tag.slice(0, -1)} ses:no-track>`;
  });
}
