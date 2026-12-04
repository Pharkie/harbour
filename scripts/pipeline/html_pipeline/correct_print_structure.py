#!/usr/bin/env python3
"""Put print's structure back into an article's web text, by rule.

The back-issue web text was transcribed by an LLM reading page images, one
page at a time, so it breaks things at a page turn: a paragraph that runs on
over the page becomes two, a word hyphenated over the page stays in two
pieces, a numbered list starts again at 1. Print is the authority, and the PDF of a typeset issue says where its paragraphs are.

    python3 html_pipeline/correct_print_structure.py paragraphs <toc.json>... --log-dir <dir>          # report only
    python3 html_pipeline/correct_print_structure.py paragraphs <toc.json>... --log-dir <dir> --write  # and edit
    python3 html_pipeline/correct_print_structure.py signoffs <toc.json>... --log-dir <dir> [--write]
    python3 html_pipeline/correct_print_structure.py notes <toc.json>... --log-dir <dir> [--write]

Each article's JATS and HTML galley are both edited, in place, by splices: a
paragraph boundary removed, a line added, a marker added. The words of the
text are never changed, apart from the two halves of a word hyphenated over a
page being put together. Nothing in <front> and nothing in a reference list is
touched.

The rules (each has a test in tests/test_correct_print_structure.py):

PARAGRAPHS. Print indents the first line of every paragraph. A body line
that runs to the right margin, followed by one that starts at the left margin
not indented, is a paragraph running on: at a page turn when the next line is
the first on its page (no space above it, nothing between but the running
head, the page number and footnotes), or within a page when it follows at the
usual line spacing. A next line that opens with a list number or bullet is a
new item, not a run-on. Where the web text has a paragraph or list-item
boundary at that place (found by the 20 letters either side, occurring once in
the web text) it is removed. Declined, and logged: a turn where a sentence ends
and the next opens with a capital (a paragraph ending exactly at the margin
looks the same), a place not found once, a boundary into a blockquote or
anything but `</p><p>` / `</li><li>` (inline markup either side allowed). A word
hyphenated over the line is joined: without the hyphen when the joined word is
a word (the dictionary, or the journal's own text twice), with it otherwise. A
list item run on as a paragraph after its list goes back in the item. Two
numbered lists one after the other, where print numbers the second's first
item one more than the first list's items, are made one list.

SIGNOFFS. After the web text's last words, print's next lines (past a
reference list, up to the next article's title) are read for lines that are
a credited author's name and nothing else, a title before it allowed ("Prof
Simon du Plock"). Those the web text's ending lacks are added in the markup
the articles that kept theirs use: `<p><strong>Name</strong></p>` in the
galley, `<p><bold>Name</bold></p>` in the JATS, after the last body
paragraph, before the notes, biographies and references.

NOTES. Where the web text holds fewer note markers than notes, print's
superscript digits in the body (PyMuPDF's superscript flag) are put back as
`<sup>n</sup>`, the markup every kept marker uses (none is linked): after the
same 24 letters (occurring once in the article's own text) and the same
punctuation. A stray quote standing where the marker stood is replaced; a
marker set as plain digits is raised. Reported, not changed: print numbering
more notes than the web text holds (notes split or renumbered), print without
superscripts, markers that would end out of order, a number print sets twice.
A marker is added to both copies or to neither.

Protected, report only: articles marked layout-v1, _raw_from or _manual_html
in toc.json, and articles that are themselves a bibliography.
"""

from __future__ import annotations

import argparse
import csv
import html
import json
import re
import sys
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from lib.corpus import locate_pdf  # noqa: E402

from html_pipeline.correct_print_words import (  # noqa: E402
    LIGATURES,
    Line,
    classify,
    clean_print_text,
    corpus_words,
    is_word,
    load_words,
    parse_web,
    protected_reason,
)

SEAM_LETTERS = 20
MARGIN_TOL = 4.0  # points: a line within this of the right margin is full
INDENT_TOL = 3.0  # points: a line starting within this of the left margin is not indented


def fold(s: str) -> str:
    """Letters only, lower case, accents and ligatures undone: the key text is
    matched on, so spacing, quotes, digits and hyphens never matter."""
    for a, b in LIGATURES.items():
        s = s.replace(a, b)
    s = unicodedata.normalize("NFKD", s)
    return "".join(c for c in s.lower() if c.isalpha() and not unicodedata.combining(c))


# ── Print side ──────────────────────────────────────────────────────────────


@dataclass
class PLine:
    text: str
    page: int
    x0: float
    x1: float
    y0: float
    size: float
    cls: str = "body"
    sup: list[tuple[str, int]] = field(default_factory=list)  # (marker, offset in text) of superscripts


def print_lines(pdf_path: Path) -> list[PLine]:
    """Every text line of the PDF, with its box and its class (margin, ref,
    body, head, small, big; see correct_print_words.classify). Superscript
    digits are taken out of the text and kept, with where they stood."""
    import fitz  # PyMuPDF

    raw: list[Line] = []
    extra: list[tuple[float, float, list]] = []
    with fitz.open(pdf_path) as doc:
        for pno, page in enumerate(doc):
            h = page.rect.height
            for block in page.get_text("dict")["blocks"]:
                for line in block.get("lines", []):
                    text, sups, sizes = "", [], Counter()
                    for s in line["spans"]:
                        t = s["text"]
                        if s["flags"] & 1 and re.fullmatch(r"[\s\d*†‡§,–-]*", t):
                            if t.strip():
                                sups.append((t.strip(), len(clean_print_text(text))))
                            continue
                        text += t
                        sizes[round(s["size"], 1)] += len(t.strip())
                    if not text.strip():
                        continue
                    size = sizes.most_common(1)[0][0]
                    bold = all(s["flags"] & 16 for s in line["spans"] if s["text"].strip() and not s["flags"] & 1)
                    raw.append(Line(clean_print_text(text), size, pno + 1, line["bbox"][1], line["bbox"][3], h, bold))
                    extra.append((line["bbox"][0], line["bbox"][2], sups))
    out = []
    for (ln, cls), (x0, x1, sups) in zip(classify(raw), extra):
        out.append(PLine(ln.text, ln.page, x0, x1, ln.y0, ln.size, cls, sups))
    return out


