import { KNOWN_GAPS } from "../lib/journal-export.js";
import { isoTimestamp, type FileDef } from "../lib/export-format.js";
import { JOURNAL_TITLE, ORG_SHORT_NAME } from "../lib/org.js";

// The README inside the journal export.
//
// 🛑 ITS READER IS A STRANGER WITH A PROBLEM. Not a developer, not somebody who
// has read our documentation: a trustee or an editor who has been handed 36
// years of a journal and has to get it online somewhere else, possibly because
// nobody is maintaining Harbour any more. Everything here is written for that
// person, and the things that will otherwise cost them a day each are said
// early and plainly.
//
// It is deliberately NOT a tour of the archive — the file list does that. It
// covers the things a reader cannot work out for themselves: that the DOIs have
// a deadline, what the data does not contain, why the filenames look flattened,
// and what the routes out actually are.

export type JournalReadmeInput = {
  now: Date;
  base: string;
  counts: Record<string, number>;
  files: readonly FileDef[];
  issues: number;
  articles: number;
  openAccess: number;
  fileBytes: number;
  fileCount: number;
  earliest: string;
  latest: string;
  doiPrefix: string;
  issnOnline: string;
  crossrefFiles: string[];
  crossrefUrlCount: number;
  journalDir: string;
};

const gb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

export function buildJournalReadme(i: JournalReadmeInput): string {
  const n = (v: number): string => v.toLocaleString("en-GB");
  const contents = i.files.map((f) => `- \`${f.path}\` — ${f.purpose}`).join("\n");
  const gaps = KNOWN_GAPS.map((g) => `**${g.gap}.** ${g.detail}`).join("\n\n");
  const crossref = i.crossrefFiles.length
    ? i.crossrefFiles.map((f) => `- \`${f}\``).join("\n")
    : "- (none — no DOI in this journal has been deposited with Crossref yet)";

  return `# ${JOURNAL_TITLE} — the journal, exported from Harbour

Taken ${isoTimestamp(i.now).slice(0, 16).replace("T", " ")} UTC from ${i.base}

${n(i.issues)} issues and ${n(i.articles)} articles, ${i.earliest} to ${i.latest}. ISSN ${i.issnOnline || "—"}, DOI prefix ${i.doiPrefix || "—"}.

## Everything is in this one file

The spreadsheets and the article files are in here together: ${n(i.fileCount)} PDFs,
JATS XML files and issue covers, about ${gb(i.fileBytes)} of them, alongside the
catalogue that describes them.

\`file-manifest.csv\` is what joins the two. Every row has the file's original key
on the server (\`journal/…\`) and the name it has here
(\`${i.journalDir}/Vol-37-No-2-2026/01 Title - Author.pdf\`), so you can check nothing
is missing, and match any file back to its article without opening it.

## What is in it

${contents}
- \`reference/data-dictionary.csv\` — every column of every file above, explained. Generated from the same definitions that produced the files, so it cannot describe them wrongly.
- \`reference/counts.csv\` — row counts, so you can prove nothing was dropped.
- \`reference/tables/*.ndjson\` — the same records verbatim, one file per database table, for whoever wants the unflattened version.

## Where this can go

Every route below is driven from this one file. That is deliberate — the archive
is not shaped for a particular destination, because nobody knows today which one
it will be.

1. **The Internet Archive**, one item per issue. An afternoon, free, permanent
   and citable. The lowest-effort ending that is still a real one.
2. **A static website of PDFs**, generated from \`articles.csv\`. A day for
   somebody technical, nearly free to host, nothing to keep patched — and the
   DOIs can be repointed at it, which is what makes it an ending rather than a
   parking space.
3. **OJS** — including PKP's hosting tier for journals that have stopped
   publishing. PKP's own \`articleImporter\` plugin wants a
   \`volume/issue/article/version\` tree with one JATS XML and one PDF per article;
   somebody with the Harbour repository can produce exactly that with
   \`bun scripts/ops/export-journal-archive.ts\`, or rearrange the
   folders in this archive by hand using \`file-manifest.csv\`. Being OJS again
   also re-opens the free PKP Preservation Network, which is not available while
   the journal runs on Harbour.
4. **Janeway**, which is JATS-native. It can also import directly from an
   OAI-PMH feed, and Harbour serves one at \`${i.base}/oai\` — untested against a
   real harvester, and it carries catalogue records only, no full text.

There is deliberately no OJS "native XML" file in this archive. PKP's native
format is tied to the OJS version that wrote it — a file exported from 3.4 will
not import into 3.5 — so an exporter for it would need re-testing against every
future release. The JATS is the durable thing, and the ${ORG_SHORT_NAME} has it for the whole
back catalogue, which is unusual for a journal this size.

## The DOIs have a deadline, and nothing else here does

${n(i.crossrefUrlCount)} DOIs currently resolve to pages on ${i.base}. If the journal moves
and those DOIs are not repointed, every one of them breaks — and if the
Society's Crossref membership lapses first, they can **never** be repointed. A
former member's DOIs keep resolving to whatever URL was last registered, but the
former member can no longer change anything.

So the last useful act of a Crossref membership is uploading this file:

${crossref}

Upload at Crossref's admin tool → Submissions → Upload, type "Bulk URL Update".
Do it **before** cancelling anything, and regenerate it against the new home
first:

\`\`\`
bun scripts/ops/export-crossref-urls.ts --base-url=https://the-new-home.example
\`\`\`

## What Harbour does not hold

Say these out loud rather than letting you find them one at a time.

${gaps}

## Filenames are plain ASCII. The data is not.

Titles and author names in the CSVs are full UTF-8 — "Überwelt", "Ó Súilleabháin"
and typographic quotation marks are all intact and correct.

The **filenames** in the archive are flattened to plain ASCII, so "Ó Súilleabháin"
becomes "O Suilleabhain". That is not damage and not a bug: the \`unzip\` that
ships with macOS is a 2009 build that refuses to extract a file whose name is not
ASCII, and an archive a successor cannot open is not an archive. Colons and
question marks are removed for the same reason — Windows will not create a file
containing them.

The real title of every file is in \`articles.csv\`, joined by the path.

## The full text was produced by a second piece of software

Harbour stores the article PDFs, the JATS XML and the display HTML; it does not
create them. They are produced by a separate publishing pipeline, held in the
Society's \`pharkie-ojs-plugins\` repository, which converts each issue's PDF into
per-article files. A successor who wants to publish new issues needs that
repository as well as this data. A successor who only wants to preserve or
migrate what already exists needs nothing but this archive.

## Harbour cannot read this back

There is no import. Rebuilding a Harbour instance from this archive would be a
development job, and the archive is not designed for it — it is designed to be
read by other people's software. If Harbour itself is what you want back, use a
database backup instead.
`;
}
