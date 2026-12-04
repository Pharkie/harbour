# Making a journal issue

Turns a whole-issue PDF into the folder `scripts/ops/import-issue.ts` publishes:
one PDF, one JATS XML and one HTML galley per article, plus `issue.pdf` and
`cover.jpg`. Python, file in and file out. Nothing here talks to OJS, or to
Harbour's database, or to any server.

It began as the backfill scripts of the `pharkie-ojs-plugins` repository.

**Licence note.** The pipeline reads and splits PDFs with PyMuPDF, which is
licensed AGPL-3.0 (or commercially). It is not bundled with Harbour; the
pipeline imports it and, run as a network service (`server.py`), is bound by
the AGPL for whoever runs that service.

## Setup, once

Python 3.15, what the box's `harbour-pipeline` container runs (`Dockerfile.pipeline`,
`python:3.15-slim`) and what CI's pipeline tests run. `bun run test:pipeline` makes
the venv itself from `python3.15` when it is missing; a venv made from an older
Python by hand is replaced with `python3.15 -m venv --clear scripts/pipeline/.venv`.

```bash
python3.15 -m venv scripts/pipeline/.venv
scripts/pipeline/.venv/bin/pip install -r scripts/pipeline/requirements.txt
```

Then point `scripts/pipeline/private` at the journal data. Issue PDFs and
article text are copyrighted and are not in this repository; they live in a
separate private checkout, and `private/` is gitignored:

```bash
ln -s /path/to/your/journal-data/backfill scripts/pipeline/private
```

It needs `input/` (whole-issue PDFs, named `<vol>.<iss>.pdf`), `output/` (one
folder per issue) and `authors.json` (the name registry). A plain directory with
those three works just as well as a symlink.

### Where the PDFs are

A corpus's PDFs (print issues in `input/`, split articles in `output/<issue>/`)
are not files in it: a corpus repository holds none in git, and an older checkout
may have them as Git LFS files. They are listed in its
manifest, `pdfs.sha256` (`<sha256>  input/37.2.pdf`, paths relative to the
corpus root), with the bytes in the store, `$SEA_JOURNAL_PDFS/store/<sha256>.pdf`
(default `~/dev/SEA/journal-pdfs`). Where the manifest lists a path it wins over a
file there. Every stage reads either: it keeps the PDF's place in the corpus
(outputs are named after it) and opens it through `lib.corpus.locate_pdf`. A PDF
that should be there and is not, or is an LFS pointer never pulled, stops the
stage with its path and hash; nothing skips it. A new or re-cut PDF is added with
the corpus repository's own add-PDF tool (it stores the file, uploads it to object
storage and writes the manifest line). From the shell,
`$PY lib/corpus.py locate private/input/37.2.pdf` prints the file to open.

### Running against a different corpus

Every stage asks [`lib/corpus.py`](lib/corpus.py) where the corpus is, and the
answer is `HARBOUR_PIPELINE_CORPUS` or, unset, the `private/` above — so nothing
in this README changes on a laptop.

```bash
HARBOUR_PIPELINE_CORPUS=/work/<buildId> $PY html_pipeline/pipe4_extract_citations.py --extract --volume 37.2
```

This exists so each server-side build can work in its own directory.
Eight files used to hard-code `private/`; `tests/test_corpus.py` now parses every
stage and fails if any of them builds a path out of the word again — which is how
two of the eight were found in the first place.

🛑 **`authors.json` is state, not configuration.** `split4_normalize_authors.py`
writes back to it as new authors are published, so it belongs to the corpus and
follows it: point the variable somewhere else and the registry moves with it,
which is what you want for a build and emphatically not what you want if you
meant to update the real one.

## Running an issue

Every stage takes the issue's `toc.json` and is safe to re-run. Substitute the
issue you are publishing for `37.2` throughout.

```bash
cd scripts/pipeline
PY=.venv/bin/python
ISSUE=private/output/37.2/toc.json
```

**1. Derive `toc.json`, then check it.** The contents page of the issue holds
almost the whole file, so it is read off the PDF rather than typed:

```bash
$PY derive_toc.py private/input/37.2.pdf -o private/output/37.2/toc.json
$PY validate_toc.py $ISSUE
```

