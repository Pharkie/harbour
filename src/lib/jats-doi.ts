/**
 * Writing a DOI back into a JATS file.
 *
 * The inverse of the DOI that `lib/jats.ts` reads, and the Harbour-side mirror
 * of `tools/snapshot_ids.py` in `pharkie-ojs-plugins`, which did the same job
 * for DOIs minted by OJS.
 *
 * 🛑 WHY IT MATTERS. Harbour and OJS mint different DOI shapes — Harbour's is
 * `ea.<vol>.<no>.<seq>`, OJS's is its own random suffix — and whichever system
 * publishes an issue first decides. Publishing to both without carrying the DOI
 * across gives one article two DOIs under the Society's own prefix, pointing at
 * different URLs. DOIs are permanent, so that is not recoverable by editing.
 *
 * Harbour goes first, so the DOI it assigns is written here into the JATS, and
 * `pipe6_ojs_xml.py` reads it straight out of `<article-id pub-id-type="doi">`
 * into the OJS import XML. OJS then receives the DOI rather than minting one,
 * exactly as it does for the back catalogue.
 *
 * The edit is textual rather than a parse-and-serialise, on purpose: these files
 * are the archival record, and a round-trip through an XML writer would reflow
 * every one of them. pipe3_generate_jats.py writes one element per line, and
 * this matches that.
 */

/** A DOI element as pipe3_generate_jats.py writes it. */
const doiLine = (doi: string): string =>
  `<article-id pub-id-type="doi">${doi.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</article-id>`;

const DOI_RE = /<article-id\s+pub-id-type="doi">([\s\S]*?)<\/article-id>/;

/** The DOI already in a JATS document, or null. */
export function readJatsDoi(xml: string): string | null {
  const m = DOI_RE.exec(xml);
  return m?.[1]?.trim() || null;
}

export type JatsDoiWrite =
  | { changed: false; xml: string; reason: "already-correct" }
  | { changed: true; xml: string; reason: "replaced"; previous: string }
  | { changed: true; xml: string; reason: "inserted" };

/**
 * Put `doi` into a JATS document, returning the new text.
 *
 * Placement follows pipe3: inside `<article-meta>`, after any
 * `publisher-id`, before the title group. JATS requires article-id early in
 * article-meta, so appending anywhere else produces a file that no longer
 * validates.
 *
 * Throws when there is no `<article-meta>` — that is a malformed file, and
 * silently returning it unchanged would let a caller believe the DOI landed.
 */
export function writeJatsDoi(xml: string, doi: string): JatsDoiWrite {
  const existing = readJatsDoi(xml);
  if (existing === doi) return { changed: false, xml, reason: "already-correct" };
  if (existing !== null) {
    return { changed: true, xml: xml.replace(DOI_RE, doiLine(doi)), reason: "replaced", previous: existing };
  }

  const meta = /<article-meta>\n?/.exec(xml);
  if (!meta) throw new Error("No <article-meta> — not a JATS article this pipeline wrote");

  // After the last publisher-id inside article-meta, if there is one.
  const insertAt = (() => {
    const after = meta.index + meta[0].length;
    const pub = /<article-id\s+pub-id-type="publisher-id">[\s\S]*?<\/article-id>\n?/g;
    pub.lastIndex = after;
    const m = pub.exec(xml);
    return m && m.index === after ? m.index + m[0].length : after;
  })();

  return {
    changed: true,
    reason: "inserted",
    xml: `${xml.slice(0, insertAt)}${doiLine(doi)}\n${xml.slice(insertAt)}`,
  };
}
