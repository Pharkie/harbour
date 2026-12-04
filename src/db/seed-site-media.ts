import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PDFDocument, StandardFonts } from "pdf-lib";

import { NEWSLETTER_COVERS_FOLDER_ID, NEWSLETTER_COVERS_FOLDER_NAME, NEWSLETTER_FOLDER_ID, NEWSLETTER_FOLDER_NAME, NEWSLETTER_NAME } from "../lib/newsletter-archive.js";
import { SITE_DOCUMENTS } from "../lib/site-documents.js";
import { DOCUMENT_CATEGORIES, type DocumentCategory } from "../lib/site-blocks.js";
import { saveIssuePages } from "../services/newsletter-archive.js";
import { allText, extractPdfText } from "../services/pdf-text.js";
import { siteFilePath } from "../services/site-files.js";
import {
  ensureFolder,
  ensureFolderById,
  folderNameForCategory,
  getFileForServing,
  listDocuments,
  listFiles,
  listFolders,
  listImages,
  uploadFile,
} from "../services/site-media.js";

/**
 * Put the Society's published files into the Website → Files library.
 *
 * The page content ships as SQL (migration 20260822T230018) and carries no
 * bytes, because a PDF is an object in storage rather than a row. So a database
 * that has only run the migrations has the pages and none of their files: the
 * two governance pages list nothing, /sea-dialogues shows six gaps where the
 * covers go, /about/history has no photograph. Nothing errors, so the gap is
 * easy to miss.
 *
 * Called by the seed, and by the two migrate scripts that put the same content
 * on a real box. One implementation, so dev, CI and prod cannot disagree.
 *
 * Idempotent: the library refuses bytes it already holds.
 */

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/**
 * 🛑 THE IDS ARE PINNED, AND THEY HAVE TO BE. A page body refers to its
 * picture by uuid, and the page content that cites these ids ships as fixed
 * SQL. A database that minted fresh ids would get seven pictures pointing at
 * nothing, silently. `uploadImage` takes an optional `id` for this and for
 * nothing else; the HTTP route builds its input field by field, so an uploader
 * cannot choose one.
 *
 * The alt text is here rather than on the pages because the pages carry a
 * caption and never an alt, so this is the only description a reader gets.
 */
export const SITE_IMAGES = [
  {
    id: "5f007c06-1b65-46a1-bbd3-2b84be9591e1",
    source: "dialogues/madness-and-wisdom.jpg",
    title: "Dialogues on Madness and Wisdom",
    alt: "Front cover of Dialogues on Madness and Wisdom",
  },
  {
    id: "6de9ba60-15ad-452c-b5e3-c09141f85098",
    source: "dialogues/creativity.jpg",
    title: "Dialogues on the Place of Creativity in Existential Therapy",
    alt: "Front cover of Dialogues on the Place of Creativity in Existential Therapy",
  },
  {
    id: "b93c262b-10a4-41df-967b-5a5b127a5dba",
    source: "dialogues/supervision.jpg",
    title: "Dialogues on the Relationship in Existential Supervision",
    alt: "Front cover of Dialogues on the Relationship in Existential Supervision",
  },
  {
    id: "1b4fa53c-5f75-4f6d-8e7d-31a0e20e572e",
    source: "dialogues/daseinsanalysis.jpg",
    title: "Dialogues on the renaissance of Daseinsanalysis",
    alt: "Front cover of Dialogues on the renaissance of Daseinsanalysis",
  },
  {
    id: "4e192fab-f05c-43d8-89fb-6a0e52cd82fe",
    source: "dialogues/search-for-meaning.jpg",
    title: "Dialogues on the search for meaning in Existential Therapy",
    alt: "Front cover of Dialogues on the search for meaning in Existential Therapy",
  },
  {
    id: "bc4c77ac-e963-47c6-bc11-092bbbb3acfc",
    source: "dialogues/soul.jpg",
    title: "Dialogues on the soul of Existential Therapy",
    alt: "Front cover of Dialogues on the soul of Existential Therapy",
  },
  {
    id: "a3693f07-1d2a-4e8e-8726-44833eba4992",
    source: "photos/kingsley_hall.jpg",
    title: "Kingsley Hall, Bow",
    // The caption on the page credits the photographer; the alt describes the
    // building, because a screen reader gets the caption as text either way.
    alt: "Kingsley Hall in Bow: a white four-storey building with tall windows and a stepped roofline",
  },
] as const;

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// A script has no session; the service still wants an actor for the audit trail.
const actor = { role: "superadmin" as const };

type Report = { added: number; skipped: number; total: number };
type Log = (line: string) => void;

const quiet: Log = () => {};

/** Was this thrown because the bytes are already there? */
function isDuplicate(e: unknown): boolean {
  return (e as Error).message.includes("already in the library");
}

/**
 * The folder each of the Society's three document kinds goes in.
 *
 * A kind is a FOLDER, so this resolves one by name and creates it if it is
 * not there. The migration inserts the same four folders, but `resetDb()`
 * truncates them in the integration suite and a fresh database is not the only
 * thing this runs against, so it has to stand on its own rather than assume.
 */
