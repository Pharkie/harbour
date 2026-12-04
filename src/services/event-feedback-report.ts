import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

import { ANONYMITY_LABELS, type Anonymity, type QuestionSummary, type SessionResults } from "../lib/event-feedback.js";
import { longDayKey } from "../lib/format.js";
import { ORG_NAME } from "../lib/org.js";
import { fontBytes, logoBytes } from "./cpd-certificates.js";
import { paragraphsOf, wrap } from "./reflection.js";

// THE ORGANISERS' FEEDBACK REPORT: the results screen as a PDF, attached to
// the email the event's organisers are sent the day after its feedback closes
// (services/event-feedback.ts, `runFeedbackEmails`). Made with pdf-lib in the
// Society's print type, as the CPD certificate and the reflection are: no
// second runtime, no browser.
//
// 🛑 IT NAMES ONLY WHOM THE RESULTS SCREEN NAMES. Its content is read by
// `feedbackReportContent`, through the same `readResponses` the screen, the
// CSV and the MCP tool read, so a comment carries a name only where it was
// given as named. Nothing here looks a person up.

export type FeedbackReportContent = {
  title: string;
  /** The event's days in words: "Sunday 15 November 2026". */
  when: string;
  /** The last London day it took answers. */
  closedOn: string;
  anonymity: Anonymity;
  letChoose: boolean;
  answered: number;
  eligible: number;
  questions: QuestionSummary[];
  sessions: SessionResults[];
  /** Each response's setting, by id: what a comment with no name says instead. */
  settingOf: Record<string, Anonymity>;
};

export const feedbackReportFilename = (slug: string): string => `${slug}-feedback.pdf`;

// A4 portrait, in points, on the reflection's measure.
const W = 595;
const H = 842;
const MX = 64;
const TOP = 56;
const BOTTOM = 72;
const MEASURE = W - MX * 2;

// The certificate's print floors (services/cpd-certificates.ts): nothing
// lighter than INK3 for type or RULE for a line.
const INK = rgb(0.086, 0.071, 0.059);
const INK2 = rgb(0.231, 0.212, 0.188);
const INK3 = rgb(0.439, 0.408, 0.38);
const RULE = rgb(0.725, 0.69, 0.651);
const TRACK = rgb(0.925, 0.91, 0.894);
// Red marks the masthead rule alone: in a report it would read as a warning.
const CORAL = rgb(0.918, 0.318, 0.325);

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