**It writes a DRAFT, and the checking is the step — not a formality.** Read every
`check:` line it prints, and read the table of contents against the printed
issue.

Measured over the last ten issues, **excluding the individual book reviews,
which the contents page does not list at all** (200 published entries, of which
48 are those reviews):

| | |
|---|---|
| entries found | **152 of 152** |
| first page | **152 of 152** |
| last page | 151 of 152 |
| titles | 150 of 152 |
| bylines | 131 of 152 — but **20 of the 21 misses are editorials**, which print no byline, so one byline in 152 is genuinely wrong |

🛑 **The denominator is the point.** An earlier version of this scoreboard said
"every article found" against a denominator that quietly excluded the entry the
deriver was dropping, which is how a scoreboard flatters itself. Reviews are
excluded because they are genuinely not on the contents page; nothing else is.
That is a good draft and it is not a substitute for looking.

Three things it does not derive, by design, and you fill in by hand:

- **The editorial's authors** — the issue's editors, not a fact about the PDF.
- **The individual book reviews** — the contents page lists "Book Reviews" as one
  line. It tells you the page they start on; each review still needs its
  `book_title`, `book_author` and `book_year`, and `validate_toc.py` will refuse
  the file until they have them.
- **ORCIDs**, which come from the authors. Abstracts and keywords are not here
  either, but you do not add them: `pipe2_postprocess.py` extracts those from
  each article's body once the issue is split.

It **refuses** anything that is not a current-template issue — a PDF that is not
an issue, a scan with no text layer, or one of the two retired contents-page
layouts — and writes nothing rather than a plausible file with most of the issue
missing. Back issues are already published, so only the current template is read;
write `toc.json` by hand for an old one.
The schema is the one `derive_toc.py` writes.

**2. Split the issue PDF into one PDF per article.**

```bash
bash split_pipeline/split_issue.sh private/input/37.2.pdf
```

Preflights the PDF, splits it on the page ranges, checks each split PDF's first
page carries the title `toc.json` claims, and normalises author names against
the registry. A title mismatch means a page range is wrong; fix `toc.json` and
run it again before going any further.

**3. Read the text layer into HTML.**

```bash
$PY html_pipeline/pipe1d_layout_html.py $ISSUE --audit   # check the model fits
$PY html_pipeline/pipe1d_layout_html.py $ISSUE           # write .raw.html
$PY html_pipeline/pipe2_postprocess.py  $ISSUE           # write .post.html
```

`pipe1d` reads the PDF's own text layer against a layout model tuned to the
journal's InDesign template. `--audit` checks every assumption it makes and
fails loudly rather than producing quiet nonsense; run it first. Hand-corrected
HTML is never regenerated — an article marked `_manual_html` in `toc.json` is
skipped even with `--overwrite`.

**4. Build the JATS, which is the archival record.**

```bash
$PY html_pipeline/pipe3_generate_jats.py     $ISSUE
$PY html_pipeline/pipe4_extract_citations.py --extract --volume 37.2
$PY html_pipeline/pipe4b_match_dois.py       --volume 37.2 --email you@example.com
```

`pipe3` writes one JATS 1.3 file per article and reflows paragraphs the
extractor broke at PDF line wraps. `pipe4` pulls the reference list, endnotes
and author bios out of the body into JATS back matter. `pipe4b` matches those
references against Crossref and writes the DOIs it finds; it caches to
`doi_matches.json`, so skip it while you are still iterating on the text and run
it once the references are settled.

🛑 **Run these three as a block, and never `pipe4` on its own.** `pipe3` rewrites
the JATS from scratch, putting references back in the body and clearing the
citations; `pipe4` expects exactly that state. Run `pipe4` again over
already-extracted JATS and it finds an empty body, re-derives the back matter
from what is left, and on 37.2 that cost one article four of its ten references.
**The issue total was unchanged, because another article gained exactly four** —
so check per-article counts, never the total:

```bash
$PY - <<'EOF'
import json, os
from xml.etree import ElementTree as ET
toc = json.load(open('private/output/37.2/toc.json'))
for a in toc['articles']:
    f = os.path.splitext(a['split_pdf'])[0] + '.jats.xml'
    print(f"{len(ET.parse(f).findall('.//{*}ref')):>4}  {os.path.basename(f)}")
EOF
```

