
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleAuthors, journalArticles, journalAuthors, journalIssues, members, memberships, membershipTiers, sitePages, systemEmailOverrides } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { sanitizePageHtml } from "../lib/html-sanitize.js";
import { countOf, fullDate, joinAnd, londonDayKey, londonLocalToUtc } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { issueName } from "../lib/issue-name.js";
import { nameOf } from "../lib/member-name.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import { outboundHosts } from "../lib/outbound-hosts.js";
import { hasUnpublishedChanges, parsePageContent, type SitePageContent } from "../lib/site-blocks.js";
import { isFieldPage } from "../lib/site-fields.js";
import { changedRanges } from "../lib/text-spans.js";
import { editableEmailDef } from "../lib/system-email-templates.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { isJournalPage } from "../lib/site-routes.js";

// PHASE B OF THE AGENT TOOLS: changes to live content and
// memberships that a key PREPARES and its owner ALLOWS. Each tool here has:
//
//   assert…   the service's own gate, then everything that would refuse the
//             change, run before the hold (services/api-key-guard.ts
//             `PRE_HOLD_CHECKS`) and again when it runs, so the owner is asked
//             only about a change that would go through;
//   …Subject  what the owner reads on their account page, from Harbour's own
//             records: before and after, and who or how many it reaches, with
//             a SNAPSHOT of the state it was asked about, checked again when
//             the same call comes back, so a change in between voids the yes
//             (services/api-key-targets.ts `holdSubject`);
//   the change itself, a thin call to the service the screen uses, as the
//             key's actor: the lower of the key's permissions and the owner's
//             role decides, and the service audits it "via key".
//
// 🛑 THE OWNER ALLOWS EXACTLY WHAT THEY SEE. A change is shown whole, or it
// is refused before the hold: a changed span longer than `QUOTED` is refused
// (`assertShown`; a page's or an event's words place by place,
// `assertSpansShown`), and so is a system email's wording that adds a link.
//
// 🛑 THE KEY'S WORDS ARE QUOTED AS ITS OWN, CLEANED, AND ONLY TO THE OWNER. A
// new heading, body, name or email wording is the agent's text: the owner's
// line says "the key's" and quotes it through `keyWords`, so it cannot close
// Harbour's quotes, hide characters or draw a link; the owner's alert
// carries `alertFacts`, Harbour's own facts with none of the key's words; the
// tool's answer marks it untrusted (services/mcp.ts).

/** How much of a long text a hold quotes either side of what changes. */
const AROUND = 40;
/** The most of one side of a change a hold quotes, and so the most a key may change at once. */
export const QUOTED = 400;

/** Every quotation mark, and every character drawn like one: the initial and
 *  final punctuation classes (“ ” ‘ ’ « » ‹ ›), the low and CJK quotes, and the
 *  modifier letters, dingbats and primes that look like a closing ”, and the
 *  combining double acute that draws one over the letter before it. */
