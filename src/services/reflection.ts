import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, members } from "../db/schema/index.js";
import { can } from "../lib/capabilities.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { ORG_NAME } from "../lib/org.js";
import { RENEWAL_KIND_LABELS, wordCount } from "../lib/reaccreditation.js";
import { periodLabel } from "../lib/registration-cycle.js";
import { isSelf, type Actor } from "./authz.js";
import { fontBytes } from "./cpd-certificates.js";
import { getObject } from "./storage.js";

// The five-year re-accreditation's personal reflection, as ONE file
// (docs/ukcp-reaccreditation.md, "What the Registration Officer does"): the
// Word or PDF file the member uploaded, as they sent it, or a PDF made here from
// the text they typed. The officer forwards it to the Chair as it is, so it is
// never a zip, and the PDF is made when it is downloaded, never stored.

/** `memberId`: whose reflection it is. */
export type ReflectionFile = { bytes: Uint8Array; mime: string; name: string; memberId: string };

/**
 * The reflection on a five-year re-accreditation, for its download route. The
 * member's own, or anyone who reads the UKCP file (the Registration Officer),
 * as the insurance certificate is. Null when there is none, the submission is
 * an annual renewal, or the actor may not read it.
 */
export async function getReflectionFile(actor: Actor, submissionId: string): Promise<ReflectionFile | null> {
  if (!actor?.id || !UUID_RE.test(submissionId)) return null;
  const [row] = await db
    .select({
      memberId: accreditationSubmissions.memberId,
      kind: accreditationSubmissions.kind,
      year: accreditationSubmissions.year,
      round: accreditationSubmissions.round,
      text: accreditationSubmissions.reflection,
      key: accreditationSubmissions.reflectionKey,
      fileName: accreditationSubmissions.reflectionName,
      mime: accreditationSubmissions.reflectionMime,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(accreditationSubmissions)
    .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
    .where(eq(accreditationSubmissions.id, submissionId))
    .limit(1);
  if (!row || row.kind !== "five_year") return null;
  if (!isSelf(actor, row.memberId) && !can(actor, "person.ukcp-file", "read")) return null;
  if (row.key) {
    const bytes = await getObject(row.key);
    return bytes ? { bytes, mime: row.mime ?? "application/octet-stream", name: row.fileName ?? "reflection", memberId: row.memberId } : null;
  }
  const text = row.text?.trim();
  if (!text) return null;
  const memberName = nameOf(row);
  const bytes = await reflectionPdf({ memberName, periodLabel: periodLabel(row.year, row.round), text });
  return { bytes, mime: "application/pdf", name: `${memberName} reflection ${row.year}.pdf`, memberId: row.memberId };
}

// ── The PDF made from the typed text ─────────────────────────────────────────

export type ReflectionPdfInput = { memberName: string; periodLabel: string; text: string };

// A4 portrait, in points. One reading measure of about 75 characters.
const W = 595;
const H = 842;
const MARGIN_X = 72;
const MARGIN_TOP = 64;
const MARGIN_BOTTOM = 72;
const MEASURE = W - MARGIN_X * 2;
const BODY_SIZE = 11;
const LEADING = 16.5;
const PARAGRAPH_GAP = 8;

// The certificate's print floors (services/cpd-certificates.ts).
const INK = rgb(0.086, 0.071, 0.059);
const INK3 = rgb(0.439, 0.408, 0.38);
const RULE = rgb(0.725, 0.69, 0.651);

/** The member's paragraphs: each line they typed is one, blank lines between
 *  them only spacing. Tabs and other control characters become spaces. */
export function paragraphsOf(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\t\x00-\x09\x0b-\x1f\x7f]/g, " ")
    .split("\n")
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Greedy word wrap to the measure. A word wider than the measure on its own
 *  (a long address) is broken where it reaches the edge. */
export function wrap(text: string, font: PDFFont, size: number, maxW: number): string[] {
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= maxW;
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (fits(next)) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    // No line holds more characters than this, as no glyph is narrower than a
    // tenth of an em: so a pasted run of thousands of characters is measured a
    // line's worth at a time, never whole once per line.
    const most = Math.ceil(maxW / (size * 0.1));
    while (word.length > most || !fits(word)) {
      // The longest head that fits, by halving: a pasted run of thousands of
      // characters measured one character at a time is millions of measures.
      let lo = 1;
      let hi = Math.min(word.length - 1, most);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(word.slice(0, mid))) lo = mid;
        else hi = mid - 1;
      }
      lines.push(word.slice(0, lo));
      word = word.slice(lo);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

/** The typed reflection as a PDF: who and which year at the top, the text in
 *  the member's paragraphs, the name and page on every page. Pure, no DB. */
export async function reflectionPdf(i: ReflectionPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const regularBytes = await fontBytes("SourceSerif4-Regular.ttf");
  const semiBytes = await fontBytes("SourceSerif4-Semibold.ttf");
  const regular = regularBytes ? await doc.embedFont(regularBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRoman);
  const semi = semiBytes ? await doc.embedFont(semiBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRomanBold);
  doc.setTitle(`${i.memberName}: personal reflection`);
  doc.setAuthor(i.memberName);
  doc.setCreator(ORG_NAME);

  let page: PDFPage = doc.addPage([W, H]);
  // A cursor measured from the top of the page, as the certificate's is.
  let top = MARGIN_TOP;
  const text = (s: string, size: number, font: PDFFont, color = INK, x = MARGIN_X) =>
    page.drawText(s, { x, y: H - top - size * 0.78, size, font, color });

  text(ORG_NAME.toUpperCase(), 8.5, regular, INK3);
  top += 8.5 + 22;
  for (const line of wrap("Personal reflection", semi, 22, MEASURE)) {
    text(line, 22, semi);
    top += 22 * 1.2;
  }
  top += 6;
  for (const line of wrap(i.memberName, regular, 14, MEASURE)) {
    text(line, 14, regular);
    top += 14 * 1.3;
  }
  top += 2;
  const words = wordCount(i.text);
  text(`${RENEWAL_KIND_LABELS.five_year}, ${i.periodLabel} · ${words.toLocaleString("en-GB")} ${words === 1 ? "word" : "words"}`, 9.5, regular, INK3);
  top += 9.5 + 16;
  page.drawLine({ start: { x: MARGIN_X, y: H - top }, end: { x: W - MARGIN_X, y: H - top }, thickness: 0.5, color: RULE });
  top += 22;

  for (const paragraph of paragraphsOf(i.text)) {
    for (const line of wrap(paragraph, regular, BODY_SIZE, MEASURE)) {
      if (top + LEADING > H - MARGIN_BOTTOM) {
        page = doc.addPage([W, H]);
        top = MARGIN_TOP;
      }
      text(line, BODY_SIZE, regular);
      top += LEADING;
    }
    top += PARAGRAPH_GAP;
  }

  // The footer once the page count is known: a page that leaves the pile still
  // says whose it is and where it falls.
  const pages = doc.getPages();
  pages.forEach((p, n) => {
    const y = MARGIN_BOTTOM / 2 - 4;
    p.drawText(i.memberName, { x: MARGIN_X, y, size: 8.5, font: regular, color: INK3 });
    const label = `Page ${n + 1} of ${pages.length}`;
    p.drawText(label, { x: W - MARGIN_X - regular.widthOfTextAtSize(label, 8.5), y, size: 8.5, font: regular, color: INK3 });
  });

  return doc.save();
}
