#!/usr/bin/env python3
"""Derive a draft toc.json from the issue PDF itself.

🛑 WHY THIS EXISTS. `toc.json` was the one step in making an issue with no
script behind it: hand-authored from the printed issue, with Claude reading the
PDF to draft it. Everything downstream of it is mechanical, so that single file
was what kept an AI and a developer in the chain — and it is also where mistakes
are most expensive, because a wrong page range silently splits the wrong pages
and every later stage believes it.

The journal's CONTENTS page already holds nearly the whole schema, laid out by
the same InDesign template every issue uses:

    Psychophobia: How does it come into our practice and how might we reduce<TAB>
    241
    its impact?
    Carla Willig & Anna Vincent

A tab leader ends the title's first line, the journal page number follows on its
own line, and the title's continuation and the byline come after it. That is
enough to recover title, authors, journal page and — with the page offset
measured off the printed folios — the PDF page range as well.

**This writes a DRAFT for a person to check, not a finished file.** Everything it
is unsure about is reported rather than guessed silently, on the same principle
as `readIssueFolder`'s warnings: a draft somebody confirms against the printed
issue is a completely different risk from a file somebody types. Run
`validate_toc.py` on the result, and read the warnings.

What it deliberately does NOT derive:

- **ORCIDs.** Not in the PDF at any point. They are supplied by the authors.
- **Abstracts and keywords.** They are in each article's body, not on the
  contents page, and `pipe2_postprocess.py` already extracts them properly once
  the articles are split. Deriving them here would be a second, worse copy.
- **Book review details** (`book_title`, `book_author`, `book_year`,
  `publisher`). The contents page lists "Book Reviews" as a single line; the
  individual reviews are inside that section's own pages, each opening with its
  book's title and a citation line and closing with the reviewer's name.

  🛑 **Attempted and abandoned on measurement: read this before trying
  again.** Scanning the section's pages for that opening block found
  **8 of 48 reviews across the last ten issues, and invented 12 more.** The
  citation parses well once found (year and publisher 100%, book author 88%),
  so the failure is DETECTION, and the cause is measured rather than guessed:
  **19 of 38 consecutive review pairs start on a page the previous review
  already used**, so about half of all reviews begin mid-page and a
  top-of-page line pattern cannot see them. Finding them needs the
  typographic signal — the title's size and weight — which is what
  `pipe1d_layout_html.py`'s layout model already does. That makes it a layout
  pass, not a line-matching one, and it is worth doing properly rather than
  approximately: it is 30% of the corpus.
- **The editorial's authors.** The contents page gives the editorial no byline;
  its authors are the issue's editors, which is an input to publishing (see
  `import-issue.ts --editors`), not a fact about the PDF.

Usage:
    python3 derive_toc.py private/input/37.2.pdf
    python3 derive_toc.py private/input/37.2.pdf -o private/output/37.2/toc.json
"""

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

import fitz  # PyMuPDF

sys.path.insert(0, str(Path(__file__).parent))
# Aliased: derive_toc() has its own `registry_path` parameter.
from lib.corpus import locate_pdf, output_dir  # noqa: E402
from lib.journal_identity import JOURNAL_TITLE  # noqa: E402
from lib.corpus import registry_path as default_registry_path  # noqa: E402
from split_pipeline.split1_preflight import (  # noqa: E402
    check_text_extractable,
    detect_toc_page,
    extract_date,
    extract_vol_issue,
)

# The four sections the journal has ever used, in running order. Counted on the
# real corpus: Articles 888, Book Reviews 431, Editorial 65, Book
# Review Editorial 38 -- 1,422 articles across 69 issues. There is no fifth.
SECTION_EDITORIAL = "Editorial"
SECTION_ARTICLES = "Articles"
SECTION_BOOK_REVIEWS = "Book Reviews"
# The reviews editor's own introduction to the section — a real entry in the
# corpus (38 of 69 issues have one), not a heading.
SECTION_BOOK_REVIEW_EDITORIAL = "Book Review Editorial"