async function folderIds(): Promise<Record<DocumentCategory, string>> {
  const entries = await Promise.all(
    DOCUMENT_CATEGORIES.map(async (c) => [c, (await ensureFolder(actor, folderNameForCategory(c))).id] as const),
  );
  return Object.fromEntries(entries) as Record<DocumentCategory, string>;
}

export async function importSiteDocuments(log: Log = quiet): Promise<Report> {
  let added = 0;
  let skipped = 0;
  const folders = await folderIds();
  for (const doc of SITE_DOCUMENTS) {
    const path = siteFilePath(doc.href.replace(/^\//, ""), appRoot);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch {
      log(`MISSING  ${doc.href} — listed in site-documents.ts, not on disk`);
      continue;
    }
    const mime = MIME[doc.format];
    if (!mime) {
      log(`SKIP     ${doc.title} — no mime for .${doc.format}`);
      continue;
    }
    try {
      const saved = await uploadFile(actor, {
        // Absent for all but the two a page links by href — see the `id` note in
        // lib/site-documents.ts. `uploadFile` falls back to a random uuid.
        id: doc.id,
        bytes,
        mime,
        filename: doc.href.split("/").pop()!,
        title: doc.title,
        folderId: folders[doc.type],
        year: doc.year ?? null,
      });
      log(`added    ${doc.type.padEnd(8)} ${saved.title}  →  ${saved.filename}`);
      added++;
    } catch (e) {
      if (isDuplicate(e)) {
        log(`skipped  ${doc.title}`);
        skipped++;
      } else {
        log(`FAILED   ${doc.title} — ${(e as Error).message}`);
      }
    }
  }
  return { added, skipped, total: (await listDocuments()).length };
}

/** The Journal's own folder, which the journal_files_folder migration makes on a real database. */
const JOURNAL_SEED_FOLDER = "3d8a5e12-7c49-4b60-9f21-a4e1c7b05d38";

export async function ensureJournalFolder(): Promise<void> {
  // The migration may have made it already (a re-seed on a migrated database).
  if ((await listFolders(actor)).some((f) => f.system && f.name.toLowerCase() === "journal")) return;
  await ensureFolderById(actor, { id: JOURNAL_SEED_FOLDER, name: "Journal", systemKey: "journal" });
}

export async function importSiteImages(log: Log = quiet): Promise<Report> {
  let added = 0;
  let skipped = 0;
  // "Images" is the folder the migration filed the existing pictures into, so
  // dev and prod start in the same shape. They are files like any other and the
  // Society can move them out.
  const images = await ensureFolder(actor, "Images");
  for (const image of SITE_IMAGES) {
    const path = siteFilePath(image.source, appRoot);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch {
      log(`MISSING  public/${image.source} — a page cites ${image.id} and the file is not there`);
      continue;
    }
    try {
      const saved = await uploadFile(actor, {
        id: image.id,
        bytes,
        mime: "image/jpeg",
        filename: image.source.split("/").pop()!,
        title: image.title,
        alt: image.alt,
        folderId: images.id,
      });
      log(`added    ${saved.title}  →  ${saved.filename}`);
      added++;
    } catch (e) {
      if (isDuplicate(e)) {
        log(`skipped  ${image.title}`);
        skipped++;
      } else {
        log(`FAILED   ${image.title} — ${(e as Error).message}`);
      }
    }
  }
  return { added, skipped, total: (await listImages(actor)).length };
}

// ── The newsletter, in the archive search ─────────────────────────

/**
 * A SAMPLE issue, so a dev database has something to search.
 *
 * 🛑 THE 26 REAL ISSUES ARE NOT IN THE SEED AND NEVER WILL BE: 264 MB of
 * magazine has no business in git (the newsletter archive notes), and
 * a worktree's uploads directory starts empty. Without this, every surface that
 * shows a Circular result is untestable on a laptop: the page renders the
 * article results and no second block, indistinguishable from a broken feature.
 *
 * So one issue is BUILT here rather than copied: a small real PDF with a real
 * text layer, generated by pdf-lib and read back by the same extractor the
 * indexer uses. That makes the seed exercise the whole path (generate → upload
 * → extract → index → search) rather than inserting a row of text and calling
 * it indexed.
 *
 * 🛑 IT SAYS "SAMPLE" IN ITS TITLE. It is listed on the archive page
 * beside whatever real issues a maintainer has imported, and a plausible-looking
 * "October 2025" would be a fabricated back issue of a real magazine sitting in
 * a screenshot. The date is deliberately outside the real archive's range too.
 */
const SAMPLE_ISSUE_ID = "0f4d4b02-6c1b-4b6d-9a4b-1d9d0c2b6f31";
const SAMPLE_ISSUE_TITLE = `${NEWSLETTER_NAME}, Sample issue (dev only)`;

/**
 * `haecceity` appears in NO seeded article, so a search for it on a laptop
 * shows the Circular's results block on its own. Do not tidy the prose.
 *
 * 🛑 AND THE PAGES CARRY REAL PARAGRAPHS, NOT ONE LINE EACH. `looksLikeTextLayer`
 * refuses anything under 200 characters a page, because that is how a SCAN
 * announces itself. The fix for a thin sample is a denser sample, never a
 * weaker threshold: a real issue runs to about 4,000 characters a page.
 */
const SAMPLE_ISSUE_PAGES = [
  `${NEWSLETTER_NAME}, Sample issue. This is a sample issue generated by the development seed so that the archive search has something to find on a laptop. It is not a real back issue of the magazine, and no part of it was written by or for the Society. The twenty-six real issues run from April 2012 to April 2025 and are imported separately; they are 264 MB of magazine and are deliberately not in this repository.`,
  `From the editor. The vice-chair reports on the work of the subcommittee over the past six months, and thanks the webmaster for the redesign of the members' area. Notices of forthcoming lectures, reading groups and the annual conference appear at the back of every issue, together with the training organisations' announcements and the small advertisements.`,
  `A note on haecceity. Haecceity is the thisness of a particular thing: not what kind of thing it is, but that it is this one and no other. It is an awkward word and a useful one, because it names what a therapist is asked for by the person actually in the room, as against the person their presentation would suggest. The general case is a comfort and a way of not looking.`,
  `Book reviews. Members are invited to propose reviews to the editor. Reviews run to about a thousand words and should say what the book is for as well as whether it succeeds. Books received are listed each issue; a reviewer keeps the copy.`,
  `Advertisements are accepted at the editor's discretion and are charged at the rates published on the Society's website. Publication of an advertisement does not imply endorsement of the products or services advertised, and the Society accepts no responsibility for them. Copy for the next issue should reach the editor by mid-February and mid-August respectively.`,
];

/** Build the sample issue's PDF. One page per line, so `pageCount` is a real
 *  count of real pages rather than a number written down. */
async function sampleIssuePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const line of SAMPLE_ISSUE_PAGES) {
    // A4, the size every real issue declares as its TrimBox.
    const page = doc.addPage([595, 842]);
    page.drawText(line, { x: 48, y: 760, size: 12, font, maxWidth: 499, lineHeight: 16 });
  }
  return doc.save();
}

