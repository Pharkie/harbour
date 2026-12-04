// The other sites a piece of HTML links to and loads pictures from, by host
// name: what a publish hold shows its owner (services/api-key-targets.ts), so
// a draft an agent wrote cannot send visitors, or their browsers, somewhere
// unseen. Client-safe: pure functions.

// 🛑 EVERY ADDRESS IS PARSED AS A BROWSER WOULD, against Harbour's own
// address (`new URL(value, base)`), never matched on its spelling:
// `http:evil.example`, `https:\\evil.example` and `https:/\evil.example` are
// all evil.example to a browser on an https page.

const TAG = /<[a-z][^>]*>/gi;
const ATTR = /\s(href|src|data-href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const ANY_URL = /https?:[^\s"'<>]+/gi;
/** The characters a host name cannot hold that a linker stops at. */
const CUT = /[[\]|^%{}`]/;
const NAMED: Record<string, string> = { amp: "&", colon: ":", sol: "/", bsol: "\\", period: ".", tab: "\t", newline: "\n", quot: '"', apos: "'", lt: "<", gt: ">" };

/** An attribute's value as the browser reads it: character references decoded. */
function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return NAMED[ref.toLowerCase()] ?? whole;
  });
}

function hostOf(value: string, base: string): string | null {
  try {
    const u = new URL(decode(value).trim(), base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() || null : null;
  } catch {
    return null;
  }
}

/** The hosts `html` links to, and those its pictures come from, other than
 *  Harbour's own (`base`, its address), each once in the order first seen.
 *  Plain text counts too: a bare address in an event's description is linked
 *  when it is shown. */
export function outboundHosts(html: string, base: string): { links: string[]; pictures: string[] } {
  const own = hostOf(base, base);
  const pictures = new Set<string>();
  const links = new Set<string>();
  for (const [tag] of html.matchAll(TAG)) {
    const img = /^<img\b/i.test(tag);
    for (const m of tag.matchAll(ATTR)) {
      const h = hostOf(m[2] ?? m[3] ?? m[4] ?? "", base);
      if (!h || h === own) continue;
      (img && m[1]!.toLowerCase() === "src" ? pictures : links).add(h);
    }
  }
  for (const [url] of html.replace(TAG, " ").matchAll(ANY_URL)) {
    // A linker (a mail client's, a browser's) draws a bare address as a link
    // up to the first character a host can't hold (`https://site.example[1]`,
    // a footnote marker), so the run is read cut there first; whole when that
    // leaves no address, as with an IPv6 host in brackets.
    const h = hostOf(url.split(CUT)[0]!, base) ?? hostOf(url, base);
    if (h && h !== own) links.add(h);
  }
  return { links: [...links], pictures: [...pictures] };
}

/** "Links to bit.ly and example.com. Pictures from tracker.example", or null
 *  when the HTML reaches no other site. At most five hosts each are named (an event; a page publish names only the sites it adds, all of them: services/agent-changes.ts `addedSites`). */
export function outboundHostsFact(html: string, base: string): string | null {
  const { links, pictures } = outboundHosts(html, base);
  const list = (hosts: string[]) => {
    const shown = hosts.slice(0, 5);
    const rest = hosts.length - shown.length;
    const all = rest > 0 ? [...shown, `${rest} more`] : shown;
    return all.length === 1 ? all[0]! : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
  };
  const parts = [links.length > 0 ? `Links to ${list(links)}` : null, pictures.length > 0 ? `Pictures from ${list(pictures)}` : null].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(". ") : null;
}