def _mode(xs: list[float]) -> float:
    c = Counter(round(x) for x in xs)
    return c.most_common(1)[0][0] if c else 0.0


# A full line that ends a sentence, followed by a flush line that opens one,
# is what a paragraph ending exactly at the margin looks like too: print
# cannot tell the two apart there, so such a turn is declined.
SENTENCE_END = re.compile(r"[.?!\u2026][\s'\"\u2019\u201d)\]\u2026]*$")
SENTENCE_START = re.compile(r"[\s'\"\u2018\u201c(\[]*[A-Z\u00c0-\u00de]")


LIST_START = re.compile(r"\s*(?:\d{1,3}[.)]?\s|\(\d{1,3}\)\s|\(?[a-z]\)\s|[ivx]{1,4}[.)]\s|[ivx]{1,5}\s+[A-Z]|[\u2022\u25cf\u25aa\u2013\u2014*-]\s)")


# A field in a directory or a contact list ("Email:  ...", "Chair:  ...").
FIELD_LABEL = re.compile(r"\s*[A-Z][a-z]+(?: [a-z]+)?:\s")


# A reference entry ("Vlahos, J. (2019)") or a web address opens its own line.
NEW_ENTRY = re.compile(r"\s*(?:(?:https?://|www\.)|[A-Z][\w\u2019'-]+,\s+(?:[A-Z]\.|[A-Z][a-z]+\s+\(?\d{4}))")


@dataclass
class Seam:
    """A page turn in print where the paragraph runs on."""

    before: str  # folded letters before the turn
    after: str  # folded letters after it
    hyphen: bool  # the page ends in a hyphen
    page: int
    tail: str  # the printed words either side, for the logs
    head: str
    sentence_end: bool = False  # a sentence ends at the turn and the next opens with a capital
    turn: bool = True  # a page turn (else a line end within a page)


def page_turn_seams(lines: list[PLine]) -> tuple[list[Seam], int]:
    """The line ends at which print's paragraph runs on, and how many page
    turns there were. Body lines only (running heads, page numbers,
    footnotes and the reference list left out). Most are page turns, where
    the web text, read a page at a time, broke the paragraph; a run-on
    within a page counts too (the web text broke it there as well)."""
    body = [ln for ln in lines if ln.cls == "body" and not re.fullmatch(r"\d{1,4}", ln.text.strip())]
    where = {id(ln): n for n, ln in enumerate(lines)}
    pages: dict[int, list[PLine]] = {}
    for ln in body:
        pages.setdefault(ln.page, []).append(ln)
    # The text block's edges, page by page (Word-era pages sit at different
    # offsets); a page of under ten lines takes them from the pages of the
    # same side.
    side = {k: [ln for ln in body if ln.page % 2 == k] for k in (0, 1)}
    left = {p: _mode([ln.x0 for ln in (ls if len(ls) >= 10 else side[p % 2])]) for p, ls in pages.items()}
    right = {p: _mode([ln.x1 for ln in (ls if len(ls) >= 10 else side[p % 2])]) for p, ls in pages.items()}
    # Where text starts on a page that runs on from the one before.
    first_page = min(pages) if pages else 0
    top = _mode([min(ln.y0 for ln in ls) for p, ls in pages.items() if p != first_page])
    def tol(p: int) -> float:
        return max(MARGIN_TOL, 0.04 * (right[p] - left[p]))

    # A page of justified prose: most lines run to the margin. A page of
    # short lines (a directory, a list of addresses, verse) says nothing
    # about where paragraphs end.
    prose = {p: sum(ln.x1 >= right[p] - tol(p) for ln in ls) >= 0.5 * len(ls) for p, ls in pages.items()}
    if sum(ln.x1 >= right[ln.page] - tol(ln.page) for ln in body) < 0.5 * len(body):
        prose = dict.fromkeys(pages, False)  # an article of short lines throughout
    # A directory (fields "Email:", "Chair:" on their own lines) has no paragraphs.
    if sum(bool(FIELD_LABEL.match(ln.text)) for ln in body) >= 0.2 * len(body):
        prose = dict.fromkeys(pages, False)
    pitch = _mode([b.y0 - a.y0 for a, b in zip(body, body[1:]) if a.page == b.page and b.y0 > a.y0])
    seams: list[Seam] = []
    turns = 0
    for k in range(len(body) - 1):
        a, b = body[k], body[k + 1]
        turn = b.page != a.page
        turns += turn
        # Justified lines end within a few points of the margin (Word-era
        # pages wobble by up to 4% of the measure, a hanging quote further).
        full = a.x1 >= right[a.page] - tol(a.page) and prose[a.page] and prose[b.page]
        flush = b.x0 <= left[b.page] + INDENT_TOL
        # The next page's first line at the top: no space before it (a
        # section break), and nothing set above it but the running head.
        # On the same page, the next line at the usual distance (no space
        # between paragraphs) and nothing between.
        if turn:
            at_top = b.y0 <= top + MARGIN_TOL
        else:
            at_top = 0 < b.y0 - a.y0 <= pitch + 1.5
        between = lines[where[id(a)] + 1:where[id(b)]]
        clear = all(ln.cls == "margin" or re.fullmatch(r"\d{1,4}", ln.text.strip())
                    or (ln.cls == "small" and ln.page == a.page and turn) for ln in between)
        # A list item or a numbered entry starts flush too.
        item = LIST_START.match(b.text) or FIELD_LABEL.match(b.text) or FIELD_LABEL.match(a.text) or NEW_ENTRY.match(b.text)
        if not (full and flush and at_top and clear) or item:
            continue
        # Letters either side: as many lines back and on as it takes.
        before, i = "", k
        while len(before) < SEAM_LETTERS * 2 and i >= 0:
            before = fold(body[i].text) + before
            i -= 1
        after, j = "", k + 1
        while len(after) < SEAM_LETTERS * 2 and j < len(body):
            after += fold(body[j].text)
            j += 1
        hyphen = bool(re.search(r"[^\W\d_][-‐­]\s*$", a.text))
        sentence_end = bool(SENTENCE_END.search(a.text) and SENTENCE_START.match(b.text))
        seams.append(Seam(before, after, hyphen, a.page, a.text.strip()[-40:], b.text.strip()[:40], sentence_end, turn))
    return seams, turns