const QUOTE_LIKE = /["'\p{Pi}\p{Pf}„‚〝〞〟＂＇″‴‶‷ˮʺ˝˶ʹʻʼ〃״׳⹂❛❜❝❞❮❯🙶🙷🙸]|\u030B/gu;

/** A character a reader cannot see: a direction mark or override, a
 *  zero-width space or joiner, a soft hyphen, a control, a Hangul filler, a
 *  variation selector (which can carry a hidden message, the supplementary
 *  ones above all), the combining grapheme joiner and the Braille blank. */
// The combining ones stand outside a character class, where a pattern would
// read each as joined to the character before it.
const INVISIBLE = /[\p{Cf}\p{Cc}\u115F\u1160\u2800\u3164\uFFA0]|\u034F|\p{Variation_Selector}/gu;

/**
 * The key's words as a hold quotes them: on one line, with no character the
 * reader cannot see (a key's new words may not hold one: `assertVisible`), no
 * quotation mark or lookalike of one that could close Harbour's “…”, and every
 * `://` broken, so no address in them is drawn as a link.
 */
export function keyWords(s: string): string {
  return s
    .replace(/[\r\n\u2028\u2029\t\v\f]+/g, " ")
    .replace(INVISIBLE, "")
    .replace(QUOTE_LIKE, "'")
    .replace(/:\/\//g, ": //")
    .replace(/ {2,}/g, " ");
}

/** U+FE0F straight after an emoji (and its skin tone), and U+200D between two. */
const EMOJI_GLUE = /(?<=\p{Extended_Pictographic}\p{Emoji_Modifier}?)\uFE0F|(?<=\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?)\u200D(?=\p{Extended_Pictographic})/gu;

/** Refuse, before the hold, a key's new words that hold a character the owner
 *  cannot see: text reordered or hidden for whoever reads it later would be
 *  stored as the owner never read it. Counted against what the field holds
 *  already, so a page that has one is not refused for it. */
export function assertVisible(field: string, before: string, after: string): void {
  const counts = (s: string) => {
    const m = new Map<string, number>();
    // A line break or tab is wording, not a hidden character; nor is the
    // emoji presentation selector after an emoji (❤️), or a joiner between
    // two (👩‍💻), which draw one picture.
    for (const [ch] of s.replace(/[\n\r\t]/g, "").replace(EMOJI_GLUE, "").matchAll(INVISIBLE)) m.set(ch, (m.get(ch) ?? 0) + 1);
    return m;
  };
  const had = counts(before);
  for (const [ch, n] of counts(after)) {
    if (n > (had.get(ch) ?? 0)) throw new ServiceError("invalid", `The ${field} has a hidden character, such as a direction mark or a zero-width space. Remove it.`);
  }
}

const clip = (s: string): string => (s.length > QUOTED ? `${s.slice(0, QUOTED)}…` : s);

/** The part of a field a hold quotes for this change: all of what is set or
 *  cleared, or the changed span with a little either side. */
function shownPart(before: string, after: string): { before: string; after: string } {
  if (!before.trim()) return { before: "", after };
  if (!after.trim()) return { before, after: "" };
  return changedPart(before, after);
}

/** Text as a change to it is measured: line breaks as "\n" and no space at
 *  the end of a line, so an agent that copies stored "\r\n" back as "\n"
 *  changes only the words it meant to. */
export const asCompared = (s: string): string => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "");

/** A few words from `i` in `s`, from the start of the word `i` falls in. */
function wordsFrom(s: string, i: number): string {
  let from = i;
  while (from > 0 && !/\s/.test(s[from - 1]!)) from--;
  const words = s.slice(from, from + 60);
  return marked(keyWords(from + 60 < s.length ? `${words}…` : words).trim());
}

/** The key's or a page's words inside a refusal, marked as the dry run marks
 *  them (services/mcp-shared.ts `untrusted`), so the agent reads them as data. */
const marked = (s: string): string => JSON.stringify({ untrusted_member_text: s });

/** The refusal for a change too long to show its owner: where it begins, in
 *  the stored words and the key's. */
export function tooMuchChange(field: string, before: string, after: string, elsewhere: string): ServiceError {
  const [b, a] = [asCompared(before), asCompared(after)];
  let start = 0;
  while (start < b.length && start < a.length && b[start] === a[start]) start++;
  const where = b.trim() && a.trim() ? ` It differs from ${wordsFrom(b, start)}, which would read ${wordsFrom(a, start)}.` : "";
  return new ServiceError("invalid", `That changes too much of the ${field} to show its owner in full.${where} Change at most ${QUOTED} characters in one place per call, or ${elsewhere}.`);
}

/** Refuse, before the hold, a change to `field` too long to show its owner in full. */
export function assertShown(field: string, before: string, after: string, elsewhere: string): void {
  const part = shownPart(before, after);
  if (part.before.length > QUOTED || part.after.length > QUOTED) throw tooMuchChange(field, before, after, elsewhere);
}

/**
 * The part of `before` that `after` replaces, with a little either side: the
 * owner reads what changes in a long text, not the whole of it twice.
 */
export function changedPart(rawBefore: string, rawAfter: string): { before: string; after: string } {
  const [before, after] = [asCompared(rawBefore), asCompared(rawAfter)];
  if (before.length <= AROUND * 2 && after.length <= AROUND * 2) return { before, after };
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const from = Math.max(0, start - AROUND);
  const cut = (s: string) => {
    const to = Math.min(s.length, s.length - end + AROUND);
    return `${from > 0 ? "…" : ""}${s.slice(from, to)}${to < s.length ? "…" : ""}`;
  };
  return { before: cut(before), after: cut(after) };
}

// ── Several places in one change ─────────────────────────────────────────────
//
// 🛑 A CHANGE IN SEVERAL PLACES IS ONE APPROVAL: four one-word
// link fixes down a page are four short Before and After pairs, not one
// rewrite measured from the first difference to the last. Places closer than
// `SPAN_GAP` are one place; each is shown whole, so each stays within
// `QUOTED`, and one change makes at most `MAX_SPANS` of them and `MAX_CHANGED`
// characters in all.

/** Changes closer than this many characters are one place. */
export const SPAN_GAP = 40;
/** The most places one change may make. */
export const MAX_SPANS = 10;
/** The most characters one change may change, across its places. */
export const MAX_CHANGED = 2000;
/** About how much of the words either side of a place the owner reads. */
const CONTEXT = 30;

/** One place a text changes: a few words either side, then what it says and what it would say. */
export type TextSpan = { pre: string; before: string; after: string; post: string };
/** A field of a change, by name, with what it says now and what it would say. */
export type TextChange = { field: string; before: string; after: string };

function contextBefore(s: string, i: number): string {
  if (i <= CONTEXT) return s.slice(0, i);
  const from = s.indexOf(" ", i - CONTEXT);
  return `…${s.slice(from < 0 || from >= i ? i - CONTEXT : from + 1, i)}`;
}

function contextAfter(s: string, i: number): string {
  if (s.length - i <= CONTEXT) return s.slice(i);
  const to = s.lastIndexOf(" ", i + CONTEXT);
  return `${s.slice(i, to <= i ? i + CONTEXT : to)}…`;
}

/** The places `before` and `after` differ, as compared (`asCompared`), with a few words either side. */
export function textSpans(rawBefore: string, rawAfter: string): TextSpan[] {
  const [before, after] = [asCompared(rawBefore), asCompared(rawAfter)];
  return changedRanges(before, after, SPAN_GAP).map((r) => ({
    pre: contextBefore(before, r.bFrom),
    before: before.slice(r.bFrom, r.bTo),
    after: after.slice(r.aFrom, r.aTo),
    post: contextAfter(before, r.bTo),
  }));
}

const spanSize = (s: TextSpan): number => Math.max(s.before.length, s.after.length);

/**
 * Refuse, before the hold, a change its owner could not read place by place:
 * a place longer than `QUOTED`, more than `MAX_SPANS` places, or more than
 * `MAX_CHANGED` characters in all, saying which and where. `what` names the
 * record ("page"); `elsewhere` is the sentence naming what to do instead.
 */
export function assertSpansShown(what: string, changes: TextChange[], elsewhere: string): void {
  const all = changes.flatMap((c) => textSpans(c.before, c.after).map((s) => ({ field: c.field, s })));
  for (const { field, s } of all) {
    if (spanSize(s) > QUOTED) {
      const size = spanSize(s).toLocaleString("en-GB");
      const at = keyWords(`${s.pre}${s.post}`).trim();
      const where =
        s.before.trim() && s.after.trim()
          ? ` It differs from ${wordsFrom(s.before, 0)}, which would read ${wordsFrom(s.after, 0)}, for ${size} characters.`
          : ` It ${s.after.trim() ? "adds" : "removes"} ${size} characters at ${marked(at.length > 120 ? `${at.slice(0, 120)}…` : at)}, starting ${wordsFrom(s.after.trim() ? s.after : s.before, 0)}.`;
      throw new ServiceError("invalid", `That changes too much of the ${field} in one place to show its owner in full.${where} One place may change at most ${QUOTED} characters, counting the words it touches. ${elsewhere}.`);
    }
  }
  if (all.length > MAX_SPANS) {
    const nth = all[MAX_SPANS]!;
    const at = keyWords(`${nth.s.pre}${nth.s.before || nth.s.after}${nth.s.post}`).trim();
    throw new ServiceError("invalid", `That changes the ${what} in ${all.length} places, and one change may make at most ${MAX_SPANS}. The ${MAX_SPANS + 1}th is in the ${nth.field}, at ${marked(at.length > 120 ? `${at.slice(0, 120)}…` : at)}. ${elsewhere}.`);
  }
  const total = all.reduce((n, { s }) => n + spanSize(s), 0);
  if (total > MAX_CHANGED) {
    throw new ServiceError("invalid", `That changes ${total.toLocaleString("en-GB")} characters of the ${what}, and one change may change at most ${MAX_CHANGED.toLocaleString("en-GB")}. ${elsewhere}.`);
  }
}

/** One place a change of words differs: a few words either side (`pre`,
 *  `post`), what it says now and what it would say; `place` is "1 of 4", or
 *  null for a change in one place; `unseen` names a change `keyWords` draws
 *  alike, character by character. */
export type ChangeSpan = { field: string; place: string | null; pre: string; before: string; after: string; post: string; unseen?: string };

/** How a place that changes only characters `keyWords` draws alike is told. */
export const UNSEEN_LINE = "only look-alike characters change";

const codePoints = (s: string): string => (s ? [...s].map((ch) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ") : "nothing");

const NUMBERS = ["", "a", "two", "three", "four", "five"];

/** A character the owner reads by name: a space, line break, tab or hidden
 *  character. Null for one that draws. */
const charName = (ch: string): string | null =>
  /[\n\r\u2028\u2029\v\f]/.test(ch) ? "line break" : ch === "\t" ? "tab" : ch === " " ? "space" : new RegExp(INVISIBLE.source, "u").test(ch) ? "invisible character" : null;

/** Characters as the owner reads them: what draws, as itself; a space, line
 *  break, tab or hidden character by name, "two line breaks". */
function plainChars(s: string): string {
  const runs: string[] = [];
  const chars = [...s];
  for (let i = 0; i < chars.length; ) {
    const named = charName(chars[i]!);
    let j = i + 1;
    if (named) {
      while (j < chars.length && chars[j] === chars[i]) j++;
      const n = j - i;
      runs.push(n === 1 ? `${/^[aeiou]/.test(named) ? "an" : "a"} ${named}` : `${NUMBERS[n] ?? n.toLocaleString("en-GB")} ${named}s`);
    } else {
      while (j < chars.length && !charName(chars[j]!)) j++;
      runs.push(chars.slice(i, j).join(""));
    }
    i = j;
  }
  return runs.join(" and ");
}

/**
 * 🛑 THE OWNER SEES EVERY CHANGE. `keyWords` folds every quote mark to ', line
 * breaks to a space, drops hidden characters and breaks "://", so a place that
 * changes only those draws the same Before and After. Such a place is named
 * character by character: `plain` for the card (`" to “`, "a line break to a
 * space", "an invisible character removed"), `said` for the facts line the
 * audit keeps, with the code points after it. Null when the folded words
 * already differ, or nothing does.
 */
export function unseenChange(before: string, after: string): { plain: string; said: string } | null {
  if (before === after || keyWords(before) !== keyWords(after)) return null;
  const ranges = changedRanges(before, after, 0);
  const more = ranges.length > 5 ? `, and ${ranges.length - 5} more` : "";
  const pairs = ranges.slice(0, 5).map((r) => [before.slice(r.bFrom, r.bTo), after.slice(r.aFrom, r.aTo)] as const);
  const plain = pairs.map(([b, a]) => (!b ? `${plainChars(a)} added` : !a ? `${plainChars(b)} removed` : `${plainChars(b)} to ${plainChars(a)}`)).join(", ") + more;
  const codes = pairs.map(([b, a]) => `${codePoints(b)} to ${codePoints(a)}`).join(", ") + more;
  return { plain, said: `${plain} (${codes})` };
}

/**
 * What the owner reads of a change's words: a line for each place, "1 of 4:
 * changes the body from “…” to the key's “…”" (one place alone is not
 * numbered), and each place as a Before and After pair for the card. All of a
 * field set or cleared is one place.
 */
export function textChangeShown(changes: TextChange[]): { lines: string[]; spans: ChangeSpan[] } {
  const all = changes.flatMap((c) => {
    if (!asCompared(c.before).trim()) return [{ c, s: { pre: "", before: "", after: asCompared(c.after), post: "" } }];
    if (!asCompared(c.after).trim()) return [{ c, s: { pre: "", before: asCompared(c.before), after: "", post: "" } }];
    return textSpans(c.before, c.after).map((s) => ({ c, s }));
  });
  const lines: string[] = [];
  const spans: ChangeSpan[] = [];
  all.forEach(({ c, s }, i) => {
    const place = all.length > 1 ? `${i + 1} of ${all.length}` : null;
    // The line is what the audit row keeps: a place whose words around it
    // would cut it at `QUOTED` is quoted alone, whole.
    const fits = Math.max(s.pre.length + s.before.length, s.pre.length + s.after.length) + s.post.length <= QUOTED;
    const was = keyWords(clip(fits ? `${s.pre}${s.before}${s.post}` : s.before));
    const now = keyWords(clip(fits ? `${s.pre}${s.after}${s.post}` : s.after));
    const unseen = unseenChange(s.before, s.after);
    const line = !asCompared(c.before).trim() ? `Sets the ${c.field} to the key's “${now}”` : !asCompared(c.after).trim() ? `Clears the ${c.field} (“${was}”)` : `Changes the ${c.field} from “${was}” to the key's “${now}”`;
    const said = unseen ? `${line} (${UNSEEN_LINE}: ${unseen.said})` : line;
    lines.push(place ? `${place}: ${said.charAt(0).toLowerCase()}${said.slice(1)}` : said);
    spans.push({ field: c.field, place, pre: keyWords(s.pre), before: keyWords(clip(s.before)), after: keyWords(clip(s.after)), post: keyWords(s.post), ...(unseen ? { unseen: unseen.plain } : {}) });
  });
  return { lines, spans };
}

// ── A live website page's words ──────────────────────────────────────────────

export const LIVE_PAGE_FIELDS = ["title", "heading", "description", "body"] as const;
export type LivePageWords = Partial<Record<(typeof LIVE_PAGE_FIELDS)[number], string>>;
const FIELD_NAME: Record<(typeof LIVE_PAGE_FIELDS)[number], string> = {
  title: "browser title",
  heading: "heading",
  description: "search description",
  body: "body",
};

/** A page's editor in Harbour: the journal's own pages are edited under Journal. */
export const pageInHarbour = (id: string, slug?: string): string => `${baseUrl()}/admin/${slug && isJournalPage(slug) ? "journal" : "website"}/pages/${id}`;
const NO_PAGE = "That page no longer exists";

/** The words a call asks for: only the page fields given, as strings. */
export function livePageWordsOf(body: Record<string, unknown>): LivePageWords {
  const out: LivePageWords = {};
  for (const f of LIVE_PAGE_FIELDS) if (typeof body[f] === "string") out[f] = body[f] as string;
  return out;
}

/**
 * The live page and the page as this call would store it, each with its body
 * through the page sanitiser `saveDraft` runs. 🛑 THE OWNER READS WHAT WILL BE
 * STORED: the diff, the size check and the sites are all of the sanitised
 * body, so markup a parser reads one way and a pattern another (`<a/href=…>`,
 * an address in character references) is shown as the clean link it becomes.
 */
function asStored(published: unknown, body: Record<string, unknown>): { live: SitePageContent; next: SitePageContent } {
  const parsed = parsePageContent(published);
  const live = { ...parsed, body: sanitizePageHtml(parsed.body) };
  const words = livePageWordsOf(body);
  const next = { ...live, ...words, ...(words.body !== undefined ? { body: sanitizePageHtml(words.body) } : {}) };
  return { live, next };
}

/** The other sites `after` links to and loads pictures from that `before`
 *  (null for a page never on the site) does not, every one of them, read from
 *  the sanitised body's own `href` and `src` values, decoded. */
export function addedSites(before: Pick<SitePageContent, "body"> | null, after: Pick<SitePageContent, "body">): { links: string[]; pictures: string[] } {
  const hostsOf = (c: Pick<SitePageContent, "body">) => outboundHosts(sanitizePageHtml(c.body), baseUrl());
  const had = before ? hostsOf(before) : { links: [], pictures: [] };
  const has = hostsOf(after);
  return { links: has.links.filter((h) => !had.links.includes(h)), pictures: has.pictures.filter((h) => !had.pictures.includes(h)) };
}

type LivePagePlan = { row: typeof sitePages.$inferSelect; live: SitePageContent; next: SitePageContent; changed: (typeof LIVE_PAGE_FIELDS)[number][] };

/**
 * May `actor` change the words of this page on the site, as asked? Website at
 * Edit first, so a key that may not learns nothing about the page. Then it
 * must be on the site, a page of words (not one of the pages made of named
 * fields, the home page among them), with no change saved in Harbour and not
 * yet published: a key's change publishes, and would publish that too.
 * Its address, its place in the menu and whether it is on the site stay a
 * person's, signed in.
 */
export async function assertLivePageChange(actor: Actor, id: string, body: Record<string, unknown>): Promise<LivePagePlan> {
  // Website at Edit, or Journal for the journal's own pages.
  const { assertPageAccess } = await import("./site-pages.js");
  await assertPageAccess(actor, id, "write");
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", NO_PAGE);
  const [row] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", NO_PAGE);
  if (!row.published) throw new ServiceError("invalid", row.publishedAt ? `This page is not on the site. Put it back in Harbour: ${pageInHarbour(id, row.slug)}` : "This page has never been on the site: change it with update_page_draft.");
  if (isFieldPage(row.slug)) throw new ServiceError("invalid", `This page is made of named fields: change it with change_named_page.`);
  if (hasUnpublishedChanges(parsePageContent(row.draft), parsePageContent(row.published))) {
    throw new ServiceError("invalid", `This page has changes saved in Harbour and not yet published, so it can't be changed with an API key. Change it in Harbour: ${pageInHarbour(id, row.slug)}`);
  }
  const { live, next } = asStored(row.published, body);
  const changed = LIVE_PAGE_FIELDS.filter((f) => asCompared(next[f]) !== asCompared(live[f]));
  if (changed.length === 0) throw new ServiceError("invalid", "Name at least one of the page's words to change, different from what it says now.");
  if (!next.heading.trim()) throw new ServiceError("invalid", "Give the page a heading");
  for (const f of changed) {
    assertVisible(FIELD_NAME[f], live[f], next[f]);
    assertNoNewLookalikes(FIELD_NAME[f], live[f], next[f], `change it in Harbour: ${pageInHarbour(id, row.slug)}`);
  }
  assertSpansShown("page", pageChanges(changed, live, next), `Split it into smaller changes, or change it in Harbour: ${pageInHarbour(id, row.slug)}`);
  // The top menu names a page by these words: one too long for it is refused
  // here, before the hold, as publishing would refuse it.
  const { assertFitsTopMenu, pageInNav } = await import("./site-nav.js");
  if (await pageInNav(id)) {
    const { pageMenuName } = await import("../lib/site-nav.js");
    assertFitsTopMenu(pageMenuName(next.title, next.heading, row.slug));
  }
  return { row, live, next, changed };
}

const pageChanges = (changed: (typeof LIVE_PAGE_FIELDS)[number][], live: SitePageContent, next: SitePageContent): TextChange[] => changed.map((f) => ({ field: FIELD_NAME[f], before: live[f], after: next[f] }));

/** Change a live page's words, as the owner allowed: saved as its draft and
 *  published, so it is a version the page's history can put back.
 *  `saveDraft` files "Changed a draft page" and `publishPage` "Published a
 *  page", each via the key. */
export async function changeLivePage(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ id: string; slug: string; changed: string[] }> {
  const plan = await assertLivePageChange(actor, id, body);
  const { publishPage, saveDraft } = await import("./site-pages.js");
  // The publish goes only if the page is still as this save left it: an
  // editor's save in between refuses it (`publishPage`'s `expectedUpdatedAt`).
  const saved = await saveDraft(actor, id, { content: plan.next, expectedUpdatedAt: plan.row.updatedAt.toISOString() });
  const page = await publishPage(actor, id, "draft", saved.updatedAt);
  return { id, slug: page.slug, changed: plan.changed };
}

// ── An author's name across the journal ──────────────────────────────────────

const AUTHORS_IN_HARBOUR = (): string => `${baseUrl()}/admin/journal/authors`;

const nameKey = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();

type AuthorPlan = { author: typeof journalAuthors.$inferSelect; to: string };

/**
 * May `actor` correct this author's name, as asked? Journal at Edit first.
 * Exactly one author in Harbour must carry the old name (two are a merge, done
 * in Harbour), and none the new one.
 */
export async function assertAuthorRename(actor: Actor, body: Record<string, unknown>): Promise<AuthorPlan> {
  assertSection(actor, "journal", "write");
  const from = typeof body.name === "string" ? body.name.trim() : "";
  const to = typeof body.new_name === "string" ? body.new_name.trim().replace(/\s+/g, " ") : "";
  if (!from || !to) throw new ServiceError("invalid", "Give the name as the journal has it, and the name it should be.");
  if (from === to) throw new ServiceError("invalid", "The two names are the same.");
  assertVisible("new name", from, to);
  const found = await db.select().from(journalAuthors).where(sql`lower(regexp_replace(trim(${journalAuthors.name}), '\\s+', ' ', 'g')) = ${nameKey(from)}`);
  if (found.length === 0) throw new ServiceError("not_found", `No author in Harbour is named “${from}”.`);
  if (found.length > 1) throw new ServiceError("invalid", `${countOf(found.length, "author")} in Harbour are named “${from}”. Merge or rename them in Harbour: ${AUTHORS_IN_HARBOUR()}`);
  const author = found[0]!;
  if (nameKey(to) !== nameKey(author.name)) {
    const [clash] = await db.select({ id: journalAuthors.id }).from(journalAuthors).where(sql`lower(regexp_replace(trim(${journalAuthors.name}), '\\s+', ' ', 'g')) = ${nameKey(to)}`).limit(1);
    if (clash) throw new ServiceError("invalid", `An author in Harbour is already named “${to}”. Merge the two in Harbour: ${AUTHORS_IN_HARBOUR()}`);
  }
  return { author, to };
}

/** Every article an author is on the byline of, by title, with its issue and
 *  DOI standing. */
async function bylinesOf(authorId: string) {
  return db
    .select({ id: journalArticles.id, title: journalArticles.title, doi: journalArticles.doi, doiStatus: journalArticles.doiStatus, volume: journalIssues.volume, number: journalIssues.number })
    .from(articleAuthors)
    .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(eq(articleAuthors.authorId, authorId))
    .orderBy(asc(journalArticles.title));
}

/** Correct the name, as the owner allowed: the Authors screen's rename
 *  (`updateAuthor`), which keeps the old key working and files "Renamed a
 *  journal author" via the key. */
export async function renameJournalAuthor(actor: Actor, body: Record<string, unknown>): Promise<{ authorId: string; name: string; articles: { id: string; title: string }[] }> {
  const plan = await assertAuthorRename(actor, body);
  const { updateAuthor } = await import("./journal-authors.js");
  await updateAuthor(actor, plan.author.id, { name: plan.to });
  const articles = await bylinesOf(plan.author.id);
  return { authorId: plan.author.id, name: plan.to, articles: articles.map((a) => ({ id: a.id, title: a.title })) };
}

// ── A system email's wording ─────────────────────────────────────────────────

export const SYSTEM_EMAIL_FIELDS = { subject: "subject", heading: "heading", body: "body", cta_label: "ctaLabel", footer_note: "footerNote" } as const;
type CopyField = (typeof SYSTEM_EMAIL_FIELDS)[keyof typeof SYSTEM_EMAIL_FIELDS];
const COPY_NAME: Record<CopyField, string> = { subject: "subject", heading: "heading", body: "body", ctaLabel: "button", footerNote: "footer note" };

type Copy = Record<CopyField, string | null>;
type EmailPlan = { key: string; name: string; before: Copy; next: Copy; changed: CopyField[]; override: typeof systemEmailOverrides.$inferSelect | null };

async function overrideOf(key: string) {
  const [row] = await db.select().from(systemEmailOverrides).where(eq(systemEmailOverrides.key, key)).limit(1);
  return row ?? null;
}

/** The wording a call asks for, over what the email says now. A field given
 *  empty goes back to its default. */
async function emailPlanOf(body: Record<string, unknown>): Promise<EmailPlan> {
  const key = typeof body.email_key === "string" ? body.email_key : "";
  const def = editableEmailDef(key);
  if (!def) throw new ServiceError("not_found", "No such system email: system_emails lists them by key.");
  const override = await overrideOf(key);
  const now: Copy = {
    subject: override?.subject ?? def.defaults.subject,
    heading: override?.heading ?? def.defaults.heading,
    body: override?.body ?? def.defaults.body,
    ctaLabel: override?.ctaLabel ?? def.defaults.ctaLabel ?? null,
    footerNote: def.defaults.footerNote == null ? null : (override?.footerNote ?? def.defaults.footerNote ?? null),
  };
  const next: Copy = { ...now };
  const changed: CopyField[] = [];
  for (const [arg, field] of Object.entries(SYSTEM_EMAIL_FIELDS) as [string, CopyField][]) {
    const v = body[arg];
    if (typeof v !== "string") continue;
    if ((field === "ctaLabel" || field === "footerNote") && def.defaults[field] == null) throw new ServiceError("invalid", `The ${def.name} email has no ${COPY_NAME[field]}.`);
    const value = v.trim() ? v.trim() : (def.defaults[field] ?? null);
    if (value === now[field]) continue;
    next[field] = value;
    changed.push(field);
  }
  return { key, name: def.name, before: now, next, changed, override };
}

const emailInHarbour = (key: string): string => `${baseUrl()}/admin/emails/system/${key}`;

/** Every link, web address and email address in an email's wording, as the
 *  renderer or a mail client would draw one: a `[text](url)` link, an address
 *  with a scheme or `www.`, an email address, a bare domain name, or a bare
 *  IPv4 or IPv6 address. A domain is letters of ANY script, so a lookalike
 *  written in Cyrillic or Greek is one, and the full stops IDNA reads as dots
 *  are dots. Strict: "end.Next" is a domain too, and refusing it costs a key
 *  one rewording.
 *
 *  🛑 LINEAR TIME. Each pattern starts only where its run starts (a
 *  lookbehind), and its parts cannot match the same character two ways, so a
 *  long `a.a.a…` or `[[[…` is read once. A dotted run is judged in code, not
 *  by the pattern. */
const DOT = "[.\u3002\uFF0E\uFF61\u2024\uFE52]";
const LABEL_CH = "[\\p{L}\\p{M}\\p{N}_-]";
const LINKISH = new RegExp(
  [
    String.raw`\[[^\[\]]*\]\([^()]*\)`,
    String.raw`(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s<>"')\]]*`,
    String.raw`\b(?:mailto|tel):[^\s<>"')\]]+`,
    String.raw`\bwww\.[^\s<>"')\]]+`,
  ].join("|"),
  "giu",
);
/** A run of name characters joined by dots: a domain, an IPv4 address, or neither. */
const DOTTED = new RegExp(`(?<!${LABEL_CH})${LABEL_CH}+(?:${DOT}+${LABEL_CH}+)+`, "gu");
const DOTS = new RegExp(`${DOT}+`, "u");
/** A run of hex digits and colons, standing alone: perhaps an IPv6 address. */
const HEX_RUN = /(?<![\p{L}\p{N}:])[0-9a-f:]{3,}(?![\p{L}\p{N}])/giu;
const TLD = /^\p{L}[\p{L}\p{M}]+$/u;

function isIpv6(run: string): boolean {
  if (!/\d/.test(run)) return false;
  const groups = run.split(":");
  if (groups.length > 9 || groups.some((g) => g.length > 4)) return false;
  return run.includes("::") ? run.indexOf("::") === run.lastIndexOf("::") : groups.length === 8 && groups.every((g) => g.length > 0);
}

export function linksIn(text: string): Set<string> {
  const plain = text.replace(/[\p{Cf}]/gu, "");
  const out = new Set<string>([...plain.matchAll(LINKISH)].map((m) => m[0].toLowerCase()));
  const rest = plain.replace(LINKISH, " ");
  for (const [run] of rest.matchAll(DOTTED)) {
    const labels = run.split(DOTS);
    const ipv4 = labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l));
    if (ipv4 || labels.slice(1).some((l) => TLD.test(l.replace(/^[_-]+|[_-]+$/g, "")))) out.add(run.replace(/^[_-]+|[_-]+$/g, "").toLowerCase());
  }
  for (const [run] of rest.matchAll(HEX_RUN)) if (isIpv6(run)) out.add(run.toLowerCase());
  return out;
}

/**
 * A hold's target as the owner's alert email quotes it (its key-written
 * words already folded by `keyWords`): every `://` broken, as `keyWords`
 * breaks it, and every bare domain or IPv4 address broken after its dots
 * ("sea-renewals. example"), so a mail client draws none of them as a link.
 */
export function alertWords(text: string): string {
  return text.replace(/:\/\//g, ": //").replace(DOTTED, (run) => {
    const labels = run.split(DOTS);
    const ipv4 = labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l));
    const domain = ipv4 || labels.slice(1).some((l) => TLD.test(l.replace(/^[_-]+|[_-]+$/g, "")));
    return domain ? run.replace(new RegExp(`${DOT}+`, "gu"), (d) => `${d} `) : run;
  });
}