**5. Render the reading galley, and the issue-level files.**

```bash
$PY html_pipeline/pipe5_galley_html.py    $ISSUE
$PY html_pipeline/pipe9_issue_files.py    $ISSUE
$PY lib/doi_validate.py                   private/output/37.2
```

`pipe9` writes `issue.pdf` (the source PDF re-saved smaller) and `cover.jpg`
(its first page). `doi_validate` is a guard, not a generator: it catches
malformed DOIs and DOI links that run into the following word, both of which
have reached the live journal and Crossref's failed-resolution report.

**Check the build against print before publishing.** From the repository root,
with the build under a folder laid out as `<dir>/backfill/output/<issue>/`:
`bun scripts/dev/journal-audit/gate.ts --built=<dir>` lists every
high-confidence difference from the printed PDF (lost passages, paragraphs run
together, a reference list left in the body, and the like), the same ruler the
archive's corrections were made with. Poems come out one paragraph per stanza with a line break
per line.

**6. Publish it.**

```bash
cd ../..
bun scripts/ops/import-issue.ts scripts/pipeline/private/output/37.2
bun scripts/ops/import-issue.ts scripts/pipeline/private/output/37.2 --commit \
  --editors="Ada Editor, Ben Editor"
```

The dry run prints the whole table of contents. Read it against the printed
issue before committing. See `docs/journal-publishing.md`.

**Also publishing to an OJS site?** Publish to Harbour first, write Harbour's
DOIs into the JATS, then run `pipe6`/`pipe7` from `pharkie-ojs-plugins` over
the same folder. Skip the DOI step and the article gets a second DOI from OJS.

## Restoring print's words in back issues

The back issues' web text was transcribed from page images by an LLM, which
sometimes wrote a plausible word for the printed one. Print is the authority,
so `html_pipeline/correct_print_words.py` aligns each article's JATS and
galley against the PDF's text layer and takes print's word where they differ,
changing words only: markup, notes, references and front matter stay as they
are. It reports by default and edits with `--write`; every change and every
place it declined goes to CSV, and the rules are in its docstring.

```bash
$PY html_pipeline/correct_print_words.py private/output/3[0-6].*/toc.json --log-dir /tmp/words
```

Use it only where the PDF has a real text layer: the InDesign issues (23.2
on) and the Word-exported ones (1, 3–5, 7.1–12.2, 15.1–23.1), whose text
layer runs words together, breaks them with spaces and maps Greek through
symbol fonts; the rules allow for that. The scanned issues (2, 6.1, 6.2,
13.1–14.2) have an OCR text layer, so they run with `--scanned`: each page is
read again by Apple's Vision (macOS, `pip install pyobjc-framework-Vision`)
and a change is made only where both readings agree. `--reading-cache <dir>`
keeps the second readings; `--accept <csv>` takes differences checked by eye
against the page image. Where print's word is no word and the web's is, the
web's stays, listed as `kept-online`.

## References as fields

`lib/references.py` reads each reference's raw text into fields (author, year,
title, container, volume, pages, place, publisher and the rest), each a span of
the text, with a kind, a confidence and `placed`. Design and measurement:
`docs/journal-references.md` and `eval/references/REPORT.md`.

```bash
export HARBOUR_PIPELINE_CORPUS=<corpus>          # output/<issue>/NN-slug.jats.xml, pdfs.sha256
$PY references_run.py --issue 37.2 --hints ../../site/sea/journal-references.json
$PY references_run.py --crossref-cache <dir> --fetch     # also asks Crossref, once per DOI, politely
$PY references_eval.py eval/references/truth_heldout50.txt ...   # accuracy per field
```

It writes `NN-slug.refs.json` beside each JATS. The files are committed with the
corpus. Harbour reads them with `scripts/ops/apply-reference-fields.ts`.

## Running it as a service

[`server.py`](server.py) is the same stages behind a small HTTP API, so Harbour
can drive them and the office publishes an issue from a browser instead of a
terminal. The server and its token are described under "Running it as a service".