# ── Web side ────────────────────────────────────────────────────────────────


def web_letters(web) -> tuple[str, list[int]]:
    """The web text's letters (folded, outside the excluded parts) and, for
    each, its index in web.flat."""
    letters, idx = [], []
    for i, ch in enumerate(web.flat):
        if web.excl[i]:
            continue
        f = fold(ch)
        for c in f:
            letters.append(c)
            idx.append(i)
    return "".join(letters), idx


INLINE = r"(?:</?(?:em|i|strong|b|italic|bold|sc|u|underline|span)\b[^>]*>)"
# Not letters: punctuation, digits, entities, inline tags, a note marker.
NONLETTER = rf"(?:[^<&]|&#?\w+;|{INLINE}|<sup>[^<]*</sup>)"
BLOCK_TAG = re.compile(r"</?(?:p|li|ol|ul|blockquote|div|h[1-6]|list|list-item|disp-quote|sec|table|fig)\b")
# What may stand between the two halves of a paragraph run on over a page:
# punctuation and spaces, inline tags, and one paragraph or list-item boundary.
BOUNDARY = re.compile(
    rf"^(?P<pre>{NONLETTER}*?)(?P<hy>[-\u2010\u00ad]?)(?P<ws1>\s*)"
    rf"(?P<cut>(?P<close>(?:{INLINE}\s*)*)(?P<t></p>\s*<p>|</li>\s*<li>|</p>\s*</list-item>\s*<list-item>\s*<p>)(?P<open>(?:\s*{INLINE})*))"
    rf"(?P<post>{NONLETTER}*)$",
    re.S,
)
# A list item run on over the page as a paragraph after the list: the rest of
# the item is put back in it, and the list closed after it.
RESUME = {
    "galley": (re.compile(rf"^(?P<pre>{NONLETTER}*?)(?P<cut>\s*</li>\s*</ol>\s*<p>)(?:\s*{INLINE})*$"), "</p>", "</li></ol>"),
    "jats": (re.compile(rf"^(?P<pre>{NONLETTER}*?)(?P<cut>\s*</p>\s*</list-item>\s*</list>\s*<p>)(?:\s*{INLINE})*$"), "</p>",
             "</p>\n</list-item>\n</list>"),
}
BLOCK = re.compile(r"<(?:p|ol|ul|li|h[1-6]|div|blockquote|list|list-item|sec|disp-quote|table|fig)\b")


@dataclass
class Join:
    file_start: int
    file_end: int
    old: str
    new: str
    page: int
    kind: str  # paragraph | list-item | list | word
    tail: str
    head: str


@dataclass
class Skip:
    reason: str
    page: int
    tail: str
    head: str


def _find_once(hay: str, needle: str) -> int:
    i = hay.find(needle)
    if i < 0 or hay.find(needle, i + 1) >= 0:
        return -1
    return i


def joined_word(left: str, right: str, known: frozenset[str]) -> bool:
    """Whether a word hyphenated over a page loses its hyphen: when the two
    halves together are a word, and the right half opens in lower case."""
    if not right[:1].islower():
        return False
    return is_word(left + right, known)