/** Every phone number in the wording, as its digits: a run of seven or more
 *  digits in any script, with spaces, dashes (the minus sign too) or brackets
 *  between them and perhaps a leading +. A run a key adds is refused as an
 *  address is: "if you didn't ask for this, call …" in a real Society email is
 *  a lure.
 *
 *  A full stop, a middle dot or a slash joins digits only when it is the run's
 *  one separator ("020.3456.7890", "01/23/45/67/89"), and the run is not a
 *  date as a whole (14.11.2026, 2026/11/14), a dated reference ("2026/11/0042")
 *  or two years ("2026/2027"). Beside spaces or brackets it parts the run, and
 *  each piece between those is read alone as well ("+44 20.7946.0018"). Anywhere else it parts them, as in a time
 *  ("10.00–12.30") or an issue number ("37.2 (2026)"). The letter O inside a
 *  word of digits reads as a zero ("O2O 3456 O789"). */
const PHONE_RUN = /\+?[\p{Nd}(](?:[\p{Nd} \u00a0\u2009\u202f()\p{Pd}\u2212.\u00b7\u2027/]*\p{Nd})?/gu;
const DOT_JOINERS = /[.\u00b7\u2027/]/gu;
const OTHER_JOINERS = /[ \u00a0\u2009\u202f()\p{Pd}\u2212]/u;
const OTHER_JOINERS_ALL = /[ \u00a0\u2009\u202f()\p{Pd}\u2212]+/u;
const DOT_ONE = /[.\u00b7\u2027/]/u;
/** Two years, "2026-2027" or "2026/2027": a period, not a number to ring. */
const YEARS = /^\d{4}\s*[\p{Pd}\u2212/]\s*\d{4}$/u;
const WHOLE_DATE = /^(?:\d{1,2}([.\u00b7\u2027/])\d{1,2}\1(?:\d{4}|\d{2})|\d{4}([.\u00b7\u2027/])\d{1,2}\2\d{1,2})$/u;
/** A reference of a year, a month and at most four digits, "2026/11/0042". */
const DATED_REFERENCE = /^(?:19|20)\d{2}([.\u00b7\u2027/])(?:0?[1-9]|1[0-2])\1\d{1,4}$/u;
/** A word of digits and the letter O (Latin, Cyrillic or Greek) alone. */
const DIGITS_AND_O = /^[\p{Nd}OoОоΟο]+$/u;
function addPhoneRun(run: string, out: Set<string>): void {
  const trimmed = run.trim();
  const dots = new Set(trimmed.match(DOT_JOINERS) ?? []);
  if (dots.size > 0 && (dots.size > 1 || OTHER_JOINERS.test(trimmed) || WHOLE_DATE.test(trimmed) || DATED_REFERENCE.test(trimmed))) {
    for (const part of trimmed.split(/[.\u00b7\u2027/]+/u)) addPhoneRun(part, out);
    // One kind of dot beside spaces or brackets: each piece between those is
    // a run of its own too, so "+44 20.7946.0018" is read as "20.7946.0018".
    if (dots.size === 1 && OTHER_JOINERS.test(trimmed)) {
      for (const piece of trimmed.split(OTHER_JOINERS_ALL)) if (DOT_ONE.test(piece)) addPhoneRun(piece, out);
    }
    return;
  }
  if (YEARS.test(trimmed)) return;
  const digits = [...trimmed].filter((ch) => /\p{Nd}/u.test(ch)).join("");
  if (digits.length >= 7) out.add(digits);
}
export function phonesIn(text: string): Set<string> {
  const plain = text
    .normalize("NFKC")
    .replace(/[\p{Cf}]/gu, "")
    .replace(/[\p{L}\p{N}]+/gu, (word) => (DIGITS_AND_O.test(word) && /\p{Nd}/u.test(word) ? word.replace(/[OoОоΟο]/gu, "0") : word));
  const out = new Set<string>();
  for (const [match] of plain.matchAll(PHONE_RUN)) addPhoneRun(match, out);
  return out;
}

/** The scripts a lookalike borrows letters from; any other is "other". */
const SCRIPTS: readonly [string, RegExp][] = [
  ["latin", /\p{Script=Latin}/u],
  ["greek", /\p{Script=Greek}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["armenian", /\p{Script=Armenian}/u],
  ["cherokee", /\p{Script=Cherokee}/u],
];
const scriptOf = (ch: string): string => SCRIPTS.find(([, re]) => re.test(ch))?.[0] ?? "other";

/** Every word in the wording that mixes scripts ("pаypal", with a Cyrillic а)
 *  or is written in punycode (`xn--`), the two ways a lookalike name gets past
 *  a reader. */
export function lookalikesIn(text: string): Set<string> {
  const plain = text.replace(/[\p{Cf}]/gu, "");
  const out = new Set<string>();
  for (const [word] of plain.matchAll(/[\p{L}\p{M}\p{N}-]+/gu)) {
    const scripts = new Set([...word].filter((ch) => /\p{L}/u.test(ch)).map(scriptOf));
    if (scripts.size > 1 || /xn--/i.test(word)) out.add(word.toLowerCase());
  }
  return out;
}

/** Refuse, before the hold, a word the key adds to `field` that mixes
 *  alphabets or is in punycode: on the card and the page it reads as the
 *  word it imitates (a Cyrillic а in the Society's address). */
export function assertNoNewLookalikes(field: string, before: string, after: string, where: string): void {
  const had = lookalikesIn(before);
  if ([...lookalikesIn(after)].some((w) => !had.has(w))) throw new ServiceError("invalid", `A key can't add a word that mixes alphabets, or one in punycode, to the ${field}: ${where}.`);
}

/**
 * May `actor` reword this system email, as asked? The system email gate
 * (`assertSystemEmailAccess`: a superadmin, or a superadmin's key with Emails
 * at Edit, never the API key alert), then a change that is one.
 */
export async function assertSystemEmailChange(actor: Actor, body: Record<string, unknown>): Promise<EmailPlan> {
  const { assertSystemEmailAccess } = await import("./system-emails.js");
  const key = typeof body.email_key === "string" ? body.email_key : "";
  assertSystemEmailAccess(actor, "edit", key);
  const plan = await emailPlanOf(body);
  if (plan.changed.length === 0) throw new ServiceError("invalid", "Name at least one part of the email to change, different from what it says now.");
  if (!plan.next.subject?.trim() || !plan.next.heading?.trim() || !plan.next.body?.trim()) throw new ServiceError("invalid", "An email needs a subject, a heading and a body.");
  const inHarbour = `change it in Harbour: ${emailInHarbour(plan.key)}`;
  for (const f of plan.changed) {
    assertVisible(COPY_NAME[f], plan.before[f] ?? "", plan.next[f] ?? "");
    assertShown(COPY_NAME[f], plan.before[f] ?? "", plan.next[f] ?? "", inHarbour);
  }
  const had = linksIn(Object.values(plan.before).join("\n"));
  const added = [...linksIn(Object.values(plan.next).join("\n"))].filter((l) => !had.has(l));
  if (added.length > 0) throw new ServiceError("invalid", `A key can't add a link or web address to an email Harbour sends: ${inHarbour}`);
  const hadPhones = phonesIn(Object.values(plan.before).join("\n"));
  if ([...phonesIn(Object.values(plan.next).join("\n"))].some((n) => !hadPhones.has(n))) {
    throw new ServiceError("invalid", `A key can't add a phone number to an email Harbour sends: ${inHarbour}`);
  }
  const hadLookalikes = lookalikesIn(Object.values(plan.before).join("\n"));
  if ([...lookalikesIn(Object.values(plan.next).join("\n"))].some((w) => !hadLookalikes.has(w))) {
    throw new ServiceError("invalid", `A key can't add a word that mixes alphabets, or one in punycode, to an email Harbour sends: ${inHarbour}`);
  }
  return plan;
}

/** Reword the email, as the owner allowed (`setSystemEmailOverride`), filed
 *  "Changed a system email's wording" via the key. */
export async function changeSystemEmail(actor: Actor, body: Record<string, unknown>): Promise<{ email: string; name: string; changed: string[] }> {
  const plan = await assertSystemEmailChange(actor, body);
  const { setSystemEmailOverride } = await import("./system-emails.js");
  const def = editableEmailDef(plan.key)!;
  // A part left at its default stays unset, so a later change to the default reaches it.
  const keep = (f: CopyField): string | null => (plan.next[f] === (def.defaults[f] ?? null) ? null : plan.next[f]);
  await setSystemEmailOverride(actor, plan.key, { subject: keep("subject"), heading: keep("heading"), body: keep("body"), ctaLabel: keep("ctaLabel"), footerNote: keep("footerNote") });
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "email.system_email_changed", subjectLabel: plan.name, detail: { email: plan.key, fields: plan.changed } });
  return { email: plan.key, name: plan.name, changed: plan.changed.map((f) => COPY_NAME[f]) };
}

