// Reading JATS — the front matter of an article, and its reference list.
//
// 🛑 WHY THIS EXISTS. The publishing pipeline emits one JATS 1.3 file per
// article, so this is how Harbour reads an issue IN (it writes the journal out
// too: docs/journal-export.md). It is the same format pkp/articleImporter reads,
// which means an issue folder produced for OJS imports into Harbour unchanged,
// and vice versa.
//
// 🛑 WHY A PARSER AND NOT A DEPENDENCY. Same argument as lib/zip.ts: this repo
// writes small, well-understood formats itself rather than
// taking a supply-chain dependency for them. The scope here is deliberately
// narrow — enough XML to read a machine-generated JATS file, not a general
// parser. It does elements, attributes, text, CDATA and the five XML entities
// plus numeric character references. It does NOT do namespaces, DTD entity
// declarations, or validation.
//
// 🛑 HOW IT IS VERIFIED: against the real JATS galleys in the corpus, not XML
// written to match it. `tests/unit/jats.test.ts` parses the fixtures pinned
// from real files, and scripts/dev/check-jats.ts sweeps the whole uploads
// volume and fails if any article comes back with no title or no author.

import { normaliseOrcid } from "./orcid.js";

export type JatsAuthor = {
  /** Display name, "Given Surname", as the pipeline formats a byline. */
  name: string;
  given: string;
  surname: string;
  /** The https URL form (`normaliseOrcid`), the one form Harbour stores; null
   *  when the file carries none, or one that is not an iD. */
  orcid: string | null;
  affiliation: string | null;
};

export type JatsReference = { position: number; raw: string; doi: string | null };

export type JatsArticle = {
  doi: string | null;
  /** OJS submission id where the pipeline preserved one. Provenance only. */
  publisherId: string | null;
  title: string;
  subtitle: string | null;
  abstract: string | null;
  authors: JatsAuthor[];
  volume: number | null;
  issue: number | null;
  /** ISO date from <pub-date iso-8601-date>, or built from year/month/day. */
  publishedAt: string | null;
  /**
   * First and last printed page.
   *
   * Harbour holds both — `journal_articles.first_page` / `.last_page` — and this
   * is where the value comes from: the issue importer writes them through
   * `usablePages` below, and `services/doi.ts` derives the DOI suffix by
   * ordering an issue's articles on `first_page`. So they are load-bearing, not
   * decorative.
   */
  firstPage: number | null;
  lastPage: number | null;
  /** The `<kwd-group>` entries, in order. Stored as `journal_articles.keywords`
   *  through `usableKeywords` below. */
  keywords: string[];
  language: string | null;
  references: JatsReference[];
};

// ─── A very small XML reader ─────────────────────────────────────────────────

export type XmlNode = { name: string; attrs: Record<string, string>; children: (XmlNode | string)[] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decode the five XML entities and numeric character references. */
export function decodeXmlText(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    // An unknown named entity is left ALONE rather than dropped: JATS from a
    // DTD-using producer can carry them, and "&eacute;" is more use to a human
    // than "".
    return ENTITIES[body] ?? whole;
  });
}

/** Elements that carry no children and never need a closing tag in practice. */
const SELF_CLOSING = /\/>$/;

/**
 * Parse a document into a tree. Returns the root element.
 *
 * Tolerant by design: a stray closing tag is ignored rather than fatal, because
 * this reads files produced by a pipeline that may be older than this code, and
 * refusing a whole issue over one malformed element would be the wrong trade.
 */