def plan_joins(src: str, kind: str, seams: list[Seam], known: frozenset[str]) -> tuple[list[Join], list[Skip]]:
    web = parse_web(src, kind)
    end = main_end(src, kind)
    letters, idx = web_letters(web)
    joins: list[Join] = []
    skips: list[Skip] = []
    for s in seams:
        n = SEAM_LETTERS
        at = -1
        while n >= 12:
            if len(s.before) < n or len(s.after) < n:
                n -= 4
                continue
            at = _find_once(letters, s.before[-n:] + s.after[:n])
            if at >= 0:
                break
            n -= 4
        if at < 0 or at + 2 * n > len(letters):
            if s.turn:
                skips.append(Skip("seam not found once in the web text", s.page, s.tail, s.head))
            continue
        last = idx[at + n - 1]  # flat index of the last letter before the turn
        first = idx[at + n]
        if web.off[first] >= end:
            continue  # the notes and biographies are not body text
        a, b = web.off[last] + 1, web.off[first]
        # Entities: the file offset of a letter from an entity is the entity's
        # start; step past the entity.
        if src[web.off[last]] == "&":
            a = src.index(";", web.off[last]) + 1
        between = src[a:b]
        if not BLOCK_TAG.search(between):
            continue  # no boundary here: the web text runs on already
        if s.sentence_end:
            skips.append(Skip("a sentence ends at the turn: print cannot tell", s.page, s.tail, s.head))
            continue
        m = BOUNDARY.match(between)
        rm = RESUME[kind][0].match(between) if not m else None
        if rm:
            # The paragraph that carries the rest of the item must be plain.
            close = src.find(RESUME[kind][1], b)
            if close < 0 or BLOCK.search(src, b, close):
                skips.append(Skip("item runs on into more than one paragraph", s.page, s.tail, s.head))
                continue
            cut_a, cut_b = a + rm.start("cut"), a + rm.end("cut")
            joins.append(Join(cut_a, cut_b, src[cut_a:cut_b], " ", s.page, "list-item", s.tail, s.head))
            end = close + len(RESUME[kind][1])
            joins.append(Join(close, end, src[close:end], RESUME[kind][2], s.page, "list-item", s.tail, s.head))
            continue
        if not m:
            skips.append(Skip("boundary is not a plain paragraph or list item", s.page, s.tail, s.head))
            continue
        hy = m.group("hy")
        cut_a, cut_b = a + m.start("hy"), a + m.end("cut")
        close = re.sub(r"\s+", "", m.group("close"))
        open_ = re.sub(r"\s+", "", m.group("open"))
        kind_ = ("paragraph" if re.fullmatch(r"</p>\s*<p>", m.group("t")) else "list-item") + ("" if s.turn else " (within a page)")
        bare = not m.group("pre") and not m.group("post")
        if hy and bare:
            # A word hyphenated over the page, in two pieces.
            lw = re.search(r"([^\W\d_]+)$", web.flat[: last + 1])
            rw = re.match(r"([^\W\d_]+)", web.flat[first:])
            joined = joined_word(lw.group(1) if lw else "", rw.group(1) if rw else "", known)
            new = ("" if joined else hy) + close + open_
            kind_ = "word"
        elif hy:
            skips.append(Skip("hyphen beside punctuation at the boundary", s.page, s.tail, s.head))
            continue
        else:
            space = "" if m.group("post")[:1].isspace() else " "
            new = close + space + open_
        joins.append(Join(cut_a, cut_b, src[cut_a:cut_b], new, s.page, kind_, s.tail, s.head))
    return joins, skips


LIST_SPLIT = {
    "galley": (re.compile(r"</li>\s*</ol>\s*<ol>\s*<li>"), "</li><li>", re.compile(r"<ol>"), re.compile(r"<li>")),
    "jats": (re.compile(r'</p>\s*</list-item>\s*</list>\s*<list list-type="order">\s*<list-item>\s*<p>'),
             "</p>\n</list-item>\n<list-item>\n<p>", re.compile(r'<list list-type="order">'), re.compile(r"<list-item>")),
}
ROMAN = {"i": 1, "ii": 2, "iii": 3, "iv": 4, "v": 5, "vi": 6, "vii": 7, "viii": 8, "ix": 9, "x": 10, "xi": 11, "xii": 12}


def print_flow(lines: list[PLine]) -> tuple[str, str, list[int]]:
    """Print's body text as one string, its folded letters, and each letter's
    index in the string."""
    text = " ".join(ln.text.strip() for ln in lines if ln.cls in ("body", "head", "small"))
    letters, idx = [], []
    for i, ch in enumerate(text):
        for c in fold(ch):
            letters.append(c)
            idx.append(i)
    return text, "".join(letters), idx


def list_number(flow: tuple[str, str, list[int]], item_letters: str) -> int | None:
    """The number print sets before the list item that opens with these
    letters (2., 2), b), ii.), or None when it is not found once."""
    text, letters, idx = flow
    at = -1
    for n in (40, 30, 20):
        at = _find_once(letters, item_letters[:n])
        if at >= 0:
            break
    if at < 0:
        return None
    m = re.search(r"(?:^|[\s(])(\d{1,2}|[a-z]|[ivx]{1,4})[.)]\s*[\u2018\u201c'\"(]?$", text[max(0, idx[at] - 8):idx[at]])
    if not m:
        return None
    v = m.group(1)
    if v.isdigit():
        return int(v)
    if v in ROMAN and len(v) > 1 or v == "i":
        return ROMAN[v]
    return ord(v) - ord("a") + 1


def plan_list_merges(src: str, kind: str, flow) -> tuple[list[Join], list[Skip]]:
    """Numbered lists the web text starts again at 1 where print numbers on:
    two lists one after the other with nothing between, the second's first
    item numbered in print one more than the first list's items."""
    split, joint, opener, item = LIST_SPLIT[kind]
    joins, skips = [], []
    carry_end, carry = -1, 0  # a merge just made: where its match ends, and the items before it
    for m in split.finditer(src):
        start = max((o.end() for o in opener.finditer(src, 0, m.start())), default=-1)
        if start < 0:
            continue
        inner = src[start:m.start()]
        if "<ul" in inner or "list-type=\"bullet\"" in inner or opener.search(inner):
            skips.append(Skip("nested list", 0, "", ""))
            continue
        count = len(item.findall(inner))
        if start == carry_end:
            count += carry  # this list is the second half of a merge just made
        nxt = fold(re.sub(r"<[^>]+>", " ", src[m.end():m.end() + 400]))
        prev = fold(re.sub(r"<[^>]+>", " ", inner))[-30:]
        number = list_number(flow, nxt)
        if number is None:
            skips.append(Skip("list item not found once in print, or no number before it", 0, prev, nxt[:30]))
            continue
        if number == 1:
            continue  # print starts a new list here too
        if number != count + 1:
            skips.append(Skip(f"print numbers it {number}, the web list has {count} items", 0, prev, nxt[:30]))
            continue
        joins.append(Join(m.start(), m.end(), m.group(0), joint, 0, "list", prev, nxt[:30]))
        carry_end, carry = opener.search(src, m.start(), m.end()).end(), count
    return joins, skips