// ── When an issue's submissions close ────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}$/;
type ClosePlan = { issue: typeof journalIssues.$inferSelect; closeDay: string };

async function issueByNumber(body: Record<string, unknown>) {
  const volume = Number(body.volume);
  const number = Number(body.number);
  if (!Number.isInteger(volume) || !Number.isInteger(number)) return null;
  const [issue] = await db.select().from(journalIssues).where(and(eq(journalIssues.volume, volume), eq(journalIssues.number, number))).limit(1);
  return issue ?? null;
}

/**
 * May `actor` move this issue's submissions deadline, as asked? Journal at
 * Edit first. Then the issue must exist, the day be a day still to come and
 * not the one set now, and before the issue is published (`updateIssue`'s own
 * rule). Clearing the deadline is a person's: it removes every unsent call.
 */
export async function assertCloseDateChange(actor: Actor, body: Record<string, unknown>, now: Date = new Date()): Promise<ClosePlan> {
  assertSection(actor, "journal", "write");
  const issue = await issueByNumber(body);
  if (!issue) throw new ServiceError("not_found", `No issue ${String(body.volume)}.${String(body.number)} in Harbour.`);
  const closeDay = typeof body.close_date === "string" ? body.close_date : "";
  if (!DAY.test(closeDay) || Number.isNaN(Date.parse(`${closeDay}T12:00:00Z`))) throw new ServiceError("invalid", "Give the day submissions close as YYYY-MM-DD.");
  if (closeDay < londonDayKey(now)) throw new ServiceError("invalid", "That day has passed.");
  if (issue.submissionsCloseAt && londonDayKey(issue.submissionsCloseAt) === closeDay) throw new ServiceError("invalid", "Submissions already close on that day.");
  if (issue.publishedAt && londonLocalToUtc(`${closeDay}T23:59`).getTime() >= issue.publishedAt.getTime()) throw new ServiceError("invalid", "Submissions have to close before the issue is published.");
  // 🛑 A CALL MOVED INTO THE PAST WOULD GO OUT AT THE NEXT DAILY RUN, not on
  // the day the owner reads, so that move is a person's, in Harbour.
  const { issueCallMoves, issueCallSeeds } = await import("./journal-calls.js");
  const moves = await issueCallMoves(issue.id, closeDay);
  const seeds = await issueCallSeeds(issue.id, closeDay, now);
  const late = moves.find((m) => m.to !== null && m.to.getTime() <= now.getTime());
  if (late) throw new ServiceError("invalid", `That would move “${late.label}” to ${fullDate(late.to!)}, which has passed. Choose a later day, or change it in Harbour: ${baseUrl()}/admin/journal/issues/${issue.id}`);
  // 🛑 ONE MOVED OR CREATED WITHIN A DAY IS HARBOUR'S ALONE (services/agent-
  // soon-email.ts). An issue's first deadline creates the default calls
  // (`syncCalls`), so those count as much as a moved one.
  const { assertNoSoonEmail } = await import("./agent-soon-email.js");
  assertNoSoonEmail(
    [...moves.flatMap((m) => (m.to !== null && m.to.getTime() !== m.from.getTime() ? [m.to] : [])), ...seeds],
    "Journal, on the issue",
    now.getTime(),
  );
  return { issue, closeDay };
}