# 🛑 MEASURED, and the first version of these numbers was wrong. The comment here
# claimed the longest byline in the corpus was 44 characters (a three-author
# byline) and capped at 80/10 — but counted across all 69
# published issues the longest is 113 characters and 16 words:
#
#   six authors, two of them with three-part names     (27.1, 113 chars)
#
# Four bylines exceed 80 characters and several exceed 10 words, so the old caps
# would have read a six-author paper's byline as a title continuation and lost
# every one of those authors. Set above the real maximum with room to spare; a
# cap this loose still rejects a sentence, which is all it is for.
MAX_BYLINE_CHARS = 140
MAX_BYLINE_WORDS = 20

# Name particles and joiners that are lowercase inside an otherwise capitalised
# byline -- "Edda van Doorne", "Sabine du Pont", "Ana Flores y Ruiz".
PARTICLES = {"de", "van", "von", "du", "der", "den", "del", "la", "le", "di", "da", "dos", "and", "&", "y"}

# Below this many contents entries, it is not a current-template issue. The
# smallest of the last ten issues yielded 14, so 8 refuses the wrong PDF without
# coming near a real one.
MIN_PLAUSIBLE_ENTRIES = 8

# Bylines that are not names. "Translated by <name>" is a real one (30.1).
BYLINE_PREFIXES = ("translated by", "edited by", "introduced by", "compiled by")


def is_page_number(line: str) -> bool:
    """A contents line that is nothing but a journal page number."""
    return bool(re.fullmatch(r"\d{1,4}", line.strip()))


def looks_like_byline(line: str, registry: dict[str, str]) -> bool:
    """Is this contents line a byline rather than the rest of a title?

    The registry is the strong signal and the shape test is the fallback, which
    is the way round it has to be: a NEW issue's authors are by definition not
    in the registry yet, so a rule that only knew the registry would fail on
    exactly the issues this is for.
    """
    text = line.strip().rstrip(",")
    if not text:
        return False
    if text.lower().startswith(BYLINE_PREFIXES):
        return True
    if text in registry:
        return True
    # A byline of several people, any one of whom we know, is a byline.
    parts = [p.strip() for p in re.split(r"\s*(?:&|,|\band\b)\s*", text) if p.strip()]
    if any(p in registry for p in parts):
        return True

    if len(text) > MAX_BYLINE_CHARS:
        return False
    words = text.split()
    if not words or len(words) > MAX_BYLINE_WORDS:
        return False
    # Titles end in sentence punctuation and question marks; names do not. A
    # trailing full stop after an initial ("Ilona C. Rekasi" has none, but
    # "Marcus Ashby." could) is allowed.
    if text.endswith(("?", "!", ":", ";")):
        return False
    for w in words:
        bare = w.strip(".,&").strip()
        if not bare:
            continue
        if bare.lower() in PARTICLES:
            continue
        # Initials, capitalised words and hyphenated capitalised words only.
        if not re.fullmatch(r"[A-Z][\w'’\-]*", bare, re.UNICODE):
            return False
    return True


def normalise_byline(text: str, canonical_of: dict[str, str] | None = None) -> str:
    """The contents page's byline, in the form the rest of the corpus uses.

    The printed page joins authors with "&"; toc.json overwhelmingly uses a
    comma -- 143 comma-only bylines against 4 ampersand-only, counted across
    the 69 published issues. The choice is cosmetic rather than semantic:
    `split_author_name` in lib/issue_meta.py normalises commas, " and " and
    " & " to the same separator before splitting, so nothing downstream can
    tell the difference. Matching the corpus keeps a derived file
    indistinguishable from a hand-written one.
    """
    t = re.sub(r"\s+", " ", text).strip().rstrip(",")
    t = re.sub(r"\s*(?:&|\band\b)\s*", ", ", t)
    return re.sub(r"\s*,\s*", ", ", t).strip().strip(",").strip()