def apply_splices(src: str, splices) -> str:
    for e in sorted(splices, key=lambda e: e.file_start, reverse=True):
        src = src[:e.file_start] + e.new + src[e.file_end:]
    return src


# ── Sign-offs ───────────────────────────────────────────────────────────────

TITLES = r"(?:(?:Prof(?:essor)?|Dr|Revd?|Mr|Mrs|Ms)\.?\s+)?"
MAX_SIGN_WORDS = 8


def main_end(src: str, kind: str) -> int:
    """Where the article's own text ends: before the notes, biographies and
    reference list (galley), or at </body> (JATS). (A provenance note can
    open the galley; it is excluded from comparison like the reference list.)"""
    if kind == "jats":
        i = src.find("</body>")
        return i if i >= 0 else len(src)
    ends = [m.start() for m in re.finditer(
        r'<div class="jats-(?:notes|bios)"|<h[1-6][^>]*>\s*(?:<[^>]+>\s*)*(?:References?|Bibliography|Notes):?\s*(?:</[^>]+>\s*)*</h[1-6]>', src)]
    return min(ends) if ends else len(src)


def sign_lines(lines: list[PLine], end_letters: str, names: list[str]) -> tuple[list[str], str]:
    """The printed sign-off lines after the text that ends with `end_letters`:
    each a line that is a credited author's name and nothing else (a title
    before it allowed: "Prof Simon du Plock"), in print's order, as print
    sets it. They are looked for after the text's last words up to the next
    article's title, past a reference list (some issues sign after it).
    Returns the lines, and why there are none."""
    flow = [ln for ln in lines if ln.cls != "margin"]
    folded = [fold(ln.text) for ln in flow]
    starts, pos = [], 0
    for f in folded:
        starts.append(pos)
        pos += len(f)
    joined = "".join(folded)
    at = -1
    for n in (40, 30, 20):
        at = _find_once(joined, end_letters[-n:])
        if at >= 0:
            at += n
            break
    if at < 0:
        return [], "text end not found once in print"
    k = max(i for i, st in enumerate(starts) if st < at)
    tail: list[str] = []
    rest = at - starts[k]
    if rest < len(folded[k]):
        # Word-era layouts set the signature at the end of the last line.
        text, seen, cut = flow[k].text, 0, 0
        while cut < len(text) and seen < rest:
            seen += len(fold(text[cut]))
            cut += 1
        tail.append(text[cut:].strip(" .,;:"))
    pats = []
    for name in names:
        words = name.split()
        if len(words) >= 2:
            pats.append(re.compile(TITLES + r"\s+".join(re.escape(w) for w in words) + r"[.,]?", re.I))

    def signature(t: str) -> str:
        t = re.sub(r"\s+", " ", t).strip()
        if t and len(t.split()) <= MAX_SIGN_WORDS and any(p.fullmatch(t) for p in pats):
            return t.rstrip(".,")
        return ""

    out: list[str] = []
    for t in tail:
        sig = signature(t)
        if sig and sig not in out:
            out.append(sig)
    for ln in flow[k + 1:k + 60]:
        sig = signature(ln.text)
        if sig:
            if sig not in out:
                out.append(sig)
        elif ln.cls == "big" or out:
            break  # the next article's title, or the sign-off is over
    return out, "" if out else "no credited name after the text in print"


@dataclass
class Insert:
    file_start: int
    file_end: int
    old: str
    new: str


def plan_signoff(src: str, kind: str, end_letters: str, add: list[str]) -> tuple[Insert | None, str]:
    """Where the sign-off lines go in one copy, and the markup."""
    web = parse_web(src, kind)
    end = main_end(src, kind)
    letters, idx = [], []
    for i, ch in enumerate(web.flat):
        if web.excl[i] or web.off[i] >= end:
            continue
        for c in fold(ch):
            letters.append(c)
            idx.append(i)
    if not letters:
        return None, "no text"
    at = -1
    lt = "".join(letters)
    for n in (40, 30, 20):
        if lt.endswith(end_letters[-n:]):
            at = len(lt) - 1
            break
    if at < 0:
        return None, "copies end differently"
    off = web.off[idx[at]]
    close = src.find("</p>", off)
    if close < 0 or close > end:
        return None, "last text is not in a paragraph"
    pos = close + len("</p>")
    outer = r"\s*</(?:blockquote|ol|ul|li|disp-quote|list-item|list)>" if kind == "jats" else r"\s*</(?:blockquote|ol|ul|li)>"
    while True:
        m = re.match(outer, src[pos:])
        if not m:
            break
        pos += m.end()
    if not re.fullmatch(r"(?:\s|</sec>)*", src[pos:end]):
        return None, "something follows the last paragraph"
    tag = "bold" if kind == "jats" else "strong"
    sep = "\n" if kind == "jats" else ""
    new = "".join(f"{sep}<p><{tag}>{html.escape(t, quote=False)}</{tag}></p>" for t in add)
    return Insert(pos, pos, "", new), ""


SIGN_COLS = ["issue", "slug", "section", "print_lines", "added", "applied", "note"]


def credited(jats_src: str) -> list[str]:
    names = []
    front = jats_src[: jats_src.find("</front>")]
    for m in re.finditer(r'<contrib contrib-type="author">.*?</contrib>', front, re.S):
        sur = re.search(r"<surname>(.*?)</surname>", m.group(0))
        giv = re.search(r"<given-names>(.*?)</given-names>", m.group(0))
        if sur:
            names.append(html.unescape(((giv.group(1) + " ") if giv else "") + sur.group(1)))
    return names


