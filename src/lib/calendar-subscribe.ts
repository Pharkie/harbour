// Subscribing to the events feed, as opposed to downloading it.
//
// A .ics download imports a SNAPSHOT: the events that existed the day you
// clicked, never updated again, and on a phone it usually just lands in
// Downloads. Subscribing points the calendar at the URL and it re-reads it.
// That's the whole difference, and it's the reason these links exist.
//
// All three destinations are plain URLs — no API, no key, no account linkage.
// Pure string building, so the exact shapes are pinned in unit tests; what a
// test CANNOT tell us is whether the vendor still honours them, which is why
// each needs trying on a real account before anyone claims it works.

/** The absolute https URL of a feed, e.g. "https://…/events.ics". */
export function feedUrl(origin: string, path: string): string {
  return new URL(path, origin).toString();
}

/**
 * The same feed as `webcal://`. Apple's Calendar, iOS and several desktop
 * clients register this scheme, so the OS hands the URL straight to the calendar
 * and offers to subscribe (with a refresh interval) rather than downloading it.
 */
export function webcalUrl(origin: string, path: string): string {
  return feedUrl(origin, path).replace(/^https?:/, "webcal:");
}

/**
 * Google Calendar's "add by URL" screen. `cid` is the feed, and Google wants the
 * webcal:// form — it recognises the scheme and pre-fills the add-calendar
 * confirmation rather than trying to render the file.
 */
export function googleSubscribeUrl(origin: string, path: string): string {
  return `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcalUrl(origin, path))}`;
}

/**
 * Outlook on the web. Two hosts, and which one a person needs depends on their
 * account, not on anything we know: `outlook.live.com` for personal accounts,
 * `outlook.office.com` for work/school ones. A single link would silently fail
 * for half of them, so both are offered.
 */
export function outlookSubscribeUrl(origin: string, path: string, name: string, opts: { work?: boolean } = {}): string {
  const host = opts.work ? "outlook.office.com" : "outlook.live.com";
  return `https://${host}/calendar/0/addfromweb?url=${encodeURIComponent(feedUrl(origin, path))}&name=${encodeURIComponent(name)}`;
}

export type SubscribeLink = { label: string; href: string };

/** Every destination for one feed, in the order they're offered. */
export function subscribeLinks(origin: string, path: string, name: string): SubscribeLink[] {
  return [
    { label: "Google Calendar", href: googleSubscribeUrl(origin, path) },
    { label: "Apple Calendar", href: webcalUrl(origin, path) },
    { label: "Outlook", href: outlookSubscribeUrl(origin, path, name) },
    { label: "Outlook (work or school)", href: outlookSubscribeUrl(origin, path, name, { work: true }) },
  ];
}