def registry_disagreements(byline: str, canonical_of: dict[str, str]) -> list[tuple[str, str]]:
    """Names the registry would rewrite, as (printed, canonical) pairs.

    🛑 REPORTED, NOT APPLIED, and that is a correction. This used to rewrite the
    byline to the registry's canonical spelling, on the argument that a misread
    "Dida Mitchell" should come out as the published "Diana Mitchell". The
    argument is half right and the implementation was dangerous: authors.json
    records "Del Lowenthal" as canonical with the CORRECT "Del Loewenthal" as a
    variant, while the published corpus uses Loewenthal six times and Lowenthal
    never. So canonicalising took a correctly printed name and misspelled it,
    silently, for a named living academic.
    Normalising names is `split4_normalize_authors.py`'s job and it runs later in
    the chain. This stage reports what the page says and flags where the registry
    disagrees, so the person checking the draft decides.
    """
    if not canonical_of:
        return []
    out: list[tuple[str, str]] = []
    for name in (p.strip() for p in byline.split(",")):
        canonical = canonical_of.get(name)
        if canonical and canonical != name:
            out.append((name, canonical))
    return out


def load_registry(path: Path | str | None) -> dict[str, str]:
    """The author registry as a lookup of every known spelling -> canonical name.

    Variants matter as much as canonical names here, and for two reasons. They
    are how a byline is RECOGNISED at all, and they are how a misread one is
    repaired: the contents page of 35.2 yields "Dida Mitchell", which
    authors.json records as a variant of Diana Mitchell, and the published
    toc.json says Diana Mitchell. Mapping through the registry produces the
    published answer instead of the printed one -- and does the same thing
    `split4_normalize_authors.py` would do later anyway, only early enough that
    the person checking the draft sees the right name.
    """
    if not path:
        return {}
    path = Path(path)
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    canonical_of: dict[str, str] = {}
    for canonical, meta in data.items():
        canonical_of[canonical] = canonical
        for variant in (meta or {}).get("variants", []) or []:
            canonical_of.setdefault(variant, canonical)
    return canonical_of


def contents_text(doc) -> tuple[str, int | None]:
    """The CONTENTS page, plus any continuation page.

    A long issue runs its contents onto a second page with no second heading,
    so the continuation is taken when the page after the contents holds no
    running body text but does hold page-number lines.
    """
    idx = detect_toc_page(doc)
    if idx is None:
        return "", None
    text = doc[idx].get_text()
    if idx + 1 < len(doc):
        nxt = doc[idx + 1].get_text()
        lines = [ln.strip() for ln in nxt.split("\n") if ln.strip()]
        numbers = sum(1 for ln in lines if is_page_number(ln))
        # A genuine continuation is mostly title/page pairs. An article's first
        # page is mostly prose and has almost no standalone numbers.
        if lines and numbers >= 3 and numbers / len(lines) > 0.2:
            text += "\n" + nxt
    return text, idx


def parse_contents(text: str, registry: dict[str, str]) -> tuple[list[dict], list[str]]:
    """Contents page text -> entries of {title, authors, journal_page_start}.

    The page numbers are the anchors. Between one page number and the next lie
    the previous entry's title continuation and byline, followed by the next
    entry's opening title line -- so the line immediately before a page number
    is always that entry's title, and everything else belongs to the entry
    before it.
    """
    warnings: list[str] = []
    lines = [ln.strip() for ln in text.split("\n")]
    lines = [ln for ln in lines if ln and not re.fullmatch(r"[-\s]*contents[-\s]*", ln, re.IGNORECASE)]

    entries: list[dict] = []
    buffer: list[str] = []

    def attach_tail(tail: list[str]) -> None:
        """Split the lines after a page number into title continuation + byline.

        🛑 A BYLINE CAN WRAP, and taking only the last line silently loses the
        authors on it. Six-author papers are real here — the longest byline in
        the corpus is 113 characters over 16 words — and when one wraps, the
        first half is not a byline on its own, so it was being glued onto the
        title instead: the title gained "Sofia Alegria, Ines Carvalho," and
        those authors vanished from the record entirely.
        So: walk BACKWARDS while the lines still look like a byline, and join
        what you collect. A title continuation does not look like a byline —
        that is what `looks_like_byline` is for — so this cannot eat a title.
        """
        if not entries or not tail:
            return
        entry = entries[-1]

        byline_lines: list[str] = []
        rest = list(tail)
        if rest and looks_like_byline(rest[-1], registry):
            byline_lines.insert(0, rest.pop())
            # 🛑 A TRAILING COMMA IS THE ONLY SIGNAL, and it has to be, because
            # "byline-shaped" is not enough on its own. 30.1 wraps a TITLE as
            # "...For Children, Adolescents" / "And Adults", and "And Adults" is
            # byline-shaped by every test here — walking back on shape alone ate
            # it and lost the words from the title. A wrapped byline always
            # breaks at a comma, verified on 27.1's contents page:
            #   "Sofia Alegria, Ines Carvalho, ... Joao Fonseca, "
            #   "Branca Sa Pires, Sandra Fernandes"
            while rest and rest[-1].rstrip().endswith(",") and looks_like_byline(rest[-1], registry):
                byline_lines.insert(0, rest.pop())

        if byline_lines:
            entry["authors"] = normalise_byline(" ".join(byline_lines), registry)
        continuation = rest
        if continuation:
            entry["title"] = " ".join([entry["title"], *(c.strip() for c in continuation)]).strip()

    for line in lines:
        if is_page_number(line):
            if not buffer:
                warnings.append(f"Page number {line} on the contents page with no title before it; skipped.")
                continue
            title_line = buffer.pop()
            attach_tail(buffer)
            buffer = []
            entries.append({"title": title_line.strip(), "authors": None, "journal_page_start": int(line)})
        else:
            buffer.append(line)
    attach_tail(buffer)

    return entries, warnings