def run_signoffs(toc_paths: list[Path], log_dir: Path, write: bool) -> Counter:
    log_dir.mkdir(parents=True, exist_ok=True)
    stats = Counter()
    with open(log_dir / "signoffs.csv", "w", newline="") as f:
        w = csv.DictWriter(f, SIGN_COLS)
        w.writeheader()
        for issue, slug, art, base in articles(toc_paths):
            pdf, jats, gal = Path(f"{base}.pdf"), Path(f"{base}.jats.xml"), Path(f"{base}.galley.html")
            if not (jats.exists() and gal.exists()):
                continue
            pdf = locate_pdf(pdf)  # the store's copy when listed; a missing PDF raises
            stats["articles"] += 1
            prot = protected_reason(art, issue, set())
            j_src, g_src = jats.read_text(encoding="utf-8"), gal.read_text(encoding="utf-8")
            names = credited(j_src)
            row = {"issue": issue, "slug": slug, "section": art.get("section", ""), "print_lines": "", "added": "",
                   "applied": "", "note": ""}
            g_web = parse_web(g_src, "galley")
            g_end = main_end(g_src, "galley")
            body_letters = "".join(fold(ch) for i, ch in enumerate(g_web.flat)
                                   if not g_web.excl[i] and g_web.off[i] < g_end)
            printed, why = sign_lines(print_lines(pdf), body_letters, names)
            row["print_lines"] = " / ".join(printed)
            # Print's lines come after the web text's last words, so none is
            # in the web text's ending (a name mentioned in its last sentence
            # is not its signature).
            add = [t for t in printed if fold(t) not in body_letters[-60:]]
            if not printed:
                if any(fold(n) in body_letters[-200:] for n in names):
                    stats["sign-off present"] += 1
                    continue
                row["note"] = why
                stats["no sign-off found: " + why] += 1
                w.writerow(row)
                continue
            if not add:
                stats["sign-off present"] += 1
                continue
            g_ins, g_why = plan_signoff(g_src, "galley", body_letters, add)
            j_ins, j_why = plan_signoff(j_src, "jats", body_letters, add)
            row["added"] = " / ".join(add)
            if not (g_ins and j_ins):
                row["note"] = "declined: " + (g_why or j_why)
                stats["declined: " + (g_why or j_why)] += 1
                w.writerow(row)
                continue
            row["applied"] = "no: " + prot if prot else ("yes" if write else "dry-run")
            stats["added"] += 1
            stats["lines added"] += len(add)
            w.writerow(row)
            if write and not prot:
                gal.write_text(apply_splices(g_src, [g_ins]), encoding="utf-8")
                jats.write_text(apply_splices(j_src, [j_ins]), encoding="utf-8")
                stats["articles_written"] += 1
    return stats


# ── Note markers ────────────────────────────────────────────────────────────

MARKER_LETTERS = 24
QUOTE_CHARS = "'\u2019\u2018`"


def _same_punct(a: str, b: str) -> bool:
    n = lambda x: re.sub(r"\s+", "", x).replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    return n(a) == n(b)


def print_markers(lines: list[PLine]) -> list[tuple[int, str, str, str]]:
    """Print's superscript note markers in the body: (number, the letters
    before it, the punctuation between those letters and it, the character
    after it)."""
    flow, marks = "", []
    for ln in lines:
        if ln.cls != "body":
            continue
        base = len(flow) + (1 if flow else 0)
        flow += (" " if flow else "") + ln.text
        for mark, off in ln.sup:
            marks.append((mark, base + off))
    out = []
    for mark, pos in marks:
        if not mark.isdigit():
            continue
        before = flow[:pos]
        m = re.search(r"[^\W\d_][^\w]*$", before)
        if not m:
            continue
        punct = before[m.start() + 1:].strip()
        after = flow[pos:pos + 1]
        out.append((int(mark), fold(before)[-MARKER_LETTERS:], punct, after))
    return out


def plan_markers(src: str, kind: str, lines: list[PLine], wanted: set[int]) -> tuple[list[Insert], list[Skip]]:
    """Markers print sets that the web text lost, put back after the same
    letters (occurring once in the article's own text) and the same
    punctuation, as <sup>n</sup>. A stray quote standing where the marker
    stood is replaced; a marker set as plain digits is raised."""
    if not wanted:
        return [], []
    web = parse_web(src, kind)
    end = main_end(src, kind)
    letters, idx = [], []
    for i, ch in enumerate(web.flat):
        if web.excl[i] or web.off[i] >= end:
            continue
        for c in fold(ch):
            letters.append(c)
            idx.append(i)
    lt = "".join(letters)
    found = Counter(n for n, *_ in print_markers(lines))
    ins: list[Insert] = []
    skips: list[Skip] = []
    for n, ctx, punct, after in print_markers(lines):
        if n not in wanted:
            continue
        if found[n] > 1:
            skips.append(Skip(f"print sets marker {n} more than once", 0, ctx, ""))
            continue
        at = _find_once(lt, ctx)
        if len(ctx) < MARKER_LETTERS or at < 0:
            skips.append(Skip(f"marker {n}: its words are not found once in the web text", 0, ctx, ""))
            continue
        i = idx[at + len(ctx) - 1]
        o = web.off[i]
        o = src.index(";", o) + 1 if src[o] == "&" else o + 1
        rest = src[o:o + 40]
        # The punctuation print sets between the word and the marker.
        k = 0
        while k < len(rest) and rest[k] in " .,;:)]\"'\u2019\u201d" and not _same_punct(rest[:k], punct):
            k += 1
        if not _same_punct(rest[:k], punct):
            skips.append(Skip(f"marker {n}: the punctuation differs from print", 0, ctx, rest[:20]))
            continue
        pos = o + k
        sup = f"<sup>{n}</sup>"
        sup_digits = str(n).translate(SUPERSCRIPTS)
        digits = re.match(rf"\s?(?:{n}(?!\d)|{sup_digits}(?![\u2070-\u2079\u00b9\u00b2\u00b3]))", src[pos:])
        stray = src[pos:pos + 1] in QUOTE_CHARS and after not in QUOTE_CHARS and src[pos + 1:pos + 2] == (after or "")[:1]
        if digits:
            ins.append(Insert(pos, pos + digits.end(), digits.group(0), sup))
        elif stray:
            ins.append(Insert(pos, pos + 1, src[pos], sup))
        elif src[pos:pos + 1] == "<" and not re.match(r"</?(?:em|i|strong|b|italic|bold)>", src[pos:]):
            skips.append(Skip(f"marker {n}: markup where the marker goes", 0, ctx, rest[:20]))
        else:
            ins.append(Insert(pos, pos, "", sup))
    return ins, skips