```bash
HARBOUR_PIPELINE_TOKEN=$(openssl rand -hex 32) \
HARBOUR_PIPELINE_WORK=/tmp/harbour-builds \
HARBOUR_PIPELINE_REGISTRY=$PWD/private/authors.json \
  .venv/bin/python server.py
```

| | |
|---|---|
| `GET /health` | liveness and the stage list; the only route needing no token |
| `GET /builds/<id>` | status, with each stage's exit code and verbatim log |
| `POST /builds/<id>/stages/<stage>` | start a stage; returns `202` at once |
| `GET /builds/<id>/toc` · `PUT` | read the `toc.json`, or replace it |

Stages, in order: **derive · validate · split · extract · jats · crossref ·
galleys**. Each build gets its own directory under the work root, laid out as a
corpus, so `HARBOUR_PIPELINE_CORPUS` points the stages at it.

🛑 **It refuses to start without `HARBOUR_PIPELINE_TOKEN`**, and every route
except `/health` needs it. A container network is shared with whatever else runs on it, so
"internal network" is not a security boundary here.

Three things it does deliberately, each written up at the call site:

- **`pipe3` and `pipe4` are one stage.** Running `pipe4` alone over
  already-extracted JATS silently loses references, and the issue total does not
  change because another article gains what one lost.
- **One build at a time.** `split4` writes back to `authors.json`, so two builds
  would race on the registry and the loser's new authors would vanish.
- **The registry is copied into each build, not shared.** A build should not
  edit the office's registry until somebody has looked at what it did.

**It implements no stage itself** — it shells out to the commands above. That is
what keeps "download the working folder and finish it on a laptop" a real escape
hatch rather than a claim.

## Things that will catch you

**Articles arrive with no DOI, and that is right.** Harbour mints and deposits
DOIs itself, after import — `src/services/doi.ts`. `pipe3` preserves a
DOI already present in an existing JATS file, so regenerating a published issue
does not lose one.

**`pipe1d` is the only extractor here.** `pipe1`, `pipe1b` and `pipe1c` sent
page images to Claude, Gemini and Claude-with-text — they existed for scanned
back issues, where there is no text layer to read. Every issue from here on is
born-digital, so `pipe1d` is the whole story and the API-key stages did not come
across.

**`toc.json` records `split_pdf` relative to the repository root**, which is why
paths written before the move do not resolve now. Nothing breaks: `lib/paths.py`
looks for the PDF beside the `toc.json` that describes it, which is where it has
always been, and counts it there when the corpus's manifest lists it.

**The galley is a fragment, and carries no reference list.** Harbour renders
References from its own citations table and injects the galley into the page
with `set:html`, so a `<ref-list>` would print the references twice and a
`<html>` wrapper would be stripped. This was OJS's convention first, and it
turned out to be Harbour's for its own reasons.

## What is not here

`pipe6_ojs_xml` (OJS Native XML), `pipe7_import.sh`, `pipe8_restore` (OJS
submission ids), `pipe9b`/`pipe9c` (write to the OJS database), `pipe10_verify`,
`pipe11`/`pipe12` (DOIs), `pipe13` (reindex). Every one of them either talks to
OJS or has a replacement in Harbour. `scripts/ops/import-issue.ts` is the
delivery now, `src/services/doi.ts` is the DOIs, and search is Postgres.

The three helpers `pipe3` used to import from `pipe6` — `parse_date`,
`split_author_name` and `SECTIONS` — are in [`lib/issue_meta.py`](lib/issue_meta.py).
That import was the last code-level tie to the OJS module.

## Tests

```bash
bun run test:pipeline
```

That is pytest in `.venv`, which it makes first if the checkout has none, and
`bun run verify` runs it (`--fast` and CI included). Some tests skip when
`private/` is not linked: they want a real issue in `private/output/18.1` or
`private/input/37.2.pdf` (a file, or listed in the manifest). A skip there is the corpus missing, not a failure, and
a gate's checkout never has it; the parser's own tests carry their fixtures
inline and always run. None of them touches the network.

The tests for `pipe6` and `pipe9b` stayed behind; `test_generate_xml.py` was
split, and its JATS half is `tests/test_generate_jats.py`.