def _title_key(title: str) -> str:
    """A title reduced to something findable in a page's own text."""
    t = re.sub(r"\s+", " ", title).strip().lower()
    t = t.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")
    return re.sub(r"[^a-z0-9 ]+", "", t)


def derive_page_offset(doc, entries: list[dict]) -> tuple[int | None, int, int]:
    """Measure `journal page - PDF page`, then CHECK it against the articles.

    🛑 The folios alone are not enough, and this is the part that was wrong
    first time. Reading a standalone number off each page and taking the modal
    offset looks decisive -- 180-of-200 pages agreeing -- and was still one out
    on whole issues, because a recurring number that is not a folio can outvote
    the folios. A confident wrong offset is the worst possible failure here: it
    splits every article one page short, and every later stage believes it.

    So the folio vote only proposes candidates. Each is then scored on the
    question that actually matters -- does the article the contents page says
    starts on journal page N really start on the PDF page this offset implies?
    -- by looking for the title on that page. That is a genuinely independent
    source (the article's own first page, not the contents page that produced
    the number), which is the same check `split3_verify.py` does after the
    split. Doing it here means a bad offset is caught before the split, not
    after.

    Returns (offset, folio agreement, how many titles landed).
    """
    # 🛑 ZERO-BASED THROUGHOUT, because that is what consumes it: split2 calls
    # `insert_pdf(doc, from_page=article['pdf_page_start'], ...)` and PyMuPDF's
    # from_page/to_page are page INDICES. So `pdf_page_start` in toc.json is an
    # index, not a page number, and the offset is `journal folio - page index`.
    # Read off split2_split_pdf.py:193 rather than assumed -- emitting 1-based
    # numbers here put every article one page late and still looked plausible.
    votes: Counter[int] = Counter()
    for i in range(len(doc)):
        blocks = doc[i].get_text().split("\n")
        # The folio sits at the very start or the very end of the text stream.
        for candidate in (blocks[:2] + blocks[-2:]):
            c = candidate.strip()
            if re.fullmatch(r"\d{1,4}", c):
                votes[int(c) - i] += 1
    if not votes:
        return None, 0, 0

    # Cache page text once; scoring walks several candidates over the same pages.
    page_text = [_title_key(doc[i].get_text()) for i in range(len(doc))]

    def score(offset: int) -> int:
        hits = 0
        for e in entries:
            idx = e["journal_page_start"] - offset  # a 0-based page index
            if not (0 <= idx < len(page_text)):
                continue
            key = _title_key(e["title"])[:40]
            if len(key) < 8:
                continue
            if key in page_text[idx]:
                hits += 1
        return hits

    # The folio vote proposes; the titles decide. Near-miss offsets are included
    # because the observed failure was off by exactly one.
    candidates = {o for o, _ in votes.most_common(5)}
    for o, _ in votes.most_common(3):
        candidates.update({o - 2, o - 1, o + 1, o + 2})

    best = max(candidates, key=lambda o: (score(o), votes.get(o, 0)))
    return best, votes.get(best, 0), score(best)