SUPERSCRIPTS = str.maketrans("0123456789", "\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079")
FROM_SUPERSCRIPT = str.maketrans("\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079", "0123456789")


def misnumbered(src: str, kind: str, lines: list[PLine]) -> bool:
    """Whether a marker the web text kept follows different words from
    print's marker of that number: the web text renumbered its markers
    (24.2 Existential Boredom: print's 5 and 6 set as 4 and 5)."""
    printed = {}
    for n, ctx, _p, _a in print_markers(lines):
        printed.setdefault(n, []).append(ctx[-12:])
    body = src[:main_end(src, kind)]
    for m in re.finditer(r"<sup>(\d{1,3})</sup>", body):
        n = int(m.group(1))
        if n not in printed:
            continue
        before = fold(html.unescape(re.sub(r"<[^>]+>", "", body[max(0, m.start() - 300):m.start()])))[-12:]
        if before and before not in printed[n]:
            return True
    return False


def web_markers(src: str, kind: str) -> list[int]:
    """The note markers in the article's own text, in order: <sup>n</sup>,
    and superscript digits set as characters ("time.\u2074")."""
    body = src[:main_end(src, kind)]
    out = []
    for m in re.finditer(r"<sup>(\d{1,3})</sup>|(?<=[^\d\s\u2070-\u2079\u00b9\u00b2\u00b3])([\u2070-\u2079\u00b9\u00b2\u00b3]{1,3})", body):
        out.append(int(m.group(1) or m.group(2).translate(FROM_SUPERSCRIPT)))
    return out


def notes_count(src: str, kind: str) -> int:
    if kind == "jats":
        m = re.search(r"<fn-group>(.*?)</fn-group>", src, re.S)
        return len(re.findall(r"<fn[\s>]", m.group(1))) if m else 0
    m = re.search(r'<div class="jats-notes">(.*?)</div>', src, re.S)
    return len(re.findall(r"<li[\s>]", m.group(1))) if m else 0


MARK_COLS = ["issue", "slug", "notes", "web_markers", "print_markers", "added", "applied", "note"]


def run_notes(toc_paths: list[Path], log_dir: Path, write: bool) -> Counter:
    log_dir.mkdir(parents=True, exist_ok=True)
    stats = Counter()
    with open(log_dir / "markers.csv", "w", newline="") as f, open(log_dir / "declined.csv", "w", newline="") as df, \
            open(log_dir / "placed.csv", "w", newline="") as pf:
        pw = csv.DictWriter(pf, ["issue", "slug", "marker", "old", "before", "after"])
        pw.writeheader()
        w = csv.DictWriter(f, MARK_COLS)
        dw = csv.DictWriter(df, ["issue", "slug", "file", "reason", "context", "web"])
        w.writeheader()
        dw.writeheader()
        for issue, slug, art, base in articles(toc_paths):
            pdf, jats, gal = Path(f"{base}.pdf"), Path(f"{base}.jats.xml"), Path(f"{base}.galley.html")
            if not (jats.exists() and gal.exists()):
                continue
            pdf = locate_pdf(pdf)  # the store's copy when listed; a missing PDF raises
            g_src, j_src = gal.read_text(encoding="utf-8"), jats.read_text(encoding="utf-8")
            n_notes = notes_count(g_src, "galley")
            have = web_markers(g_src, "galley")
            if not n_notes or len(set(have)) >= n_notes:
                continue
            stats["articles with notes short of markers"] += 1
            lines = print_lines(pdf)
            printed = [n for n, *_ in print_markers(lines)]
            row = {"issue": issue, "slug": slug, "notes": n_notes, "web_markers": " ".join(map(str, have)),
                   "print_markers": " ".join(map(str, printed)), "added": "", "applied": "", "note": ""}
            prot = protected_reason(art, issue, set())
            if notes_count(j_src, "jats") != n_notes:
                row["note"] = "galley and JATS hold different notes"
            elif not printed:
                row["note"] = "print has no superscript markers in the body"
            elif max(printed) > n_notes:
                row["note"] = "print numbers more notes than the web text holds (notes split or renumbered)"
            elif misnumbered(g_src, "galley", lines):
                row["note"] = "a web marker stands where print sets another number (markers or notes renumbered)"
            if row["note"]:
                stats["reported: " + row["note"]] += 1
                w.writerow(row)
                continue
            wanted = set(printed) - set(have)
            g_ins, g_skip = plan_markers(g_src, "galley", lines, wanted)
            j_ins, j_skip = plan_markers(j_src, "jats", lines, wanted)
            for kind, sk in (("galley", g_skip), ("jats", j_skip)):
                for x in sk:
                    dw.writerow({"issue": issue, "slug": slug, "file": kind, "reason": x.reason, "context": x.tail, "web": x.head})
            # Both copies get the same markers, or neither gets that one.
            g_new = {int(re.search(r"\d+", e.new).group()): e for e in g_ins}
            j_new = {int(re.search(r"\d+", e.new).group()): e for e in j_ins}
            both = sorted(set(g_new) & set(j_new))
            g_out = apply_splices(g_src, [g_new[k] for k in both])
            j_out = apply_splices(j_src, [j_new[k] for k in both])
            # Markers must run in order through the text afterwards.
            seq = web_markers(g_out, "galley")
            if seq != sorted(seq):
                row["note"] = "markers would be out of order; not placed"
                stats["reported: markers out of order"] += 1
                w.writerow(row)
                continue
            row["added"] = " ".join(map(str, both))
            for k in both:
                e = g_new[k]
                plain = lambda t: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", t)))
                pw.writerow({"issue": issue, "slug": slug, "marker": k, "old": e.old,
                             "before": plain(g_src[max(0, e.file_start - 120):e.file_start])[-60:],
                             "after": plain(g_src[e.file_end:e.file_end + 80])[:40]})
            left = sorted(wanted - set(both))
            if left:
                row["note"] = "not placed: " + " ".join(map(str, left))
            row["applied"] = "no: " + prot if prot else ("yes" if write else "dry-run")
            stats["markers added"] += len(both)
            stats["markers not placed"] += len(left)
            stats["articles changed"] += bool(both)
            w.writerow(row)
            if write and both and not prot:
                gal.write_text(g_out, encoding="utf-8")
                jats.write_text(j_out, encoding="utf-8")
    return stats