/** Move the deadline, as the owner allowed (`updateIssue`, which moves the
 *  unsent calls), filed "Changed when an issue's submissions close" via the key. */
export async function changeSubmissionsClose(actor: Actor, body: Record<string, unknown>): Promise<{ issueId: string; issue: string; closes: string }> {
  const plan = await assertCloseDateChange(actor, body);
  const { updateIssue } = await import("./journal.js");
  await updateIssue(actor, plan.issue.id, { submissionsCloseDate: plan.closeDay });
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "journal.submissions_close_changed",
    subjectLabel: issueName(plan.issue),
    detail: { issueId: plan.issue.id, from: plan.issue.submissionsCloseAt ? londonDayKey(plan.issue.submissionsCloseAt) : null, to: plan.closeDay },
  });
  return { issueId: plan.issue.id, issue: issueName(plan.issue), closes: plan.closeDay };
}

// ── A member's tier ──────────────────────────────────────────────────────────

type TierPlan = {
  member: string;
  membership: { id: string; tierId: string; name: string; pricePennies: number; billingInterval: string | null; listed: boolean; currentPeriodEnd: Date | null; subscriptionId: string | null; renewalType: string };
  to: typeof membershipTiers.$inferSelect;
};

/** The tier a call names, by its key or its name, among the tiers in use. */
async function tierNamed(value: unknown) {
  const wanted = typeof value === "string" ? nameKey(value) : "";
  const tiers = await db.select().from(membershipTiers).where(isNull(membershipTiers.archivedAt)).orderBy(asc(membershipTiers.sortOrder));
  return { tier: tiers.find((t) => t.slug === wanted || nameKey(t.name) === wanted) ?? null, names: tiers.map((t) => t.name) };
}