/** The report as PDF bytes. Pure, no DB. */
export async function feedbackReportPdf(c: FeedbackReportContent): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const regularBytes = await fontBytes("SourceSerif4-Regular.ttf");
  const semiBytes = await fontBytes("SourceSerif4-Semibold.ttf");
  const regular = regularBytes ? await doc.embedFont(regularBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRoman);
  const semi = semiBytes ? await doc.embedFont(semiBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRomanBold);
  doc.setTitle(`Feedback report: ${c.title}`);
  doc.setAuthor(ORG_NAME);
  doc.setCreator(ORG_NAME);

  let page: PDFPage = doc.addPage([W, H]);
  // A cursor measured from the top of the page, as the certificate's is.
  let top = TOP;
  const text = (s: string, size: number, font: PDFFont, color = INK, x = MX) => page.drawText(s, { x, y: H - top - size * 0.78, size, font, color });
  const right = (s: string, size: number, font: PDFFont, color = INK3, edge = W - MX) =>
    page.drawText(s, { x: edge - font.widthOfTextAtSize(s, size), y: H - top - size * 0.78, size, font, color });
  const rule = (color = RULE, thickness = 0.5) => page.drawLine({ start: { x: MX, y: H - top }, end: { x: W - MX, y: H - top }, thickness, color });
  /** Start a new page unless `h` more points fit on this one. */
  const need = (h: number) => {
    if (top + h <= H - BOTTOM) return;
    page = doc.addPage([W, H]);
    top = TOP;
  };
  const lines = (s: string, size: number, font: PDFFont, color = INK, leading = 1.35, x = MX, measure = MEASURE) => {
    for (const p of paragraphsOf(s)) {
      for (const line of wrap(p, font, size, measure)) {
        need(size * leading);
        text(line, size, font, color, x);
        top += size * leading;
      }
    }
  };

  // ── Masthead ────────────────────────────────────────────────────────────────
  page.drawRectangle({ x: 0, y: H - 5, width: W, height: 5, color: CORAL });
  const logo = await logoBytes();
  if (logo) {
    try {
      const img = await doc.embedPng(logo);
      page.drawImage(img, { x: MX, y: H - top - 28, width: 64, height: 28 });
    } catch {
      // A logo that will not decode leaves the name to say whose report it is.
    }
  }
  top += 10;
  right(ORG_NAME.toUpperCase(), 8.5, regular);
  top += 18 + 26;
  text("FEEDBACK REPORT", 9, semi, INK3);
  top += 9 + 12;
  for (const line of wrap(c.title, semi, 22, MEASURE)) {
    text(line, 22, semi);
    top += 22 * 1.2;
  }
  top += 4;
  text(`${c.when} · closed ${longDayKey(c.closedOn)}`, 10.5, regular, INK3);
  top += 10.5 + 22;

  // ── The three figures ───────────────────────────────────────────────────────
  rule();
  top += 14;
  const col = MEASURE / 3;
  const figure = (i: number, value: string, label: string) => {
    page.drawText(value, { x: MX + col * i, y: H - top - 22 * 0.78, size: 22, font: semi, color: INK });
    page.drawText(label, { x: MX + col * i, y: H - top - 22 - 6 - 8.5 * 0.78, size: 8.5, font: regular, color: INK3 });
  };
  figure(0, `${c.answered} of ${c.eligible}`, "answered");
  const rate = c.eligible > 0 ? `${Math.round((c.answered / c.eligible) * 100)}%` : "–";
  figure(1, rate, "response rate");
  const names = c.letChoose ? `${ANONYMITY_LABELS[c.anonymity]}, or more private by choice` : ANONYMITY_LABELS[c.anonymity];
  const namesLines = wrap(names, regular, 10.5, col - 8);
  namesLines.forEach((l, k) => page.drawText(l, { x: MX + col * 2, y: H - top - 4 - k * 13 - 10.5 * 0.78, size: 10.5, font: regular, color: INK }));
  // Under the last line of the setting, which may take two.
  const figureH = Math.max(22, 4 + namesLines.length * 13);
  page.drawText("who sees names", { x: MX + col * 2, y: H - top - figureH - 6 - 8.5 * 0.78, size: 8.5, font: regular, color: INK3 });
  top += figureH + 6 + 8.5 + 14;
  rule();
  top += 26;

  if (c.answered === 0) {
    text("Nobody gave feedback.", 11, regular, INK2);
    top += 20;
  }

  // ── The questions ───────────────────────────────────────────────────────────
  const question = (q: QuestionSummary) => {
    const head = wrap(q.label, semi, 12, MEASURE - 80);
    // A rating or a choice is kept whole on one page; comments may run on.
    const body = q.kind === "rating" ? 32 + q.counts.length * 15.5 : q.kind === "choice" ? q.counts.length * 15.5 : 40;
    need(head.length * 16 + 6 + body);
    head.forEach((l, k) => {
      text(l, 12, semi);
      if (k === 0) right(plural(q.answered, "answer"), 8.5, regular);
      top += 16;
    });
    top += 6;
    if (q.kind === "rating") {
      need(30);
      const avg = q.average === null ? "–" : q.average.toFixed(1);
      text(avg, 20, semi);
      const avgW = semi.widthOfTextAtSize(avg, 20);
      page.drawText(` / ${q.max} average`, { x: MX + avgW, y: H - top - 20 * 0.78, size: 10, font: regular, color: INK3 });
      if (q.recommendScore !== null) {
        const x = MX + col * 1.4;
        page.drawText(signed(q.recommendScore), { x, y: H - top - 20 * 0.78, size: 20, font: semi, color: INK });
        page.drawText(" recommend score", { x: x + semi.widthOfTextAtSize(signed(q.recommendScore), 20), y: H - top - 20 * 0.78, size: 10, font: regular, color: INK3 });
      }
      top += 20 + 12;
      for (const m of [...q.counts].reverse()) bar(String(m.mark), m.n, q.answered, 22);
    } else if (q.kind === "choice") {
      for (const o of q.counts) bar(o.label, o.n, q.answered, 170);
    } else {
      q.comments.forEach((cm, k) => {
        if (k > 0) {
          need(14);
          top += 5;
          page.drawLine({ start: { x: MX, y: H - top }, end: { x: MX + 40, y: H - top }, thickness: 0.5, color: RULE });
          top += 9;
        }
        lines(cm.text, 10.5, regular, INK, 1.4);
        need(14);
        const setting = c.settingOf[cm.responseId] ?? "hidden";
        text(cm.name ?? (setting === "anonymous" ? "Anonymous" : "Name hidden"), 8.5, regular, INK3);
        top += 8.5 + 4;
      });
    }
    top += 20;
  };

  /** One row of counts: the label, a bar of its share, the number. */
  const bar = (label: string, n: number, of: number, labelW: number) => {
    const labels = wrap(label, regular, 9.5, labelW);
    const h = Math.max(1, labels.length) * 12.5;
    need(h + 3);
    labels.forEach((l, k) => {
      if (labelW < 40) page.drawText(l, { x: MX + labelW - regular.widthOfTextAtSize(l, 9.5), y: H - top - k * 12.5 - 9.5 * 0.78, size: 9.5, font: regular, color: INK2 });
      else page.drawText(l, { x: MX, y: H - top - k * 12.5 - 9.5 * 0.78, size: 9.5, font: regular, color: INK2 });
    });
    const x = MX + labelW + 10;
    const w = MEASURE - labelW - 10 - 34;
    const y = H - top - 8;
    page.drawRectangle({ x, y, width: w, height: 6, color: TRACK });
    if (of > 0 && n > 0) page.drawRectangle({ x, y, width: Math.max(1.5, (w * n) / of), height: 6, color: INK2 });
    right(String(n), 9.5, regular, INK2);
    top += h + 3;
  };

  for (const q of c.questions) question(q);

  // ── Sessions ────────────────────────────────────────────────────────────────
  if (c.sessions.length) {
    need(60);
    top += 6;
    text("SESSIONS", 9, semi, INK3);
    top += 9 + 14;
    for (const s of c.sessions) {
      const head = wrap(s.label, semi, 15, MEASURE - 100);
      need(head.length * 19 + 60);
      rule();
      top += 12;
      head.forEach((l, k) => {
        text(l, 15, semi);
        if (k === 0) right(s.answered === 1 ? "1 person went" : `${s.answered} people went`, 8.5, regular);
        top += 19;
      });
      top += 10;
      for (const q of s.questions) question(q);
    }
  }

  // The footer once the page count is known: a page that leaves the pile
  // still says what it is and where it falls.
  const pages = doc.getPages();
  const foot = wrap(`Feedback report: ${c.title}`, regular, 8.5, MEASURE - 80)[0] ?? "";
  pages.forEach((p, n) => {
    const y = BOTTOM / 2 - 4;
    p.drawText(foot, { x: MX, y, size: 8.5, font: regular, color: INK3 });
    const label = `Page ${n + 1} of ${pages.length}`;
    p.drawText(label, { x: W - MX - regular.widthOfTextAtSize(label, 8.5), y, size: 8.5, font: regular, color: INK3 });
  });

  return doc.save();
}