export function parseXml(xml: string): XmlNode {
  const cleaned = xml
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  const root: XmlNode = { name: "#document", attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  // Matches a tag or a CDATA section. Everything between matches is text.
  const tagRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let last = 0;
  let m: RegExpExecArray | null;

  const pushText = (text: string): void => {
    if (!text) return;
    const top = stack[stack.length - 1]!;
    top.children.push(decodeXmlText(text));
  };

  while ((m = tagRe.exec(cleaned)) !== null) {
    pushText(cleaned.slice(last, m.index));
    last = tagRe.lastIndex;

    if (m[1] !== undefined) {
      // CDATA: verbatim, no entity decoding.
      stack[stack.length - 1]!.children.push(m[1]);
      continue;
    }
    const closing = m[2] === "/";
    const name = m[3]!;
    const rest = m[4] ?? "";

    if (closing) {
      // Unwind to the matching open tag; ignore a close with no open.
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.name === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const attrs: Record<string, string> = {};
    const attrRe = /([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(rest)) !== null) attrs[a[1]!] = decodeXmlText(a[3] ?? a[4] ?? "");

    const node: XmlNode = { name, attrs, children: [] };
    stack[stack.length - 1]!.children.push(node);
    if (!SELF_CLOSING.test(m[0])) stack.push(node);
  }
  pushText(cleaned.slice(last));
  return root;
}

/** Every descendant element with this name, in document order. */
export function findAll(node: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (n: XmlNode): void => {
    for (const c of n.children) {
      if (typeof c === "string") continue;
      if (c.name === name) out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

/** The first descendant with this name, or null. */
export const find = (node: XmlNode, name: string): XmlNode | null => findAll(node, name)[0] ?? null;

/**
 * The text of a `<mixed-citation>`. One the JATS pass tagged with
 * `specific-use="quotes-added"` carries a ‘ and ’ the pass put round its
 * article or chapter title; removing exactly that pair gives back the text
 * the author typed (docs/journal-references.md §4). Any other quote is theirs.
 */
export function citationText(node: XmlNode): string {
  if (node.attrs["specific-use"] !== "quotes-added") return textOf(node);
  const strip = (n: XmlNode): void => {
    for (let i = 0; i < n.children.length; i++) {
      const c = n.children[i]!;
      if (typeof c === "string") continue;
      if (c.name === "article-title" || c.name === "chapter-title") {
        const before = n.children[i - 1];
        const after = n.children[i + 1];
        if (typeof before === "string" && before.endsWith("‘") && typeof after === "string" && after.startsWith("’")) {
          n.children[i - 1] = before.slice(0, -1);
          n.children[i + 1] = after.slice(1);
        }
      }
      strip(c);
    }
  };
  strip(node);
  return textOf(node);
}

/**
 * All text inside an element, with inline markup flattened.
 *
 * A JATS title can contain <italic>, <sup> and friends. Those carry meaning in
 * the full text and none in a title string, so they are flattened rather than
 * dropped — dropping them would run words together.
 */
export function textOf(node: XmlNode | null): string {
  if (!node) return "";
  let out = "";
  const walk = (n: XmlNode): void => {
    let prevWasElement = false;
    for (const c of n.children) {
      if (typeof c === "string") {
        out += c;
        prevWasElement = false;
        continue;
      }
      // 🛑 Two ADJACENT elements need a separator; text either side of one does
      // not. `<surname>Yalom</surname><given-names>I</given-names>` must flatten
      // to "Yalom I" and not "YalomI", or every <element-citation> a outside
      // producer writes is mangled. But `the <italic>Überwelt</italic>, is`
      // must NOT gain a space before the comma, so the rule is keyed on the
      // previous SIBLING being an element, not on the boundary itself.
      if (prevWasElement && out && !/\s$/.test(out)) out += " ";
      walk(c);
      prevWasElement = true;
    }
  };
  walk(node);
  return out.replace(/\s+/g, " ").trim();
}

const intOf = (node: XmlNode | null): number | null => {
  const t = textOf(node);
  if (!t) return null;
  const n = Number.parseInt(t, 10);
  return Number.isFinite(n) ? n : null;
};

// ─── JATS ────────────────────────────────────────────────────────────────────

/**
 * A page range Harbour is willing to assert, or nulls.
 *
 * "every JATS file has CORRECT page numbers". Over the real corpus 1,412 of
 * 1,422 ranges are plausible and **ten are not** — six carry
 * `<fpage>0</fpage>` (five editorials and one article, all in the early
 * scanned volumes) and four have a last page before the first (168→22, 83→74,
 * 11→2, 14→2). They come from the pipeline's page-offset mapping on scanned
 * issues, where the printed numbering did not line up with the PDF.
 *
 * A missing page range is a gap somebody can fill, while a WRONG one deposited
 * to Crossref is a published error that outlives the Society's membership. So
 * the rule is refuse-rather-than-guess, and the callers count and name what they
 * refused instead of dropping it quietly.
 */
export function usablePages(first: number | null, last: number | null): { firstPage: number | null; lastPage: number | null } {
  if (first == null || !Number.isFinite(first) || first < 1) return { firstPage: null, lastPage: null };
  if (last != null && (!Number.isFinite(last) || last < first)) return { firstPage: first, lastPage: null };
  return { firstPage: first, lastPage: last };
}

/**
 * The keywords Harbour stores, or null.
 *
 * Null rather than an empty array, so "the JATS lists none" has one spelling in
 * the column. Duplicates (ignoring case) keep their first spelling; the text is
 * otherwise stored as the file has it, because the pipeline's list is the
 * author's and tidying it here would make the database disagree with the galley.
 */
export function usableKeywords(keywords: readonly string[]): string[] | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keywords) {
    const k = raw.trim();
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    out.push(k);
  }
  return out.length ? out : null;
}

/** Read one article's metadata and reference list. */
export function parseJats(xml: string): JatsArticle {
  const doc = parseXml(xml);
  const article = find(doc, "article");
  const meta = find(doc, "article-meta");

  const ids = meta ? findAll(meta, "article-id") : [];
  const doi = ids.find((i) => i.attrs["pub-id-type"] === "doi");
  const publisherId = ids.find((i) => i.attrs["pub-id-type"] === "publisher-id");

  const titleGroup = meta ? find(meta, "title-group") : null;
  const title = textOf(titleGroup ? find(titleGroup, "article-title") : null);
  const subtitle = textOf(titleGroup ? find(titleGroup, "subtitle") : null) || null;

  // The abstract can hold several <p>. Joined with a blank line so paragraph
  // boundaries survive into a database column that has no markup.
  const abstractNode = meta ? find(meta, "abstract") : null;
  const abstractParas = abstractNode ? findAll(abstractNode, "p").map((p) => textOf(p)).filter(Boolean) : [];
  const abstract = abstractParas.length ? abstractParas.join("\n\n") : textOf(abstractNode) || null;

  const authors: JatsAuthor[] = [];
  for (const contrib of meta ? findAll(meta, "contrib") : []) {
    // contrib-type="author" is what the pipeline emits; an editor or translator
    // contrib must not become an author on the byline.
    if (contrib.attrs["contrib-type"] && contrib.attrs["contrib-type"] !== "author") continue;
    const nameNode = find(contrib, "name");
    const surname = textOf(nameNode ? find(nameNode, "surname") : null);
    const given = textOf(nameNode ? find(nameNode, "given-names") : null);
    // <string-name> is the fallback for a name that was never split.
    const flat = textOf(find(contrib, "string-name"));
    const display = [given, surname].filter(Boolean).join(" ") || flat;
    if (!display) continue;
    const orcidNode = findAll(contrib, "contrib-id").find((c) => c.attrs["contrib-id-type"] === "orcid");
    authors.push({
      name: display,
      given,
      surname,
      orcid: orcidNode ? normaliseOrcid(textOf(orcidNode)) : null,
      affiliation: textOf(find(contrib, "aff")) || null,
    });
  }

  // Publication date: prefer the machine-readable attribute, fall back to the
  // year/month/day children. A date-type="pub" element wins over any other.
  const dates = meta ? findAll(meta, "pub-date") : [];
  const pubDate = dates.find((d) => d.attrs["date-type"] === "pub") ?? dates[0] ?? null;
  let publishedAt: string | null = null;
  if (pubDate) {
    const iso = pubDate.attrs["iso-8601-date"];
    if (iso) publishedAt = iso;
    else {
      const y = intOf(find(pubDate, "year"));
      if (y != null) {
        const mo = intOf(find(pubDate, "month")) ?? 1;
        const d = intOf(find(pubDate, "day")) ?? 1;
        publishedAt = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      }
    }
  }

  const kwdGroup = meta ? find(meta, "kwd-group") : null;
  const keywords = kwdGroup ? findAll(kwdGroup, "kwd").map((k) => textOf(k)).filter(Boolean) : [];

  const references: JatsReference[] = [];
  // Every <ref> in every <ref-list>, in document order, each once: a list
  // nested in another is reached through its parent, never walked twice.
  const refNodes: XmlNode[] = [];
  const collectRefs = (n: XmlNode, inList: boolean): void => {
    for (const c of n.children) {
      if (typeof c === "string") continue;
      if (c.name === "ref" && inList) refNodes.push(c);
      else collectRefs(c, inList || c.name === "ref-list");
    }
  };
  collectRefs(doc, false);
  for (const [i, ref] of refNodes.entries()) {
    // mixed-citation is what the pipeline writes; element-citation is the
    // structured alternative other producers use, and flattening it to text
    // is the honest thing to do given Harbour stores references as raw text.
    const mixed = find(ref, "mixed-citation");
    const raw = mixed ? citationText(mixed) : textOf(find(ref, "element-citation") ?? ref);
    if (!raw) continue;
    const doiNode = findAll(ref, "pub-id").find((p) => p.attrs["pub-id-type"] === "doi");
    references.push({ position: i, raw, doi: doiNode ? textOf(doiNode) || null : null });
  }

  return {
    doi: doi ? textOf(doi) || null : null,
    publisherId: publisherId ? textOf(publisherId) || null : null,
    title,
    subtitle,
    abstract,
    authors,
    volume: intOf(meta ? find(meta, "volume") : null),
    issue: intOf(meta ? find(meta, "issue") : null),
    publishedAt,
    firstPage: intOf(meta ? find(meta, "fpage") : null),
    lastPage: intOf(meta ? find(meta, "lpage") : null),
    keywords,
    language: article?.attrs["xml:lang"] ?? null,
    references,
  };
}