async function currentMembership(memberId: string, now: Date) {
  const { currentMembershipFirst } = await import("./membership-check.js");
  const [row] = await db
    .select({
      id: memberships.id,
      tierId: membershipTiers.id,
      name: membershipTiers.name,
      pricePennies: membershipTiers.pricePennies,
      billingInterval: membershipTiers.billingInterval,
      listed: membershipTiers.directoryListingIncluded,
      asksStillTraining: membershipTiers.asksStillTraining,
      pendingTierId: memberships.pendingTierId,
      currentPeriodEnd: memberships.currentPeriodEnd,
      subscriptionId: memberships.stripeSubscriptionId,
      renewalType: memberships.renewalType,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  return row ?? null;
}

const personOf = async (memberId: string) =>
  (
    await db
      .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, deletedAt: members.deletedAt, archivedAt: members.archivedAt, directoryOptIn: members.directoryOptIn })
      .from(members)
      .where(eq(members.id, memberId))
      .limit(1)
  )[0] ?? null;

/**
 * May `actor` move this person to the tier named? The gate
 * `changeMembershipTier` asks (People at Edit) first. Then a record that is
 * neither erased nor archived, a membership to move and a tier in use that is
 * not theirs. 🛑 Neither onto nor off a tier that bills nothing (Life, a free
 * year): onto turns their auto-renewal off, and off starts a fee for somebody
 * who paid none, each a person's call, made on the record in Harbour. 🛑 Nor
 * off a student tier, nor while such a move waits: it waits for the renewal and
 * swaps the Stripe Price today, which no Undo reaches (17 Nov).
 */