/**
 * Index every PDF in the newsletter folder, so the archive search can
 * find them.
 *
 * 🛑 IT INDEXES WHAT IS THERE, not what it put there. A maintainer who has run
 * the archive import script against a real pull off
 * The old WordPress host has 26 real issues in this folder, and a re-seed must index those
 * too — not skip them because it recognises only its own sample. This is the
 * same rule the archive indexing script follows on the box, and
 * the reason the sample is only added when the folder holds no PDF at all.
 *
 * Idempotent. Cheap: the sample is five pages, and even all 26 real issues
 * extract in under four seconds.
 */
export async function indexNewsletterArchive(log: Log = quiet): Promise<Report> {
  const folder = await ensureFolderById(actor, {
    id: NEWSLETTER_FOLDER_ID,
    name: NEWSLETTER_FOLDER_NAME,
    membersOnly: true,
    systemKey: "newsletter-archive",
  });
  // The covers' folder too: the Circular editor adds a cover beside each issue.
  await ensureFolderById(actor, { id: NEWSLETTER_COVERS_FOLDER_ID, name: NEWSLETTER_COVERS_FOLDER_NAME, systemKey: "newsletter-covers" });

  const pdfsIn = async (): Promise<{ id: string; title: string }[]> =>
    (await listFiles(actor, { folderId: folder.id })).filter((f) => f.contentType === "application/pdf");

  if ((await pdfsIn()).length === 0) {
    try {
      await uploadFile(actor, {
        id: SAMPLE_ISSUE_ID,
        bytes: await sampleIssuePdf(),
        mime: "application/pdf",
        filename: "sample-issue.pdf",
        title: SAMPLE_ISSUE_TITLE,
        folderId: folder.id,
        // No year: a file with one renders as "2025 Sample issue" and re-sorts
        // the folder by year, which cannot separate April from October. The
        // archive orders on sortOrder — see lib/newsletter-archive.ts.
        year: null,
      });
      log(`added    ${SAMPLE_ISSUE_TITLE}`);
    } catch (e) {
      if (!isDuplicate(e)) throw e;
    }
  }

  let added = 0;
  let skipped = 0;
  for (const file of await pdfsIn()) {
    const stored = await getFileForServing(file.id);
    if (!stored) {
      // A row is a claim about the database, not about storage: emptying the
      // uploads directory with the rows in place leaves the library listing
      // issues whose bytes are gone. Skipped rather than fatal — a seed that
      // died here would make a half-wiped uploads directory unrecoverable.
      log(`MISSING  ${file.title} — the row is there, the file is not`);
      skipped++;
      continue;
    }
    const extracted = await extractPdfText(stored.bytes);
    await saveIssuePages(file.id, extracted.pages);
    log(`indexed  ${file.title} — ${extracted.pages.length} pages, ${allText(extracted).length.toLocaleString()} chars`);
    added++;
  }
  return { added, skipped, total: added };
}