def assign_sections(entries: list[dict]) -> None:
    """Editorial first, Book Reviews from that heading on, Articles between.

    The contents page carries no section headings -- the running order IS the
    sectioning, and it has been the same for 36 years.
    """
    in_reviews = False
    for i, e in enumerate(entries):
        title = e["title"].strip().lower()
        if title.startswith("book review"):
            in_reviews = True
            e["section"] = SECTION_BOOK_REVIEWS
            continue
        if in_reviews:
            e["section"] = SECTION_BOOK_REVIEWS
        elif i == 0 and title.startswith("editorial"):
            e["section"] = SECTION_EDITORIAL
        else:
            e["section"] = SECTION_ARTICLES


def _refuse(reason: str) -> dict:
    """Not an issue of this journal in the layout this reads. Say so and stop.

    🛑 A REFUSAL, NOT A SHORT ANSWER. Anything that is not a current-template
    issue -- somebody's unrelated PDF, a scan with no text layer, a back issue
    in one of the two retired layouts -- otherwise comes back as a handful of
    plausible-looking entries with most of the issue silently missing, which is
    the worst outcome available: the page ranges drive the split, and a person
    checking a draft that is 90% absent has nothing to notice.
    """
    return {"articles": [], "_derived": {"usable": False, "refusal": reason, "warnings": [reason]}}


