import { readFile } from "node:fs/promises";

import { sanitizeArticleHtml } from "../lib/html-sanitize.js";
import { uploadFindings, type UploadArticle, type UploadFinding } from "../lib/journal-upload-checks.js";
import type { IssueImportPlan } from "./journal-import.js";
import { extractPdfText } from "./pdf-text.js";

/**
 * The integrity checks on an issue about to be published, read from the
 * build's own folder: each article's HTML (sanitised, as the import stores it),
 * its JATS metadata, and the text layer of its PDF galley.
 *
 * Runs in the Publish step's dry run (`GET /api/journal/issue-builds/[id]/publish`),
 * once per build. An unreadable file is one article without those checks,
 * never a failed dry run: the findings are an aid, not a gate.
 */
export async function issueUploadFindings(plan: IssueImportPlan): Promise<Map<number, UploadFinding[]>> {
  const articles: UploadArticle[] = [];
  for (const a of plan.articles) {
    const html = a.files.html ? await readFile(a.files.html, "utf8").catch(() => null) : null;
    const pdf = a.files.pdf
      ? await readFile(a.files.pdf)
          .then((b) => extractPdfText(new Uint8Array(b)))
          .then((t) => t.pages)
          .catch(() => null)
      : null;
    articles.push({
      order: a.order,
      title: a.jats.title,
      subtitle: a.jats.subtitle,
      authors: a.jats.authors.map((x) => x.name),
      abstract: a.jats.abstract,
      bodyHtml: html == null ? null : sanitizeArticleHtml(html),
      references: a.jats.references.map((r) => r.raw),
      section: a.section,
      firstPage: a.jats.firstPage,
      lastPage: a.jats.lastPage,
      pdfPages: pdf,
    });
  }
  return uploadFindings(articles, { volume: plan.volume, number: plan.number });
}