export async function assertTierChange(actor: Actor, memberId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<TierPlan> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  const person = await personOf(memberId);
  if (!person || person.deletedAt) throw new ServiceError("not_found", "No such person.");
  if (person.archivedAt) throw new ServiceError("invalid", `This person's record is archived: change it in Harbour, on their record: ${baseUrl()}/admin/people/${memberId}`);
  const membership = await currentMembership(memberId, now);
  if (!membership) throw new ServiceError("not_found", "This person has no membership to change.");
  const { tier: to, names } = await tierNamed(body.tier);
  if (!to) throw new ServiceError("invalid", `No such tier. The tiers are ${joinAnd(names)}.`);
  if (membership.pendingTierId) throw new ServiceError("invalid", `A tier change is waiting for their renewal: change or cancel it in Harbour, on their record: ${baseUrl()}/admin/people/${memberId}`);
  if (to.id === membership.tierId) throw new ServiceError("invalid", "They're already on that tier.");
  if (membership.asksStillTraining && !to.asksStillTraining) throw new ServiceError("invalid", `Moving someone off a student tier is done in Harbour, on their record: ${baseUrl()}/admin/people/${memberId}`);
  if (!tierIsBillable(to)) throw new ServiceError("invalid", `Moving someone to a tier with no fee is done in Harbour, on their record: ${baseUrl()}/admin/people/${memberId}`);
  if (!tierIsBillable(membership)) throw new ServiceError("invalid", `Moving someone off a tier with no fee is done in Harbour, on their record: ${baseUrl()}/admin/people/${memberId}`);
  return { member: nameOf(person), membership, to };
}

/** Move them, as the owner allowed: the record's Change tier… (`changeMembershipTier`),
 *  which files "Tier changed" via the key and moves the subscription's price
 *  with no proration. */
export async function changeTierForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ id: string; name: string; fromTier: string; toTier: string; summary: string }> {
  const plan = await assertTierChange(actor, memberId, body);
  const { changeMembershipTier } = await import("./membership.js");
  const done = await changeMembershipTier(actor, memberId, { toSlug: plan.to.slug });
  return { id: memberId, name: plan.member, fromTier: done.fromTier, toTier: done.toTier, summary: done.summary };
}