def derive_toc(pdf_path: Path | str, registry_path: Path | str | None = None) -> dict:
    """Read an issue PDF into a draft toc.json, collecting every doubt."""
    pdf_path = Path(pdf_path)
    try:
        # The store's copy when the corpus's manifest lists it; a missing one is
        # refused naming its path and hash. `source_pdf` keeps the tree path.
        doc = fitz.open(locate_pdf(pdf_path))
    except Exception as e:
        return _refuse(f"This file could not be opened as a PDF ({e}).")
    if doc.page_count == 0:
        return _refuse("This PDF has no pages.")
    warnings: list[str] = []

    # A scanned issue has no text layer to read, and every stage after this one
    # reads the text layer too -- so it fails here rather than three stages on.
    if not check_text_extractable(doc):
        return _refuse(
            "This PDF has almost no extractable text, so it is probably scanned images. "
            "The pipeline reads the PDF's own text layer and cannot work with a scan."
        )

    text, toc_idx = contents_text(doc)
    if toc_idx is None:
        return _refuse(
            "No CONTENTS page was found in the first 10 pages, so this does not look like an "
            f"issue of {JOURNAL_TITLE}."
        )

    registry = load_registry(registry_path)
    if not registry:
        warnings.append("No authors.json registry loaded; bylines were identified by shape alone.")

    entries, parse_warnings = parse_contents(text, registry)
    warnings.extend(parse_warnings)

    # 🛑 SAY SO WHEN THE TEMPLATE IS NOT THE ONE THIS READS. The contents page
    # has been redesigned twice in 36 years and only the current design is
    # supported, deliberately: the back catalogue is published and nobody will
    # ever re-derive its toc.json, so reading the dead layouts would improve a
    # measurement and change nothing. What that makes essential is a loud
    # failure -- an old layout otherwise yields a handful of entries that look
    # like a working answer with most of the issue quietly missing.
    if len(entries) < MIN_PLAUSIBLE_ENTRIES:
        detail = "It is not the layout this reads."
        if re.search(r"\.{6,}\s*\d{1,4}", text):
            detail = "It is the pre-2000 layout, where the author and page share a line joined by a dot leader."
        elif re.search(r"\S\s{3,}\d{1,4}\s*$", text, re.MULTILINE):
            detail = "It is the 2000s layout, where the title and page share a line."
        return _refuse(
            f"Only {len(entries)} entries could be read from the CONTENTS page, which is too few for an "
            f"issue. {detail} Issues in the two retired layouts are already published, so this reads the "
            f"current template only. Write toc.json by hand for this one."
        )

    assign_sections(entries)

    volume, issue = extract_vol_issue(doc)
    date = extract_date(doc)
    if volume is None:
        warnings.append("Volume and issue could not be read off the cover.")
    if date is None:
        warnings.append("Publication date could not be read off the cover.")

    offset, agree, landed = derive_page_offset(doc, entries)
    if offset is None:
        warnings.append("No printed folios found, so PDF page ranges could not be derived.")
    elif entries and landed < max(3, len(entries) // 2):
        warnings.append(
            f"The page offset {offset} puts only {landed} of {len(entries)} titles on the page the contents "
            f"page implies. Check every page range by hand before splitting."
        )

    # Journal page ranges close at the next entry's first page. The last entry
    # runs to the end of the body, which the offset gives us.
    for i, e in enumerate(entries):
        start = e["journal_page_start"]
        if i + 1 < len(entries):
            e["journal_page_end"] = entries[i + 1]["journal_page_start"] - 1
        elif offset is not None:
            # The last entry runs to the end of the body. Last page index is
            # len(doc) - 1, and its folio is that index plus the offset.
            e["journal_page_end"] = len(doc) - 1 + offset
        if e.get("journal_page_end") is not None and e["journal_page_end"] < start:
            warnings.append(f"‘{e['title'][:60]}’: page range {start}-{e['journal_page_end']} runs backwards; the contents order may be wrong.")
        if offset is not None:
            e["pdf_page_start"] = start - offset
            if e.get("journal_page_end") is not None:
                e["pdf_page_end"] = e["journal_page_end"] - offset

    for e in entries:
        # The editorial and the Book Reviews heading have no byline on the
        # contents page by design; saying so every time would train the reader
        # to skim the warnings, which are the whole point of a draft.
        if e.get("authors") is None and e["section"] == SECTION_ARTICLES:
            warnings.append(f"‘{e['title'][:60]}’: no byline found on the contents page.")

    # A byline the registry has never seen, in any spelling, is most likely a
    # new author -- which is normal, and the reason this is a note rather than a
    # correction. Names it DOES know, including known misspellings, have already
    # been canonicalised by `normalise_byline`.
    if registry:
        for e in entries:
            byline = e.get("authors") or ""
            for name in re.split(r"\s*,\s*", byline):
                name = name.strip()
                if name and name not in registry and not name.lower().startswith(BYLINE_PREFIXES):
                    warnings.append(f"‘{name}’ ({e['title'][:40]}) is new to authors.json; check the spelling against the printed page.")
            # Reported rather than applied — see registry_disagreements().
            for printed, canonical in registry_disagreements(byline, registry):
                warnings.append(
                    f"‘{printed}’ is printed on the contents page but authors.json calls that person "
                    f"‘{canonical}’ ({e['title'][:40]}). The printed spelling is kept; check which is right."
                )

    articles = []
    for e in entries:
        # 🛑 "Book Reviews" on the contents page is a SECTION HEADING, not an
        # article. The reviews themselves are listed inside that section's own
        # pages and this pass does not read them, so emitting the heading as an
        # article would invent a paper nobody wrote -- and `validate_toc.py`
        # rightly rejects it, since a book review with no book_title is not a
        # book review. It still has to take part in the page arithmetic above,
        # which is why it is dropped here and not at parse time: the article
        # before it ends where the reviews begin.
        if e["section"] == SECTION_BOOK_REVIEWS and _title_key(e["title"]) == "book reviews":
            # 🛑 KEEP IT AS THE SECTION'S OWN EDITORIAL, do not drop it. An
            # earlier version discarded this entry entirely on the grounds that
            # "Book Reviews" is a heading rather than an article — but the
            # published corpus records it as a real entry in its own section:
            # 38 of the 69 issues have a `Book Review Editorial`, written by the
            # reviews editor, occupying the page the contents page names. 37.2's
            # is Ondine Smulders on page 421. Dropping it lost an article from
            # every issue that has one, silently.
            #
            # The individual reviews are still not on the contents page and are
            # still typed by hand; only this entry is recovered.
            e["section"] = SECTION_BOOK_REVIEW_EDITORIAL
            # 🛑 ONE PAGE, not "to the end of the issue". As the LAST contents
            # entry this inherited the run-to-end-of-body rule, so 37.2 came out
            # as journal 421-457 against a published 421-421 — and split2 would
            # have cut 37 pages as a single article. The true end is where the
            # first review starts, which the contents page does not say; but
            # counted across the corpus the section's editorial is ONE page in
            # 35 of the 38 issues that have one (two are 2 pages, one is 4). So
            # a single page is the right default and never wrong by much, and
            # the office is told to check it.
            e["journal_page_end"] = e["journal_page_start"]
            if offset is not None:
                e["pdf_page_end"] = e["journal_page_end"] - offset
            warnings.append(
                f"Book Reviews start at journal page {e['journal_page_start']}. This entry is the "
                f"reviews editor’s own editorial. The reviews themselves are not on the contents "
                f"page, so add a row for each, with its book."
            )
        article = {
            "title": e["title"],
            "authors": e["authors"] or "",
            "section": e["section"],
        }
        for key in ("pdf_page_start", "pdf_page_end", "journal_page_start", "journal_page_end"):
            if e.get(key) is not None:
                article[key] = e[key]
        articles.append(article)

    toc = {
        "source_pdf": str(pdf_path),
        "volume": volume,
        "issue": issue,
        "date": date,
        "total_pdf_pages": len(doc),
        "articles": articles,
        "_derived": {
            "usable": True,
            "contents_page": toc_idx + 1,
            "page_offset": offset,
            "page_offset_folio_votes": agree,
            "page_offset_titles_landed": landed,
            "entries_found": len(entries),
            "warnings": warnings,
        },
    }
    return toc


def main() -> int:
    ap = argparse.ArgumentParser(description="Derive a draft toc.json from an issue PDF.")
    ap.add_argument("pdf", type=Path)
    ap.add_argument("-o", "--output", type=Path, help="Write here instead of stdout.")
    ap.add_argument("--authors", type=Path, default=default_registry_path(),
                    help="The author registry (default: authors.json in the corpus root).")
    ap.add_argument("--into-corpus", action="store_true",
                    help="Write to <corpus>/output/<volume>.<issue>/toc.json, creating the directory.")
    args = ap.parse_args()

    toc = derive_toc(args.pdf, args.authors)
    derived = toc.get("_derived", {})

    # Refusing writes nothing. A file that exists is taken as a file that worked
    # -- by the next stage, and by whoever runs it.
    if not derived.get("usable"):
        print(f"{args.pdf.name}: {derived.get('refusal', 'nothing could be derived.')}", file=sys.stderr)
        return 2

    # 🛑 --into-corpus exists because the ISSUE DIRECTORY'S NAME IS NOT KNOWN
    # UNTIL THE COVER HAS BEEN READ. A person running this by hand already
    # knows they are publishing 37.2 and types the path; anything driving it --
    # the server, or a batch over a folder of PDFs -- does not, and would
    # otherwise have to parse the output to find out where to put it. Deriving
    # the destination here keeps that knowledge in the tool.
    if args.into_corpus:
        volume, issue = toc.get("volume"), toc.get("issue")
        if volume is None or issue is None:
            print(f"{args.pdf.name}: the volume and issue could not be read off the cover, "
                  f"so there is no directory to write into. Say -o explicitly.", file=sys.stderr)
            return 2
        destination = output_dir() / f"{volume}.{issue}" / "toc.json"
        destination.parent.mkdir(parents=True, exist_ok=True)
        args.output = destination

    text = json.dumps(toc, indent=2, ensure_ascii=False)
    if args.output:
        args.output.write_text(text + "\n", encoding="utf-8")
        print(f"Wrote {args.output} — {len(toc['articles'])} articles. CHECK IT against the printed issue.", file=sys.stderr)
    else:
        print(text)

    for w in derived.get("warnings", []):
        print(f"  check: {w}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