# ── Running over issues ─────────────────────────────────────────────────────

JOIN_COLS = ["issue", "slug", "file", "kind", "print_page", "print_tail", "print_head", "old", "new", "applied"]
SKIP_COLS = ["issue", "slug", "file", "reason", "print_page", "print_tail", "print_head"]


def articles(toc_paths: list[Path]):
    for toc_path in toc_paths:
        issue = toc_path.parent.name
        toc = json.loads(toc_path.read_text())
        for art in toc.get("articles", []):
            slug = Path(art.get("split_pdf", "")).stem
            if slug:
                yield issue, slug, art, toc_path.parent / slug


def run_paragraphs(toc_paths: list[Path], log_dir: Path, write: bool) -> Counter:
    log_dir.mkdir(parents=True, exist_ok=True)
    stats = Counter()
    known = load_words() | (corpus_words(toc_paths[0].parent.parent) if toc_paths else frozenset())
    with open(log_dir / "joins.csv", "w", newline="") as jf, open(log_dir / "declined.csv", "w", newline="") as df:
        jw, dw = csv.DictWriter(jf, JOIN_COLS), csv.DictWriter(df, SKIP_COLS)
        jw.writeheader()
        dw.writeheader()
        for issue, slug, art, base in articles(toc_paths):
            pdf, jats, gal = Path(f"{base}.pdf"), Path(f"{base}.jats.xml"), Path(f"{base}.galley.html")
            if not (jats.exists() and gal.exists()):
                stats["missing"] += 1
                continue
            pdf = locate_pdf(pdf)  # the store's copy when listed; a missing PDF raises
            prot = protected_reason(art, issue, set())
            plines = print_lines(pdf)
            seams, turns = page_turn_seams(plines)
            flow = print_flow(plines)
            stats["page_turns"] += turns
            stats["seams"] += len(seams)
            changed = False
            for path, kind in ((gal, "galley"), (jats, "jats")):
                src = path.read_text(encoding="utf-8")
                joins, skips = plan_joins(src, kind, seams, known)
                # Lists are merged on the text with the page turns joined:
                # one merge could otherwise overlap a join.
                merged = apply_splices(src, joins)
                l_joins, l_skips = plan_list_merges(merged, kind, flow)
                skips += l_skips
                for j in joins + l_joins:
                    jw.writerow({"issue": issue, "slug": slug, "file": kind, "kind": j.kind, "print_page": j.page,
                                 "print_tail": j.tail, "print_head": j.head, "old": j.old, "new": j.new,
                                 "applied": "no: " + prot if prot else ("yes" if write else "dry-run")})
                    stats[f"{kind}:{j.kind}"] += 1
                for s in skips:
                    dw.writerow({"issue": issue, "slug": slug, "file": kind, "reason": s.reason, "print_page": s.page,
                                 "print_tail": s.tail, "print_head": s.head})
                    stats[f"{kind}:declined:{s.reason}"] += 1
                if (joins or l_joins) and not prot and write:
                    path.write_text(apply_splices(merged, l_joins), encoding="utf-8")
                    changed = True
            stats["articles"] += 1
            stats["articles_written"] += changed
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("rule", choices=["paragraphs", "signoffs", "notes"])
    ap.add_argument("toc_files", nargs="+", type=Path)
    ap.add_argument("--log-dir", type=Path, required=True)
    ap.add_argument("--write", action="store_true", help="edit the JATS and galley files")
    args = ap.parse_args()
    run = {"paragraphs": run_paragraphs, "signoffs": run_signoffs, "notes": run_notes}[args.rule]
    stats = run(args.toc_files, args.log_dir, args.write)
    for k, v in sorted(stats.items()):
        print(f"{k}: {v}")


if __name__ == "__main__":
    sys.exit(main())
