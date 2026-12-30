"""Reference parser: a reference's raw text in, its fields out, each as a span.

Part of the journal pipeline (stdlib only; PyMuPDF is imported only to read a
galley's fonts). The design is docs/journal-references.md, section 2.

Three readings find a reference's parts:

1. Patterns by shape (`pattern_reading`): the reference's own punctuation.
2. Print's fonts (`print_reading`): which words the galley set in italic.
3. Crossref by DOI (`crossref_fetch`, `crossref_reading`): the kind of work, and
   whether its container title is in the text.

`parse_reference` joins them. It never changes a word: every field is a span of
the raw text, in Unicode code points (Python's own unit), half-open, and its
`value` is the slice at that span. A reading that disagrees lowers confidence;
a reference is `placed` only when its title and container are agreed.

Nothing here is specific to one journal. A site's era hints (which shape to try first for
an issue) come from `load_hints(path)`; with none, every shape is tried in the
default order.
"""

from __future__ import annotations

import html
import json
import re
import time
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

PARSER_VERSION = 'refs-5'

# The vocabularies mirror src/lib/journal-references.ts (PR a). Whole works are
# italic, parts are quoted and take an italic container.
KINDS = (
    "book", "edited_book", "chapter", "article", "magazine_article", "thesis",
    "report", "web_page", "film", "conference_paper", "unpublished", "other",
)
WHOLE_KINDS = ("book", "edited_book", "thesis", "report", "web_page", "film")
PART_KINDS = ("chapter", "article", "magazine_article", "conference_paper", "unpublished")
FIELDS = (
    "author", "year", "original_year", "title", "container", "editor", "edition",
    "translator", "volume", "issue", "pages", "place", "publisher", "series",
    "doi", "url", "accessed",
)

# A reference is placed when its title and container reach this confidence. The
# held-out measurement (scripts/pipeline/eval/references/REPORT.md) sets it.
PLACED_BAR = 0.9
# Whether a pattern reading that found every anchor of its shape (a book's place
# and publisher, an article's volume or pages) may place a reference alone.
PLACE_ON_ANCHORS = False


# ---------------------------------------------------------------- site hints --

@dataclass
class Hints:
    """Which shape to try first, by issue, and the names a site knows. Neutral by default."""
    eras: list[dict] = field(default_factory=list)  # [{"through": "12.2", "shapes": ["author_year"]}]

    journals: frozenset = frozenset()               # periodicals, by their letters and digits
    publishers: frozenset = frozenset()
    places: frozenset = frozenset()                  # towns imprints name, beyond the parser's own list
    standard_edition_books: frozenset = frozenset()  # book-length works also printed in a collected edition

    def shapes_for(self, issue: str | None) -> tuple[str, ...]:
        if issue:
            key = _issue_key(issue)
            for era in self.eras:
                if key <= _issue_key(era["through"]):
                    return tuple(era.get("shapes", ())) + tuple(s for s in SHAPES if s not in era.get("shapes", ()))
        return SHAPES


def _name_key(name: str) -> str:
    """A journal's or publisher's name, however punctuated: its letters and digits, without a leading "The"."""
    return "".join(c for c in re.sub(r"(?i)^\s*the\s+", "", name) if c.isalnum()).lower()


def hints_from(config: dict) -> Hints:
    names = lambda key: frozenset(_name_key(n) for n in config.get(key, []))  # noqa: E731
    return Hints(eras=config.get("eras", []), journals=names("journals"), publishers=names("publishers"),
                 places=names("places"),
                 standard_edition_books=names("standard_edition_books"))


def load_hints(path: str | Path | None) -> Hints:
    """A site's hints from its configuration file; a neutral default without one."""
    if not path or not Path(path).is_file():
        return Hints()
    return hints_from(json.loads(Path(path).read_text(encoding="utf-8")))


def _issue_key(issue: str) -> tuple[int, int]:
    parts = str(issue).split(".")
    return int(parts[0]), int(parts[1]) if len(parts) > 1 else 0


# The shapes a year can take, in the default order of trial: (Year) after the authors, a bare year
# after them, and a year at the end (author, title, place, publisher, year).
SHAPES = ("paren_year", "bare_year", "trailing_year")


# ------------------------------------------------------------------ patterns --

YEAR = (r'(?:\d{4}[a-z]?(?:\s*\[[^\]]*\])?(?:\s*/\s*\d{2,4}[a-z]?)?|n\.\s?d\.|forthcoming|in press)')
EDS_AUTH = r'\((?:eds?|Eds?|ed|Hrsg|Hg)\.?\)\.?|\[(?:Eds?|eds?)\.?\]'
EDS = (r'\((?:eds?|Eds?|ed|Hrsg|Hg|trans|Trans)\.?\)\.?|\[(?:Eds?|eds?)\.?\]|,?\s(?:ed\.|eds\.?|Ed\.|Eds\.?)(?=\s)')
TRANS = r'\[?(?:Trans(?:lated)?\.?|tr\.)\s'
EDN = (r'\(?\d+(?:st|nd|rd|th|\.)\s?(?:ed|edn|edition|Aufl)\.?\)?|\(?(?:rev|revised|new)\.? ed(?:ition)?\.?\)?|'
       r'\(?\d+(?:st|nd|rd|th)\s+rev\.?\s+ed\.?\)?')
JVOL = (r'(?:(?:,|\.)?\s*(?:Vol\.?\s*|Volume\s*)?\d+(?:\.\d+(?:[-–]\d+)?)?\s*(?:\(\s*[\d\-–/ ]+\s*\))?\s*[:,]|,\s*Issue'
        r'|(?:,|\.)\s*\d+\s*\(\d|\s\d+\s*:\s*\d|,\s*\d+\s*,|\.\s*(?:\d{2}|\d+\.\d+):|,?\s*\d+(?:\.\d+)?\s*pp'
        r'|\.\s\d+(?:\.\d+)?\s\(\d{4}\)|,\s(?:19|20)\d{2}\.)')
NAME = (r'(?:(?:(?:van|de|von|der|du|di|le|la)\s)?[A-Z][\w\'’\-]+(?:\s(?:van|de|von|der)\s?[A-Z]?[\w\'’\-]*|\s[A-Z][\w\'’\-]+(?=,))?,?\s'
        r'(?:[A-Z]\.\s?-?|[A-Z](?=[\s,.(])|[A-Z]{2,3}\.?(?=[\s,(]))+(?:(?<=\s)(?:De|de|van|von)(?=[\s,.(&]))?)')
AUTH = r'^(?:(?:van |de |von |du )?' + NAME + r'\s?(?:,|and|&)?\s?)+'
YB = r'^[^()]{0,60}\(\d{4}(?:[^()\[\]]|\[[^\]]*\])*\)\.?\s'
NEXT = (r'(?:' + TRANS + r'|In:?\s|in\s|[A-Z][\w.\- ]{1,40}:\s?[A-Z][\w&.\'’\- ]*'
        r'(?:Press|Books|Publish|Library|House|Sage|Routledge|Penguin|Blackwell|Verlag)|'
        r'(?:London|New York|Oxford|Cambridge|Chicago|Paris|Berlin|Boston|Albany|Evanston)\b)')
FWD_NAME = r"(?:[A-Z]\.\s?)+[A-Z][\w'’\-]+"          # J. C. Gonsiorek
PUB_WORD = r'(?:Press|Books|Publish\w*|Library|House|Sage|Routledge|Penguin|Blackwell|Verlag|University|Ltd|Macmillan|OUP|CUP)'

SE_RE = re.compile(r'(S\.\s?E\.|Standard Edition(?=[\s,]*(?:Vol\.?|Volume)\s*(?:[IVXL]+|\d+)\b))(?:[\s,]*(?:Vol\.?|Volume)\s*([IVXL]+|\d+))?(?:[\s,]*pp?\.?\s*(\d+(?:\s?[-–—]\s?\d+)?))?')

URL_RE = re.compile(r'(?:(?:Available(?:\s+at)?|Retrieved\s+from)\s*:?\s*(?:URL\s*:?\s*)?)?(?:https?://|www\.)[^\s\]\)>"]+', re.I)
DOI_RE = re.compile(r'(?:\[?doi:?\s*|https?://(?:dx\.)?doi\.org/)?(10\s?\.\d{4,9}/[^\s\]\)>"]+)', re.I)
ACC_RE = re.compile(r'[\[(]?\s*(?:Accessed|Downloaded|Listened to|Retrieved|Viewed)(?:\s+on)?\s*:?\s*([^\]\)]+?)\.?\s*(?:[\]\)]|$)', re.I)
FALL_ACC_RE = re.compile(r'(?:-\s*)?downloaded\s+(\S+)$', re.I)


@dataclass
class Span:
    field: str
    start: int
    end: int
    ordinal: int = 0
    confidence: float = 0.7
    source: str = "parser"


def _norm(raw: str) -> tuple[str, list[int]]:
    """The text with each run of whitespace as one space, and each character's raw index."""
    out: list[str] = []
    pos: list[int] = []
    prev_ws = True
    for i, ch in enumerate(raw):
        if ch.isspace():
            if prev_ws:
                continue
            out.append(" ")
            pos.append(i)
            prev_ws = True
        else:
            out.append(ch)
            pos.append(i)
            prev_ws = False
    if out and out[-1] == " ":
        out.pop()
        pos.pop()
    return "".join(out), pos


def journal_after(s: str) -> str | None:
    m = re.match(r'^(.+?)' + JVOL, s)
    if m and len(m.group(1)) < 120 and not re.search(r'\b(?:Press|Books|Publish|Trans\.|Volumes?\b)', m.group(1)):
        return m.group(1).strip(' ,.')
    return None


def cut_title(s: str) -> tuple[str, str]:
    """A title runs to the full stop (or ?/!) that ends it: not an initial, not inside brackets,
    and for ? and ! only when what follows is the next field."""
    depth = 0
    for i, ch in enumerate(s):
        if ch in '([':
            depth += 1
        elif ch in ')]':
            depth = max(0, depth - 1)
        elif ch in '.?!' and depth == 0:
            before, rest = s[:i], s[i + 1:].lstrip()
            if ch == '.' and re.search(r'(?:^|[\s.])[A-Z]$', before) and not re.match(TRANS + r'|In\s', rest):
                continue
            nxt = s[i + 1:i + 2]
            if nxt not in ('', ' ', '"', "'", '”', '’'):
                continue
            if ch in '?!' and rest and not (journal_after(rest) or re.match(NEXT, rest)
                                           or re.match(r'^[A-Z][^.,]+,\s(?:19|20)\d{2}', rest)):
                continue
            return s[:i + (1 if ch in '?!' else 0)], s[i + 1:]
    return s, ''


def tidy_whole(t: str) -> str:
    t = re.split(
        r',\s(?=' + EDN + r')|\s\((?=' + EDN + r')|,\s\(ed\.\)|\s\((?:GA|Vol|vol)\b|,?\s\((?:translated|edited|trans|ed)\b|,?\s(?:[Tt]rans(?:l|lated)?\.?|[Ee]d\.|[Ee]dited by)(?=\s|$)|,\s[A-Z][\w .]{1,30}:\s?[A-Z][\w&.\'’\- ]*'
        r'(?:Press|Books|Publish|Library|House|Verlag)|\s(?:Ed|Eds|ed|eds)\.\s|\s(?:Ed|Eds|ed|eds|Trans)$', t)[0]
    t = re.sub(r',\s[A-Z][\w ]{2,20},\s[A-Z][\w &.]{2,40}$', '', t.strip(' ,.'))
    t = re.sub(r'\s(?=(?:[A-Z][a-z]+\s){1,3}(?:University\s)?Press$)', '\x00', t).split('\x00')[0] if re.search(r'[a-z]\s(?:[A-Z][a-z]+\s){1,3}(?:University\s)?Press$', t) and len(t.split()) > 5 else t
    t = re.sub(r'(?:\s\([^()]*\))+$', '', t)
    t = re.sub(r'\s\[[^\]]+\]$', '', t.strip(' ,.'))
    return t.strip(' ,.')


def _split_names(block: str, forward: bool = False) -> list[tuple[int, int]]:
    """Each person's span within a block of names, as offsets into the block."""
    pat = FWD_NAME if forward else NAME
    spans = [(m.start(), m.end()) for m in re.finditer(pat, block)]
    spans = [(s, e) for s, e in spans if block[s:e].strip()]
    if not spans and forward is False:
        spans = [(m.start(), m.end()) for m in re.finditer(FWD_NAME, block)]
    if spans:
        out = []
        for s, e in spans:
            while e > s and block[e - 1] in ' ,.&' and not (block[e - 1] == '.' and re.search(r'\b[A-Z]\.$', block[s:e])):
                e -= 1
            out.append((s, e))
        if forward is False:
            # a last author typed initials first after the others, "Ekstein, R. & R. Wallerstein"
            lm = re.match(r'\s*(?:,|and|&)\s*(' + FWD_NAME + r')[\s.,]*$', block[spans[-1][1]:])
            if lm:
                out.append((spans[-1][1] + lm.start(1), spans[-1][1] + lm.end(1)))
        return out
    parts = [m for m in re.finditer(r'[^,&]+?(?=\s*(?:,|&|\band\b|$))', block) if m.group(0).strip()]
    chunks = re.split(r'\s+(?:and|&)\s+', block.strip(' ,.'))
    if len(chunks) > 1 and ',' in chunks[0] and all(re.fullmatch(r'[A-Z][\w\'’-]+', c.strip()) for c in chunks[0].split(',')):
        chunks = [c.strip() for c in chunks[0].split(',')] + chunks[1:]
    if len(chunks) > 1:
        out = []
        i = 0
        for c in chunks:
            j = block.find(c, i)
            out.append((j, j + len(c)))
            i = j + len(c)
        return out
    s = len(block) - len(block.lstrip(' ,'))
    e = len(block.rstrip(' ,.')) if not block.rstrip().endswith('.') else len(block.rstrip())
    return [(s, e)] if e > s else []


def pattern_reading(raw: str, issue: str | None = None, hints: Hints | None = None) -> dict:
    """Fields found by the shape patterns: {'kind', 'spans': [Span], 'anchored': bool, 'whole': span|None}."""
    hints = hints or Hints()
    t, pos = _norm(raw)
    spans: list[Span] = []

    def add(field_: str, s: int, e: int, ordinal: int = 0, conf: float = 0.8) -> None:
        if 0 <= s < e <= len(t):
            spans.append(Span(field_, pos[s], pos[e - 1] + 1, ordinal, conf))

    # -- url, doi, access date: the tail items every kind can carry
    body_end = len(t)
    url_found = False
    um = URL_RE.search(t)
    url_end = None
    if um:
        s, e = um.start(), um.end()
        us = t.find('http', s) if 'http' in t[s:e].lower() else t.find('www', s)
        while e > us and t[e - 1] in '.,;':
            e -= 1
        add('url', us, e, conf=0.95)
        url_found = True
        body_end = min(body_end, s)
        url_end = e
    dm = DOI_RE.search(t)
    if dm:
        add('doi', dm.start(1), dm.end(1) - (1 if t[dm.end(1) - 1] in '.,;' else 0), conf=0.95)
        body_end = min(body_end, dm.start())
    am = ACC_RE.search(t) or FALL_ACC_RE.search(t)
    if am:
        g = am.group(1)
        s = am.start(1)
        add('accessed', s, s + len(g.rstrip('.]) ')), conf=0.9)
        body_end = min(body_end, am.start())
    body = t[:body_end].rstrip(' -')

    if re.match(r'https?://|www\.', t) or not body.strip():
        return _finish(spans, 'web_page', None, False, pos)

    # -- author and year
    am_ = re.match(AUTH, body)
    window = body[:(am_.end() + 40) if am_ else 90]
    ym = None
    for shape in hints.shapes_for(issue):
        if shape == 'trailing_year':
            break                       # found after the title, below
        if shape == 'paren_year':
            ym = re.search(r'\(\s*' + YEAR + r'\s*(?:,[^)]*)?\)\.?', window)
            if ym is None:
                # a long author list runs past the window: the first (Year), if only names precede it
                m2 = re.search(r'\(\s*' + YEAR + r'\s*(?:,[^)]*)?\)\.?', body[:900])
                if m2:
                    pre = body[:m2.start()].rstrip(' ,.')
                    am2 = re.match(AUTH, pre)
                    if am2 and am2.end() >= len(pre) - 1:
                        ym = m2
        else:
            ym = re.search(r'(?<=[\s,.])(?:19|20)\d{2}[a-z]?(?:\s?/\s?\d{4}[a-z]?)?\.?(?=[\s,]|$)', window)
        if ym:
            break
    rest_start = 0
    if ym:
        a_end = ym.start()
        author_block = body[:a_end]
        year_txt = ym.group(0)
        yy = re.search(r'\d{4}[a-z]?(?:\s*/\s*\d{2,4}[a-z]?)?|n\.\s?d\.|forthcoming|in press', year_txt)
        dual = re.fullmatch(r'(\d{4})([a-z]?)\s*/\s*(\d{4}[a-z]?)', yy.group(0)) if yy else None
        if dual and int(dual.group(1)) < int(dual.group(3)[:4]):
            # "1927/1962": the work's own year, then its edition's: split as "1962 [1927]" is
            o_end = ym.start() + yy.start() + len(dual.group(1)) + len(dual.group(2))
            add('original_year', ym.start() + yy.start(), o_end, conf=0.9)
            add('year', ym.start() + yy.end() - len(dual.group(3)), ym.start() + yy.end(), conf=0.95 if year_txt.startswith('(') else 0.8)
        elif yy:
            add('year', ym.start() + yy.start(), ym.start() + yy.end(), conf=0.95 if year_txt.startswith('(') else 0.8)
            ob = re.search(r'\[\s*(\d{4}[a-z]?)', year_txt)
            if ob:
                add('original_year', ym.start() + ob.start(1), ym.start() + ob.end(1), conf=0.9)
        rest_start = ym.end()
    elif am_:
        author_block = am_.group(0)
        rest_start = am_.end()
    else:
        author_block = ''
    if author_block.strip(' ,'):
        lead = len(author_block) - len(author_block.lstrip())
        editor_style = re.search(EDS_AUTH, author_block)
        field_ = 'author'
        if editor_style:
            field_ = 'editor'
            author_block = author_block[:editor_style.start()]
        for k, (s, e) in enumerate(_split_names(author_block)):
            add(field_, s, e, k, 0.85)
    rest = body[rest_start:]
    lead_trim = len(rest) - len(rest.lstrip(' .,'))
    rest_off = rest_start + lead_trim
    rest = rest.lstrip(' .,')

    # -- title: a quoted part, or up to the full stop
    q = re.match(r'^([\'‘"“])(.+?)([\'’"”])(?=[.,]?\s|$)[.,]?\s*(.*)$', rest)
    if q and re.match(r'(?:and|or|but|of|for|with|the|is|are|to)\b', q.group(4)):
        q = None                       # 'Survivors' and 'victims': a quote inside the title, not its end
    lm = None if q or cut_title(rest)[1].strip() else re.search(r'\s[Ii]n\s+(?=(?:' + FWD_NAME + r'|' + NAME + r')[^()]{0,60}\([Ee]ds?\.?\))', rest)
    if lm:
        part, after = rest[:lm.start()], rest[lm.start() + 1:]
        part_off = rest_off
    elif q:
        part, after = q.group(2), q.group(4)
        part_off = rest_off + q.start(2)
        after_off = rest_off + q.start(4)
    if not lm and not q:
        part, after = cut_title(rest)
        part_off = rest_off
        after = after.lstrip(' .,')
    after_off = len(body) - len(after) if after else len(body)

    kind: str | None = None
    whole_span: tuple[int, int] | None = None
    anchored = False
    part_end = part_off + len(part)

    ch = re.match(r'^(?:' + TRANS + r'[^.\]]+(?:\.[^.\]]+)?[.\]]+\s?)?(?:\(\d{4}\)\.?\s)?[Ii]n:?\s+(.*)$', after)
    j_after = journal_after(after) if after else None
    se_m = None if q else re.match(SE_RE, after)
    if ch:
        inbody = ch.group(1)
        in_off = len(body) - len(inbody)
        j = journal_after(inbody)
        if j and re.search(r'Journal|Review|Quarterly|Studies|Psycholog', j):
            kind = 'article'
            w = j
            ws = body.find(w, in_off)
            _title(add, 'ti', part, part_off, kind, 0.7)
            if ws >= 0:
                add('container', ws, ws + len(w), conf=0.7)
                whole_span = (ws, ws + len(w))
            tail_from = (ws + len(w)) if ws >= 0 else in_off
            anchored = _article_tail(add, body, tail_from)
        else:
            kind = 'chapter'
            b2 = re.sub(YB, '', inbody)
            e_all = list(re.finditer(EDS, b2))
            if e_all and re.search(r'[a-z]{3}\.\s', b2[:e_all[0].start()]):
                book = b2
            elif e_all:
                book = b2[e_all[0].end():].lstrip(' .,')
            else:
                book = re.sub(r'^[^()]{0,60}\(\d{4}[^)]*\)\.?\s', '', b2)
                book = re.sub(AUTH, '', book) if book == b2 else book
                book = re.sub(r'^(?:[A-Z][\w\-]+,\s(?:[A-Z]\.?)+\s(?:and|&)\s)?[A-Z][\w\-]+,\s[A-Z]\s', '', book)
            book = re.sub(YB, '', book)
            bt, _ = cut_title(book)
            bt = re.split(r'\s\((?=pp|\d+(?:st|nd|rd|th))|,\s(?=pp|Vol)', bt)[0]
            w = tidy_whole(bt)
            ws = body.find(w, in_off) if w else -1
            # "In Lapis 4.": a periodical's name and the number of its issue, not a book called "Lapis 4"
            lap = None if e_all or not w else re.fullmatch(r"([A-Z][\w&'’-]*(?:\s[A-Z][\w&'’-]*){0,3})\s+(\d{1,3})", w)
            if lap and alnum(lap.group(1)) in alnum(author_block):
                lap = None                   # "In Freud 54": the author's collected works, volume 54
            if lap:
                kind = 'article'
            _title(add, 'ti', part, part_off, kind, 0.7)
            if lap and ws >= 0:
                add('container', ws, ws + lap.end(1), conf=0.7)
                add('issue', ws + lap.start(2), ws + lap.end(2), conf=0.7)
                whole_span = (ws, ws + lap.end(1))
                anchored = _book_tail(add, body, ws + len(w), chapter=True)
            elif ws >= 0:
                add('container', ws, ws + len(w), conf=0.7)
                whole_span = (ws, ws + len(w))
                _editors(add, body, in_off, ws)
                tail_from = ws + len(w)
                anchored = _book_tail(add, body, tail_from, chapter=True)
    elif se_m:
        # a paper in Freud's Standard Edition, "S.E. Vol. XI p.161": a part, and the edition is its container
        kind = 'chapter'
        _title(add, 'ti', part, part_off, kind, 0.7)
        add('container', after_off + se_m.start(1), after_off + se_m.end(1), conf=0.7)
        whole_span = (after_off + se_m.start(1), after_off + se_m.end(1))
        if se_m.group(2):
            add('volume', after_off + se_m.start(2), after_off + se_m.end(2), conf=0.8)
        if se_m.group(3):
            add('pages', after_off + se_m.start(3), after_off + se_m.end(3), conf=0.8)
        anchored = bool(se_m.group(2) or se_m.group(3))
    elif j_after:
        kind = 'article'
        ws = body.find(j_after, after_off)
        _title(add, 'ti', part, part_off, kind, 0.7)
        if ws >= 0:
            add('container', ws, ws + len(j_after), conf=0.7)
            whole_span = (ws, ws + len(j_after))
            anchored = _article_tail(add, body, ws + len(j_after))
    elif q and re.match(r'^[A-Z][\w&\' ]+\.?$', after) and not re.search(r'Press|Books|Publish', after):
        kind = 'article'
        w = after.strip(' .')
        ws = body.find(w, after_off)
        _title(add, 'ti', part, part_off, kind, 0.6)
        if ws >= 0:
            add('container', ws, ws + len(w), conf=0.6)
            whole_span = (ws, ws + len(w))
    elif (not q and not re.search(PUB_WORD, after) and re.match(r"^[A-Z][\w&' ]{2,40}\.?$", after)
          and (len(part.split()) >= 6 or url_found)):
        kind = 'magazine_article' if url_found else 'article'
        w = after.strip(' .')
        ws = body.find(w, after_off)
        _title(add, 'ti', part, part_off, kind, 0.55)
        if ws >= 0:
            add('container', ws, ws + len(w), conf=0.55)
            whole_span = (ws, ws + len(w))
    else:
        jm2 = re.match(r'^([A-Z][^.,:]+?)(?:,\s(?:19|20)\d{2}|\.\s(?:January|February|March|April|May|June|July|August|September|October|November|December|Spring|Summer|Autumn|Winter|Issue))', after)
        if jm2 and (q or len(part.split()) > 6):
            kind = 'article'
            w = jm2.group(1).strip()
            ws = body.find(w, after_off)
            _title(add, 'ti', part, part_off, kind, 0.6)
            if ws >= 0:
                add('container', ws, ws + len(w), conf=0.6)
                whole_span = (ws, ws + len(w))
                anchored = _article_tail(add, body, ws + len(w))
        else:
            kind = 'book'
            w = tidy_whole(part)
            ws = body.find(w, part_off) if w else -1
            if re.search(r'\b[Uu]npublished\b', after):
                kind = 'unpublished'
            elif re.search(r'\b(?:thesis|dissertation|PhD|Ph\.D)\b', after, re.I):
                kind = 'thesis'
            if ws >= 0:
                add('title', ws, ws + len(w), conf=0.7)
                whole_span = (ws, ws + len(w))
                if kind == 'unpublished':
                    pass
                anchored = _book_tail(add, body, ws + len(w), chapter=False)
                if re.search(EDS, body[:ws]):
                    pass
            if re.search(EDS, rest[:len(part) + 40]) and kind == 'book':
                tail = body[(ws + len(w)) if ws >= 0 else 0:]
                if re.search(r'\((?:ed|eds|Ed|Eds)\.?\)', tail) or re.search(r'\bEd\.', tail):
                    kind = 'edited_book'
    if not any(sp.field == 'year' for sp in spans):
        floor = whole_span[1] if whole_span else 0
        ys_ = [m for m in re.finditer(r'(?<![\d\w:\-–./])((?:19|20)\d\d[a-z]?)(?![\d\w\-–])', body) if m.start() >= floor]
        if ys_:
            m = ys_[-1]
            add('year', m.start(1), m.end(1), conf=0.7)
    if kind == 'unpublished' and whole_span:
        # an unpublished work is a part: quote it
        spans[:] = [Span('title', s.start, s.end, s.ordinal, 0.6) if s.field == 'title' else s for s in spans]
    return _finish(spans, kind, whole_span, anchored, pos)


def _title(add, name: str, part: str, off: int, kind: str, conf: float) -> None:
    core = part.strip(' .,')
    lead = len(part) - len(part.lstrip(' .,'))
    # a part's title keeps a closing ? or !, drops a full stop
    add('title', off + lead, off + lead + len(core), conf=conf)


def _article_tail(add, body: str, start: int) -> bool:
    tail = body[start:]
    vol = iss = pages = None
    m = re.search(r'\b(\d{1,3})\.(\d{1,2}(?:\s*[-–]\s*\d{1,2})?)\b(?!\.\d)', tail)
    if m and not re.search(r'\d{4}', m.group(0)):
        vol, iss = (m.start(1), m.end(1)), (m.start(2), m.end(2))
        after = m.end()
    else:
        m = re.search(r'(?:Vol(?:ume)?\.?\s*)(\d+)\W+(?:No|Issue|Number)\.?:?\s*(\d+)', tail, re.I)
        if m:
            vol, iss = (m.start(1), m.end(1)), (m.start(2), m.end(2))
            after = m.end()
        else:
            m = re.search(r'\b(\d{1,3})\s*\(\s*([\d\-–/ ]+?)\s*\)', tail)
            if m and not re.match(r'(?:1[5-9]|20)\d\d$', m.group(2).strip()):
                vol, iss = (m.start(1), m.end(1)), (m.start(2), m.end(2))
                after = m.end()
            else:
                m = re.search(r'(?:Issue:?|č\.|\bNo\.|\bNr\.)\s*(\d+(?:\s*[-–]\s*\d+)?)', tail)
                if m:
                    iss = (m.start(1), m.end(1))
                    after = m.end()
                    vm = re.search(r'(\d{1,3})\s*[,:.]?\s*$', tail[:m.start()])
                    if vm:
                        vol = (vm.start(1), vm.end(1))
                else:
                    m = re.search(r'(?:^|[,\s.])(\d{1,3})\s*[:,](?=\s*(?:(?:č|No|no|Nr)\.?\s*|pp?\.?\s*)?\d)', tail)
                    if m:
                        vol = (m.start(1), m.end(1))
                        after = m.end()
                    else:
                        after = 0
    if vol and not iss:
        im = re.match(r'\s*[,:]?\s*(?:č\.|No\.|no\.|Nr\.)\s*(\d+(?:\s*[-–]\s*\d+)?)', tail[after:])
        if im:
            iss = (after + im.start(1), after + im.end(1))
            after += im.end()
    pm = re.match(r'\s*(?:\(\s*(?:19|20)\d\d\s*\))?\s*(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Spring|Summer|Autumn|Winter)\s*)?[:,.]?\s*(?:pp?\.?\s*)?([A-Za-z]?\d+(?:\s?[-–—]\s?[A-Za-z]?\d+|\s\d{1,4}(?=\.?$))?)', tail[after:])
    if pm and not re.match(r'(?:19|20)\d\d\b', pm.group(1)):
        pages = (after + pm.start(1), after + pm.end(1))
    elif (pm2 := re.search(r'\bpp?\.?\s*([A-Za-z]?\d+(?:\s?[-–—]\s?\d+)?)', tail)):
        pages = (pm2.start(1), pm2.end(1))
    for name, rng in (('volume', vol), ('issue', iss), ('pages', pages)):
        if rng:
            add(name, start + rng[0], start + rng[1], conf=0.85)
    return bool(vol or pages)


def _editors(add, body: str, in_off: int, container_start: int) -> None:
    region = body[in_off:container_start]
    cut = re.search(EDS, region)
    block = region[:cut.start()] if cut else region
    block = re.sub(r'\(\d{4}[^)]*\)\.?', ' ', block)
    block = re.sub(r'\(\s*(?:eds?|Eds?)\.?\s*\)', '', block)
    if re.search(r'[a-z]{3}\.\s', block) and not cut:
        return
    forward = bool(re.search(FWD_NAME, block)) and not re.search(NAME, block)
    k = 0
    for s, e in _split_names(block, forward):
        if len(block[s:e].strip()) >= 3 and re.search(r'[A-Z]', block[s:e]):
            add('editor', in_off + s, in_off + e, k, 0.7)
            k += 1


def _book_tail(add, body: str, start: int, chapter: bool) -> bool:
    tail = body[start:]
    off = start
    # edition and series come first, then translator, pages; what is left is place and publisher
    em = re.search(EDN, tail)
    used: list[tuple[int, int]] = []
    if em:
        g = em.group(0).strip('()., ')
        s = off + em.start() + em.group(0).find(g)
        add('edition', s, s + len(g), conf=0.8)
        used.append((em.start(), em.end()))
    sm = re.search(r'\(((?:GA|Vol\.?|vol\.?)\s*\d+)\)', tail)
    if sm:
        add('series', off + sm.start(1), off + sm.end(1), conf=0.7)
        used.append((sm.start(), sm.end()))
    tm = re.search(TRANS + r'(?:by\s+)?', tail)
    if tm:
        names = _translator_names(tail[tm.end():])
        for k, (s, e) in enumerate(names):
            add('translator', off + tm.end() + s, off + tm.end() + e, k, 0.75)
        if names:
            used.append((tm.start(), tm.end() + names[-1][1]))
    ei = re.search(r'(?:\((?:ed|eds)\.?\)|\b[Ee]ds?\.|\([Ee]ds?\))\s*', tail)
    if ei and not chapter:
        blk = re.match(r'(?:(?:' + FWD_NAME + r'|' + NAME + r')(?:\s*(?:,|and|&)\s*)?)+', tail[ei.end():])
        if blk:
            for k, (s_, e_) in enumerate(_split_names(blk.group(0), forward=bool(re.search(FWD_NAME, blk.group(0))))):
                add('editor', off + ei.end() + s_, off + ei.end() + e_, k, 0.7)
            used.append((ei.start(), ei.end() + blk.end()))
    pg = re.search(r'\(?\b[Pp]p?\.?\s*(\d+(?:\s?[-–—]\s?\d+)?)\)?', tail)
    if not pg and chapter:
        # a bare range of its own between the container and the publisher: "... race. 173-188. Albany:"
        pg = re.search(r'(?:^|(?<=[.,]\s))(?!(?:19|20)\d\d\b)(\d{1,4}\s?[-–—]\s?\d{1,4})\.?(?=\s|$)', tail)
    if pg and chapter:
        add('pages', off + pg.start(1), off + pg.end(1), conf=0.85)
        used.append((pg.start(), pg.end()))
    for pm_ in re.finditer(r'\([^()]*\)', tail):
        used.append((pm_.start(), pm_.end()))
    clean = list(tail)
    for s, e in used:
        for i in range(s, min(e, len(clean))):
            clean[i] = ' '
    ct = ''.join(clean)
    place = pub = None
    pm = re.search(
        r"(?<![\w])((?:N\.Y\.|[A-Z][\w'’-]*)(?:\s[A-Z][\w'’-]*){0,2}(?:,\s(?:[A-Z]{2}|[A-Z]\.[A-Z]\.|N\.Y\.|England|UK|USA|New (?:Jersey|York|Hampshire|Mexico)))?)\s*:\s*"
        r"([^\W\d_][^:]*?)(?=\s*(?:(?<![\s.:][A-Z])\.(?:\s|$)|,\s*(?:\d{4}|pp)|\s*$|\.\s*\())", ct)
    if pm:
        place, pub = (pm.start(1), pm.end(1)), (pm.start(2), pm.end(2))
        # a publisher's abbreviated words run on to the end: "Państw. Zakł. Wydawn. Lek."
        run_on = re.fullmatch(r'(?:\.\s+[A-Z][^\s.]{0,12})+\.?\s*', ct[pub[1]:])
        if run_on:
            pub = (pub[0], len(ct.rstrip(' .')))
        if re.search(PUB_WORD, ct[place[0]:place[1]]) and not re.search(PUB_WORD, ct[pub[0]:pub[1]]):
            place, pub = pub, place
    else:
        pm = re.match(r"^[\s.,]*([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\s*,\s*([A-Z][^,.]*?)(?:\s*,\s*\d{4})?[.,]?\s*$", ct)
        if pm:
            place, pub = (pm.start(1), pm.end(1)), (pm.start(2), pm.end(2))
            if _is_place(ct[pub[0]:pub[1]]) and not _is_place(ct[place[0]:place[1]]):
                place, pub = pub, place            # "Nijhoff, The Hague": the publisher comes first
        else:
            pm = re.match(r"^[\s.,]*([A-Z][\w &.,'’-]*?)\.?\s*$", ct)
            pm2 = re.match(r"^[\s.,]*([A-Z][a-z]+)\.\s+([A-Z][\w &-]+?)\.?\s*$", ct)
            pm3 = re.match(r"^[\s.,]*([A-Z][\w &.'’-]*?" + PUB_WORD + r")\.\s+([A-Z][a-z]+)\s*$", ct)
            pm4 = re.match(r"^[\s.,]*([A-Z][\w'’-]+)\.?\s*$", ct)
            pm5 = re.match(r"^[\s.,]*((?:[A-Z]\.\s?)+[A-Z][\w'’-]+(?:\s[A-Z][\w'’-]+){0,2})\.?\s*$", ct)
            if pm3:
                pub, place = (pm3.start(1), pm3.end(1)), (pm3.start(2), pm3.end(2))
            elif pm2:
                place, pub = (pm2.start(1), pm2.end(1)), (pm2.start(2), pm2.end(2))
            elif pm and re.search(PUB_WORD, pm.group(1)):
                pub = (pm.start(1), pm.end(1))
            elif pm4 and not chapter:
                pub = (pm4.start(1), pm4.end(1))
            elif pm5 and not chapter:
                pub = (pm5.start(1), pm5.end(1))          # a publisher named by initials: "D. Van Nostrand"
    if pub:
        pub = (pub[0], pub[0] + len(ct[pub[0]:pub[1]].rstrip(' ,;')))
        # a range after the publisher is pages, a series name after it is the series: "Cassell, 340-368"
        tail_pg = re.search(r',\s*(\d{1,4}\s?[-–—]\s?\d{1,4})$', ct[pub[0]:pub[1]])
        if tail_pg:
            add('pages', off + pub[0] + tail_pg.start(1), off + pub[0] + tail_pg.end(1), conf=0.8)
            pub = (pub[0], pub[0] + tail_pg.start())
        tail_sr = re.search(r',\s*([A-Z][^,]*\b(?:Library|Series|Collection|Studies|Classics|Monographs)\b[^,]*)$', ct[pub[0]:pub[1]])
        if tail_sr:
            add('series', off + pub[0] + tail_sr.start(1), off + pub[0] + tail_sr.end(1), conf=0.7)
            pub = (pub[0], pub[0] + tail_sr.start())
        add('publisher', off + pub[0], off + pub[1], conf=0.75)
    if place:
        add('place', off + place[0], off + place[1], conf=0.75)
    return bool(pub and place)


# Cities a book's imprint names, so a "publisher, place" order is told from "place, publisher".
_PLACES = frozenset(p.lower() for p in (
    "London New York Oxford Cambridge Paris Berlin Boston Chicago Albany Evanston Hove Abingdon Philadelphia Princeton "
    "Stanford Edinburgh Dublin Glasgow Manchester Leiden Amsterdam Rotterdam Utrecht Brussels Vienna Zurich Zürich "
    "Basel Bern Geneva Munich Hamburg Frankfurt Heidelberg Tübingen Stuttgart Leipzig Cologne Köln Madrid Barcelona "
    "Lisboa Lisbon Warszawa Praha Lisse Rome Milan Turin Florence Naples Athens Moscow Warsaw Prague Budapest Stockholm Copenhagen Oslo Helsinki "
    "Toronto Montreal Ottawa Vancouver Sydney Melbourne Wellington Auckland Johannesburg Cape Town Delhi Mumbai "
    "Calcutta Tokyo Kyoto Beijing Shanghai Hong Kong Singapore Dordrecht Hillsdale Thousand Oaks Newbury Park "
    "Beverly Hills Harmondsworth Harlow Basingstoke Leicester Birmingham Bristol Brighton Liverpool Pittsburgh "
    "Washington Baltimore Berkeley Los Angeles San Francisco Seattle Austin Durham Ithaca Madison Minneapolis "
    "Notre Dame Bloomington Urbana Cleveland Detroit Atlanta Dallas Houston Boulder Mahwah New Haven The Hague "
    "Den Haag Lisbon Lausanne Louvain Leuven Bonn Freiburg Göttingen Marburg Wiesbaden Dresden Vienna Salzburg "
    "Jerusalem Tel Aviv Cairo Istanbul Mexico City Buenos Aires São Paulo Rio de Janeiro Santiago Lima").split()
) | {"the hague", "new york", "los angeles", "san francisco", "hong kong", "cape town", "new haven", "notre dame",
     "thousand oaks", "newbury park", "beverly hills", "tel aviv", "mexico city", "buenos aires", "são paulo",
     "rio de janeiro", "den haag"}


# towns of more than one word, and places the list of single words misses
_TOWNS = ("englewood cliffs", "thousand oaks", "newbury park", "upper saddle river")
_PLACES_LONG = ("new jersey", "uk", "usa", "vilnius", "northvale", "hillsdale", "mahwah") + _TOWNS


def _is_place(s: str) -> bool:
    return s.strip(" .,").lower() in _PLACES or s.strip(" .,").lower() in _PLACES_LONG


def _translator_names(s: str) -> list[tuple[int, int]]:
    m = re.match(r'(?:' + NAME + r'(?:\s*(?:,|and|&)\s*)?)+', s)
    if m and m.group(0).strip():
        block = m.group(0)
        out = _split_names(block)
        return out
    m = re.match(r"(?:[A-Z][\w'’\-.]*(?:\s(?:[A-Z][\w'’\-.]*)){0,3})", s)
    if m:
        words = list(re.finditer(r"\S+", m.group(0)))
        for w in words[:-1]:
            if w.group(0).endswith('.') and len(w.group(0).rstrip('.')) > 1:
                m = re.match(r".{%d}" % w.end(), s)
                break
        e = m.end()
        while e > 0 and s[e - 1] in '. ,':
            e -= 1
        return [(0, e)] if e else []
    return []


def _finish(spans: list[Span], kind, whole_span, anchored: bool, pos: list[int]) -> dict:
    whole = (pos[whole_span[0]], pos[whole_span[1] - 1] + 1) if whole_span else None
    return dict(kind=kind, spans=spans, anchored=anchored, whole=whole)


# ------------------------------------------------------------ print's own spans --

_MONTHS = r"(?:January|February|March|April|May|June|July|August|September|October|November|December|Spring|Summer|Autumn|Winter)"
_EDITION_ANY = r"\(?\b(?:\d+\s*(?:st|nd|rd|th|\.)\s*)?(?:(?:rev|revised|new|enlarged)\.?\s*)?(?:[Ee]d|[Ee]dn|[Ee]dition|Aufl|Auflage)\b\.?[^()]{0,20}\)?"


def _trim_run(raw: str, s: int, e: int) -> tuple[int, int]:
    """An italic run less what print sets italic with a title but is not part of it: the year before it,
    and the stops, edition and volume after it."""
    m = re.match(r"(?:\s|[.,;:]|\(\s*(?:1[5-9]|20)\d\d[a-z]?[^()]{0,20}\)|In:?\s)*", raw[s:e])
    s += m.end() if m else 0
    while True:
        chunk = raw[s:e]
        cut = re.search(r"(?:[\s.,;:('‘“\"]+|\s*\(\s*(?:1[5-9]|20)\d\d[a-z]?\s*\)\.?|,\s*(?:\(?\s*[Vv]ol(?:ume)?s?\.?\s*)?[\dIVXL]+(?:[\s.:\-–()]*\d+)*\)?"
                        r"|\s+[Vv]ol\.?\s*[\dIVXL]+|,?\s*" + _EDITION_ANY + r")$", chunk)
        if not cut or cut.start() == len(chunk):
            break
        e = s + cut.start()
    while e > s and raw[s:e].count(")") < raw[s:e].count("(") and raw[s:e].rstrip().endswith("("):
        e -= 1
    return s, e


def _candidates(raw: str, runs: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out = []
    for s, e in runs:
        s, e = _trim_run(raw, s, e)
        t = raw[s:e]
        if e > s and re.search(r"[^\W\d_]{3}", t) and not re.fullmatch(r"(?:et al\.?|ibid\.?|S\.?\s?E\.?)", t):
            out.append((s, e))
    return out


_PLACE_WORD = r"(?:N\.Y\.|[A-Z][\w'’.-]*)"
# What may follow a book's title: nothing, an imprint, an edition, translator, editors, pages, a year, a link.
_AFTER_BOOK = re.compile(
    r"^(?:[\s.,;:?!'’”\"\]\)]|–|—)*(?:$|\(|\[|\d|https?:|www\.|doi|DOI|Available|Retrieved|Trans|trans|Tr\.|Translated|translated|"
    r"(?:(?:[A-Z][\w'’-]+,\s(?:[A-Z]\.\s?)+|(?:[A-Z]\.\s?)+[A-Z][\w'’-]+)(?:\s*(?:,|and|&)\s*)?)+\s*[\(\[]\s*[Ee]ds?\.?|"
    r"Ed\.|Eds|ed\.|Edited|edited|Rev|Vol|vol|pp|p\.|" + _MONTHS + r"|" + _PLACE_WORD + r"(?:\s" + _PLACE_WORD + r"){0,3}(?:\s*(?:,|and|&|/)\s*" + _PLACE_WORD + r"(?:\s" + _PLACE_WORD + r"){0,3}){0,3}\s*:|"
    r"[^:]{0,30}?\b[A-Z]\b\.?[^:]{0,60}?[\(\[]\s*(?:[Ee]ds?\b|[Tt]rans)|"
    r"[^.:]{0,60}?\b(?:Inc|Co|Ltd|Publications|Éditions|Editions|Editora|Edizioni|Verlag|Editorial)\b|"
    r"(?:[A-Z]\w+\s)?(?:[Ee]dition|[Ee]d\.|edn)\b|(?:Second|Third|Fourth|Fifth|Revised|New)\s|Original|Ch\.|"
    r"Doctoral|Academic|Unpublished|PhD|Ph\.D|M[AS][c]?\s|Reprint|Preface|Foreword|Introduction by|Documentary|Film\b|Video\b|[^.:]{0,40}?(?:[Tt]hesis|[Dd]issertation)\b|"
    r"Frankfurt(?:\s?a\.?\s?M\.?|\s?am Main)\s*:|[A-Z]\w+\s(?:de|upon|on|am)\s[A-Z]\w+\s*:|"
    r"[^.:]{0,60}?\b" + PUB_WORD + r"\b|" + _PLACE_WORD + r"(?:\s(?:of|and|&|the|" + _PLACE_WORD + r")){0,4}\s*(?:,\s*" + _PLACE_WORD +
    r"(?:\s" + _PLACE_WORD + r"){0,3})?[.,]?\s*(?:\(?(?:1[5-9]|20)\d\d\)?\.?)?\s*(?:\[[^\]]*\]\.?)?\s*(?:https?:\S+)?$)")
# What may follow a journal's name: its volume, issue, date, pages, link.
_AFTER_JOURNAL = re.compile(
    r"^(?:[\s.,;:'’”\"\]\)]|–|—|-)*(?:$|\d|\(|\[|[Vv]ol|[Nn]o\b|[Nn]os?\.|[Nn]r\.|č\.|Issue|issue|Number|Part|pp|p\.|P\.|https?:|www\.|doi|DOI|"
    r"V\d|Retrieved|Available|Online|online|" + _MONTHS + r"|[IVXL]+\b|s\.\s?\d)")
_NOT_A_TITLE = re.compile(
    r"https?:|www\.|\bpp?\.\s?\d|\b(?:eds?|Eds?)\.\)|\(\s*(?:eds?|Eds?)\.?\s*\)|\bIn:\s|\bTrans(?:lated)?\b\.?\s(?:by\s)?[A-Z]|"
    r"\b[Pp]aper (?:presented|given|read|delivered)|\b(?:Press|Publishers?|Publishing|Verlag)\b|\b(?:Routledge|Blackwell)\.?$|\((?:1[5-9]|20)\d\d[a-z]?\)|\bAvailable at\b|"
    r"\((?:[Ii]n [Pp]rint|in press)\)|\.\s+(?:London|New York|Oxford|Cambridge|Chicago|Paris)\s*:")


def _balanced(t: str) -> bool:
    if t.count("(") != t.count(")") or t.count("[") != t.count("]"):
        return False
    if t.count("“") != t.count("”") or t.count('"') % 2:
        return False
    opening = len(re.findall(r"(?<!\w)‘", t)) + len(re.findall(r"(?<![\w.?!])'(?=\w)", t))
    closing = len(re.findall(r"’(?!\w)", t)) + len(re.findall(r"(?<=[\w.?!,])'(?!\w)", t))
    return not opening or closing >= opening


def shape_doubts(raw: str, kind: str | None, spans: dict[str, tuple[int, int]]) -> list[str]:
    """Why the title and journal or book spans cannot be trusted, whatever agreed with them. Empty: no doubt.

    Each is a test of the reference's own text: a title holds no imprint, address or editor; brackets and
    quote marks in it pair; and what stands next to it is something that can stand there. A sentence left
    over after a title (a subtitle cut off, a journal's name cut short) is a doubt."""
    out: list[str] = []
    title, container = spans.get("title"), spans.get("container")
    whole = title if kind in WHOLE_KINDS else container
    for name, sp in (("title", title), ("container", container)):
        if not sp:
            continue
        t = raw[sp[0]:sp[1]]
        if not _balanced(t):
            out.append(f"{name}: brackets or quote marks do not pair")
        if _NOT_A_TITLE.search(t):
            out.append(f"{name}: holds something that is not a title")
        if name == "title" and kind in PART_KINDS and sp[0]:
            # the quote marks round a title pair outside it: one before and none after means the span is wrong
            before = raw[sp[0] - 1] in "'‘\"“"
            after = bool(re.match(r"[.,?!]*['’\"”]", raw[sp[1]:]))
            if before != after and not (after and t[:1] in "'‘\"“") and not (before and t.rstrip(".,?!")[-1:] in "'’\"”"):
                out.append("title: its quote marks do not match")
        if not re.search(r"[^\W\d_]{2}", t) or re.match(r"[(\[,.;:&]", t):
            out.append(f"{name}: does not read as a title")
        if re.search(r"[a-z]{3}\.[A-Z][a-z]{2}", t):
            out.append(f"{name}: a stop runs into the next word")
        last = re.search(r"\.\s*([A-Z][\w'’-]+(?:\s[A-Z][\w'’-]+)?)$", t)
        if last and _is_place(last.group(1)):
            out.append(f"{name}: ends in a city")
        if re.search(r",\s*\d{1,3}$", t):
            out.append(f"{name}: ends in a number")
        if (name == "container" and kind in ("article", "magazine_article") and re.search(r"\b(?:Convention|Conference|Congress|Symposium|Annual Meeting)\b", t)
                and not re.search(r"Proceedings|Series|Journal|Review", t)
                and not re.search(r"\d+\s*\(\s*\d|\bpp?\.\s?\d|,\s*\d+\s*[-–]\s*\d+", raw[spans[name][1]:])):
            out.append("container: a conference, not a publication")
        if re.match(r"(?:In|Trans|Ed|Eds)\b[.:]?\s", t) and name == "container":
            out.append(f"{name}: starts with a word that is not part of it")
    if kind in ("conference_paper", "unpublished"):
        return out
    if kind in WHOLE_KINDS and whole:
        if not _AFTER_BOOK.match(raw[whole[1]:]):
            out.append("an unexplained sentence follows the title")
    elif kind in PART_KINDS and title and container:
        if title[1] > container[0]:
            out.append("title and container overlap")
            return out
        gap = raw[title[1]:container[0]]
        if kind in ("article", "magazine_article"):
            if not re.fullmatch(r"[\s.,;:?!'’”\"–—-]*(?:\(\d{4}[^)]*\)[\s.,]*)?(?:(?:[Ii]n|[Ii]n:)\s+)?(?:\[[^\]]*\][\s.,]*)?", gap):
                out.append("words stand between the title and the journal")
            elif not _AFTER_JOURNAL.match(raw[container[1]:]):
                out.append("the journal's name is cut short or runs on")
            if re.search(r"\b(?:1[5-9]|20)\d\d\b|\bpp\b|\b[Vv]ol\b|\bIssue\b", raw[container[0]:container[1]]):
                out.append("the journal's name holds a year or volume")
        else:
            words = [w for w in re.findall(r"\b[a-z]{2,}\b", gap) if w not in ("in", "ed", "eds", "trans", "and", "by", "the", "of", "von", "van", "de")]
            if len(words) > 2:
                out.append("words stand between the title and the book")
            if not re.match(r"[\s.,;:?!'’”\"–—-]*(?:\([^()]*\)[\s.,]*)*(?:(?:Trans|trans|Tr)[^()]{0,60}?[.\]]\s*)?(?:[Ii]n\b|S\.\s?E\.|Standard Edition)", gap):
                out.append("words stand between the title and the book")
            if not _AFTER_BOOK.match(raw[container[1]:]):
                out.append("an unexplained sentence follows the book")
    return out


# What can stand right after the last word of a book's title.
_TITLE_ENDS = re.compile(r"\s*(?:$|[.,:;?!(\[\]\-–—\d*/'’\"”]|(?:London|New York|NY|Oxford|Cambridge|Chicago|Paris|Berlin|Boston|Sage|Routledge|Penguin|"
                         r"Harmondsworth|Constable|Aronson|Macmillan|Trans|Tr\.|trans|tr\.|Ed\.|ed\.|Edited|edited|Translated|translated|Vol|vol|pp)\b|[^.,:]{0,30}?\b" + PUB_WORD + r"\b)")


def print_led(raw: str, kind: str | None, spans: dict[str, tuple[int, int]], runs: list[tuple[int, int]]) -> tuple[str, dict] | None:
    """Where the shape reading and print's italic differ, the kind and spans print's one italic run gives.

    Print says which words are set apart; the reference's own text says what they are, by what stands
    before and after them. One run only, and only in a place a book's title, a journal's name or a
    chapter's book can stand. None: print is not followed."""
    cands = _candidates(raw, runs)
    if len(cands) != 1:
        return None
    s, e = cands[0]
    if raw[s] in "'‘\"“":
        return None                     # print ran an italic over a quoted part and what follows it
    if raw[s].islower() and s and raw[s - 1] == " " and re.search(r"(?i)\bin:?\s+[A-Z]\w+ $", raw[:s]):
        return None                     # print's italic starts a word late: "in Essays *on Heidegger*"
    before, after = raw[:s], raw[e:]
    title = spans.get("title")
    # a title that starts where print's does, less a leading article or bracketed note
    starts_here = bool(title and -4 <= title[0] - s <= 4) or bool(
        re.search(r"(?:(?:1[5-9]|20)\d\d[a-z]?(?:\s?[/\[]\s?\d{4}[a-z]?\]?)?\.?\s*(?:,[^()]{0,20})?\.?\)\]?[\s.,:]*(?:\[\d{4}\]\.?\s*)?)"
                  r"(?:\((?:\d+\w*\s)?(?:ed|edn|eds)\.?\)[\s.,]*)?$", before))
    if starts_here and not (title and title[0] < s - 4 and re.search(r"\b[Ii]n:?\s", raw[title[0]:s])):
        if re.match(r"[\s.,:;]*(?:Vol\.?|Volume)?\s*\d+\s*(?:\(|:|,\s*(?:pp?\.?\s*)?\d)", after):
            return None                 # a volume and pages follow: an article title print set in italic
        if re.search(r"\b[Ii]n:?\s", raw[:s]):
            return None
        if not (raw[e - 1] in ".,:;?!" or _TITLE_ENDS.match(after)):
            return None                 # the italic stops in the middle of a phrase
        return ("edited_book" if kind == "edited_book" else "book"), {"title": (s, e)}
    if not title or title[0] >= s:
        return None
    # a journal or magazine: a number follows, or a date or a link, or its own name says so and nothing does
    follows = re.match(r"[\s.,;:'’”\"]*(?:(?:(?:Vol\.?|Volume|V|Issue|No\.?)\s*)?\d|[IVXL]+\b\s*\(|" + _MONTHS + r"|https?:|\[Accessed|Online)", after) or (
        re.search(r"\b(?:Journal|Review|Quarterly|Bulletin|Magazine)\b", raw[s:e]) and re.fullmatch(r"[\s.,;:'’”\"]*", after))
    if follows and not re.search(r"\b(?:Press|Books)\b", raw[s:e]):
        head = raw[title[0]:s]
        end = title[0] + len(head.rstrip(" .,;:'‘’\"“”"))
        if end > title[0] and re.search(r"[.?!,'’”\"]\s*(?:(?:[Ii]n|[Ii]n:)\s+)?$", head) and not re.search(r"\bIn\b.*\b[Ee]ds?\b", head):
            if raw[end:end + 1] in "?!":
                end += 1
            return "article", {"title": (title[0], end), "container": (s, e)}
    m = re.search(r"(?:\b[Ii]n:?\s|\((?:eds?|Eds?)\.?\)\s*[,.:]?\s*)", before[title[0]:])
    if m and _AFTER_BOOK.match(after):
        first_in = re.search(r"[\s.,?!'’”\"](?:\(\d{4}\)[\s.,]*)?[Ii]n:?\s", raw[title[0]:s])
        if first_in:
            end = title[0] + len(raw[title[0]:title[0] + first_in.start() + 1].rstrip(" .,;:'‘’\"“”"))
            if re.match(r"[\s.,:;]*(?:\([^)]*\)\s*)?\d+\s*\(\s*\d", after):     # a volume and issue: a journal
                # "Some factors' in joke perception. Man, 3(3)": that "in" is inside the title
                if raw[title[0] + first_in.start()] not in ".,?!'’”\")":
                    return None
                return "article", {"title": (title[0], end), "container": (s, e)}
            return "chapter", {"title": (title[0], end), "container": (s, e)}
    return None


# ------------------------------------------- the reference read whole, end to end --

# A reference that fits one of these from its first letter to its last says what it is without print.
# On the references whose print can be read, the book, article and chapter shapes and print disagree on
# about 1 in 100, and nearly all of those are print's own italic running short, long or onto the wrong part.
_MONTH = (r"(?:January|February|March|April|May|June|July|August|September|October|November|December|"
          r"Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\b\.?")
_YEAR_HERE = r"\(\s*(?:(?:1[5-9]|20)\d\d[a-z]?(?:\s*[/–-]\s*\d{2,4}[a-z]?)?(?:\s*\[\d{4}\])?|[Ii]n [Pp]ress|n\.\s?d\.)\s*\)[.,:]?"
_HEAD = r"^[^()\d]{2,120}?\s*(?:\((?:[Ee]ds?)\.?\)[.,]?\s*)?" + _YEAR_HERE + r"\s*"
_PLACED_AT = r"(?P<pl>[A-Z](?:[^\W\d]|[ ,&-]|(?<=\b[A-Z])\.|(?<=St)\.){1,40}?):\s*(?P<pu>[^:;()\d]{2,70}?)"
_TITLE = r"(?P<t>[A-ZÀ-Þ][^.\[\]()“”\"\d]{2,220}?[?!]?)"
_STRICT_BOOK = re.compile(_HEAD + _TITLE + r"[.,]\s+" + _PLACED_AT + r"(?:,?\s*(?:1[89]|20)\d\d)?\.?$")
# the same book with its imprint written "London, Tavistock Press" or "Tavistock Press, London"
_HOUSE = r"(?:[A-Z][\w&'’-]*\s){0,4}(?:Press|Books|Publishers?|Publications|Publishing|Routledge|Sage|Penguin|Blackwell|Verlag|Macmillan)"
_STRICT_BOOK_PLACE = re.compile(_HEAD + _TITLE + r"[.,]\s+(?P<pl>[A-Z][a-z]+(?: [A-Z][a-z]+)?),\s*(?P<pu>" + _HOUSE + r")(?:,?\s*(?:1[89]|20)\d\d)?\.?$")
_STRICT_BOOK_HOUSE = re.compile(_HEAD + _TITLE + r"[.,]\s+(?P<pu>" + _HOUSE + r"),\s*(?P<pl>[A-Z][a-z]+(?: [A-Z][a-z]+)?)(?:,?\s*(?:1[89]|20)\d\d)?\.?$")
_PART_TITLE = r"(?P<t>['‘]?[A-ZÀ-Þ][^\[\]“”\"]{4,300}?)(?<!\b[A-Z])[.?!,]?['’]?(?<![A-Za-z])"
_NUMBERS = (r"(?P<n>(?:\s*[,.:;]?\s*(?:\(?\s*(?:(?:Vol|V|No|Issue|Nr|pp?)\.?\s*)?(?:\d+|[IVXL]+\b)(?:\s*[-–./]\s*\d+)*\s*\)?|"
            r"(?:\d{1,2}(?:st|nd|rd|th)?\s+)?" + _MONTH + r"(?:\s+\d{1,2}(?:st|nd|rd|th)?\b)?))+)")
_ACCESSED = r"(?:\.?\s*\[?Accessed[^\]]*\]?)?\.?$"
_STRICT_ARTICLE = re.compile(
    _HEAD + _PART_TITLE + r"\s+(?P<c>[A-ZÀ-Þ][^.\[\]()\d“”‘\"?!]{2,120}?)" + _NUMBERS + _ACCESSED)
_STRICT_QUOTED = re.compile(
    _HEAD + r"['‘\"“](?P<t>[^\"“”]{4,300}?)['’\"”][.,]?\s+(?:[Ii]n:?\s+)?"
    r"(?P<c>(?:The\s)?[A-ZÀ-Þ][^.\[\]()\d“”‘\"?!:]{2,100}?)" + _NUMBERS + _ACCESSED)
_STRICT_MAGAZINE = re.compile(
    _HEAD + _TITLE + r"[.?!,]\s+(?P<c>(?:The\s)?[A-Z][\w'’&-]+(?:\s(?:of\s|and\s|&\s)?[A-Z][\w'’&-]+){0,4})[.,]\s*"
    r"(?:\d{1,2}(?:st|nd|rd|th)?\s+)?" + _MONTH + r"(?:\s+\d{1,2}(?:st|nd|rd|th)?\b)?(?:,?\s*(?:19|20)\d\d)?(?:,?\s*pp?\.?\s*\d+(?:\s*[-–]\s*\d+)?)?\.?$")
_STRICT_CHAPTER = re.compile(
    _HEAD + _PART_TITLE + r"\s+[Ii]n:?\s+[^()]{3,120}?\s*\((?:[Ee]ds?\.?)\)[.,:]?\s+"
    r"(?P<c>[A-ZÀ-Þ][^.\[\]()\d“”\"]{4,200}?[?!]?)[.,]\s+(?:\(?pp?\.?\s*[\d\s–-]+\)?[.,]?\s+)?" + _PLACED_AT + r"\.?$")
# "In Schaffer (1977), pp. 227-70": the book is in the list under its editor, so only the title is marked here.
_STRICT_CROSSREF_TO = re.compile(
    _HEAD + r"['‘\"“]?(?P<t>[A-ZÀ-Þ][^\[\]“”\"]{4,300}?)['’\"”]?[.,]?\s+[Ii]n:?\s+[A-ZÀ-Þ][\w'’-]+"
    r"(?:\s*(?:&|and)\s*[A-ZÀ-Þ][\w'’-]+|\s+et al\.?)?\s*[,(]?\s*(?:19|20)\d\d[a-z]?(?:\s*\[\d{4}\])?\)?(?:\s*[,:]\s*(?:pp?\.?\s*)?[\d\s–-]+)?\.?$")
# Words in a title or a name that mean the reference is something else than the shape says.
_NOT_THIS_SHAPE = re.compile(
    r"(?i:\b(?:foreword|introduction to|preface|afterword|seminar|lecture|album|review of|book review|reviewed|"
    r"standard edition|gesamtausgabe|collected|ibid|op\.? ?cit|convention|congress|symposium|division of|proceedings|conference|paper|thesis|dissertation)\b|"
    r"\btrans(?:lated)?\b|\bed(?:ited)?\.?\s+by\b|^(?:from|by)\b)|\b[Ii]n:?\s+(?:the\s+)?[A-ZÀ-Þ]|\bEds?\b|\s[-–—]\s|['’]\.?\s+[A-ZÀ-Þ]")
_THESIS = re.compile(
    r"[.,:]?\s*[\(\[]?\s*(?<![\w-])(?:(?:Un)?[Pp]ublished\s+)?"
    r"(?P<degree>(?:(?:Ph\.?\s?D\.?|M\.?Phil\.?|M\.?Sc\.?|M\.?A\.|MA|DPsych|DProf|DCounsPsych?|PsychD|BSc|BA|[Dd]octoral|[Mm]aster(?:'s|’s|s)?|Honou?rs)\s+)"
    r"(?:(?:degree|research)\s+)?)?(?:[Tt]hesis|[Dd]issertation)\b")
_NEWSPAPER_SITE = re.compile(r"(?:theguardian|nytimes|independent\.co|telegraph\.co|thetimes|washingtonpost|theatlantic)\.")


def thesis_reading(raw: str) -> dict | None:
    """A thesis says what it is, in whatever words: its title is a whole work's, however print set it."""
    m = _THESIS.search(raw)
    head = re.match(_HEAD, raw)
    if not m or not head or m.start() <= head.end():
        return None
    said = raw[m.start():m.end()]
    if not (m["degree"] or re.search(r"(?i)unpublished|[\(\[]", said) or re.match(r"[.,]", said)):
        return None                     # "... a thesis" in a title
    if not re.match(r"\s*(?:$|[.,;:\)\]]|submitted|in\b|at\b|University|for\b|-|–)", raw[m.end():]):
        return None
    s, e = head.end(), m.start()
    e = s + len(raw[s:e].rstrip(" .,;:(["))
    if raw[s:s + 1] in ("'", "‘", '"', "“") and raw[e - 1:e] in ("'", "’", '"', "”") and raw[e - 1] not in raw[s + 1:e - 1]:
        s, e = s + 1, e - 1
    title = raw[s:e]
    if len(title) < 6 or title[0] == '"' or re.search(r"\b[Ii]n:?\s+[A-Z][\w'’-]+\s*\(|\bJournal\b", title):
        return None
    return dict(kind="thesis", title=(s, e))


def magazine_reading(raw: str) -> dict | None:
    """Title, then a periodical and its month: an article, with no volume to say so."""
    m = _STRICT_MAGAZINE.match(raw)
    if not m or re.search(r"\b(?:Press|Publish\w*|University|Accessed|Convention|Conference|Congress|Symposium)\b", m["c"]) or _NOT_THIS_SHAPE.search(m["t"]) or ". " in m["t"]:
        return None
    s, e = m.span("t")
    return dict(kind="magazine_article", title=(s, e + 1 if raw[e:e + 1] in ("?", "!") else e), container=m.span("c"))


def _trim_part(raw: str, s: int, e: int) -> tuple[int, int]:
    if raw[s] in "'‘":
        s += 1
    e = s + len(raw[s:e].rstrip(" .,'’"))
    return s, e + 1 if raw[e:e + 1] in ("?", "!") else e


_HOUSE_NAME = re.compile(r"(?i)^(?:methuen|sage|routledge|penguin|blackwell|wiley|springer|macmillan|karnac|duckworth|continuum|doc)$")


def _not_a_journal(name: str) -> bool:
    """What an article shape took for a journal's name is a publisher, a place, a date or half the title."""
    head = name.split(",")[0]
    if _HOUSE_NAME.match(name) or _is_place(name) or re.match(r"[A-Z][a-z]+, [A-Z]\b", name):
        return True
    if re.search(r"(?i)^(?:January|February|March|April|May|June|July|August|September|October|November|December)\b|special issue", name):
        return True
    if ":" in name and any(_is_place(x) for x in re.split(r" and | & |,", name.split(":")[0])):
        return True
    return "," in name and ":" not in head and len(head.split()) > 2


def _not_a_book(name: str) -> bool:
    """A chapter's book that is only a place, or runs on into the imprint's place."""
    words = name.split()
    return _is_place(name) or len(words) > 2 and _is_place(words[-1]) and words[-2].lower() not in ("in", "of", "from", "on")


_REGION = re.compile(r"^(?:[A-Z]{2}|N\.Y\.|Mass\.?|Conn\.?|Calif\.?|New Jersey|California|England)$")


def _known_place(text: str, hints: Hints | None = None) -> bool:
    """Every part of an imprint's place is a place, the parser's own or one the site knows."""
    parts = [x.strip() for x in re.split(r",|/|-|–|\band\b|&", text) if x.strip()]
    place = lambda x: _is_place(x) or _name_key(x) in (hints.places if hints else ())  # noqa: E731
    return bool(parts) and all(place(x) or _REGION.match(x) for x in parts) and any(place(x) for x in parts)


def _known_publisher(name: str, hints: Hints) -> bool:
    bare = re.sub(r"(?:,?\s+(?:Ltd|Inc|Co)\.?)+$", "", name.strip(" .,"))
    return _name_key(bare) in hints.publishers or bool(re.search(r"\b(?:Press|Books|Publishers?|Publishing|Publications|Verlag)$", bare))


_IMPRINT = re.compile(r"[.,]\s+" + _PLACED_AT + r"(?:,?\s*(?:1[89]|20)\d\d)?(?:,\s*pp?\.\s*\d+(?:\s*[-–]\s*\d+)?)?\.?$")
_BOOK_TITLE = re.compile(_TITLE + r"$")
# a journal and its volume, then the publisher: "Title? Group Analysis Vol 29, Sage, London."
_STRICT_JOURNAL_VOLUME = re.compile(_HEAD + r"(?P<t>[A-ZÀ-Þ][^\[\]()“”\"\d]{8,220}?[.?!])\s+(?P<c>[A-ZÀ-Þ][^.,()\d]{3,80}?),?\s+Vol\.?\s*\d+\b[^\[\]()]{0,60}$")


def _book_shape(raw: str, hints: Hints):
    """The plain book shape, its imprint the first one from the left whose place and publisher are known."""
    head = re.match(_HEAD, raw)
    if not head:
        return None
    for sep in re.finditer(r"[.,]\s+", raw[head.end():]):
        at = head.end() + sep.start()
        title = _BOOK_TITLE.match(raw, head.end(), at)
        imprint = _IMPRINT.match(raw, at)
        if title and imprint and _known_place(imprint["pl"], hints) and _known_publisher(imprint["pu"], hints):
            return {"t": title["t"], "pl": imprint["pl"], "pu": imprint["pu"], "span": title.span("t")}
    return None


def strict_reading(raw: str, hints: Hints | None = None) -> dict | None:
    """What a reference is where all of it fits one plain shape and every part that can be checked is known."""
    hints = hints or Hints()
    known = lambda name: _name_key(name) in hints.journals  # noqa: E731
    m = _book_shape(raw, hints) or _STRICT_BOOK_PLACE.match(raw) or _STRICT_BOOK_HOUSE.match(raw)
    if (m and _known_place(m["pl"], hints) and _known_publisher(m["pu"], hints) and not _NOT_THIS_SHAPE.search(m["t"]) and ". " not in m["t"]
            and not re.search(r"[A-Za-z]{4,}\.\s", m["pu"])):       # a second sentence after the publisher
        return dict(kind="book", title=m["span"] if isinstance(m, dict) else m.span("t"))
    m = _STRICT_JOURNAL_VOLUME.match(raw)
    if m and known(m["c"]) and not _NOT_THIS_SHAPE.search(m["t"]):
        e = m.end("t") - (1 if m["t"].endswith(".") else 0)
        return dict(kind="article", title=(m.start("t"), e), container=m.span("c"))
    m = _STRICT_CROSSREF_TO.match(raw)
    if m and not _NOT_THIS_SHAPE.search(m["t"]):
        return dict(kind="chapter", title=_trim_part(raw, *m.span("t")), elsewhere=True)
    m = _STRICT_QUOTED.match(raw)
    if not m:
        m = _STRICT_ARTICLE.match(raw)
        if m and (m["t"][0] in "'‘" or _NOT_THIS_SHAPE.search(m["t"]) or re.search(r"\b(?:Journal|Psycholog\w*|Rev)$", m["t"])):
            m = None
    if m and not re.fullmatch(r"\W*(?:(?:19|20)\d\d)?\W*", m["n"]):
        c = re.sub(r"(?:,\s*)?\b(?:[Vv]ol|[Ii]ssue)$", "", m["c"].rstrip(" ,:;")).rstrip(" ,:;")
        place = c.split(":")[0]
        if not (not known(c) or _not_a_journal(c) or re.search(r"(?<!of )\b(?:Press|Books|Publish\w*|Verlag|Editions?|eds?|Eds?)\b", c) or re.match(r"(?:Reviewed (?:of|in)|Review in|Book review|of\b|and\b)", c)
                or (":" in c and _is_place(place)) or _NOT_THIS_SHAPE.search(re.sub(r"Review of |^(?:Advances|Studies) in ", "", c))):
            return dict(kind="article", title=_trim_part(raw, *m.span("t")), container=(m.start("c"), m.start("c") + len(c)))
    m = _STRICT_CHAPTER.match(raw)
    if m and _known_place(m["pl"], hints) and _known_publisher(m["pu"], hints) and not _not_a_book(m["c"]) and not _NOT_THIS_SHAPE.search(m["c"]) and not re.search(r"['’]\.?\s+[A-Z]", m["t"]):
        return dict(kind="chapter", title=_trim_part(raw, *m.span("t")), container=m.span("c"))
    return None


_PAPER = re.compile(r"[\s.,'’”\"?!]+(?:(?:A |Unpublished )?[Pp]aper (?:was )?(?:presented|given|read|delivered)\b|[Pp]resentation (?:at|to) )")
# A subtitle ends at a stop before the imprint, or where an imprint's city starts with no stop at all.
_SUBTITLE = re.compile(
    r"\s*[.?]\s+((?:A|An)\s+[^.:?!()\[\]]{6,120}?)(?=\.?\s*$|\.\s*(?:\(|" + _PLACE_WORD + r"(?:\s" + _PLACE_WORD + r"){0,2}\s*:|"
    r"[^.:]{0,40}\b" + PUB_WORD + r"\b)|\s+(?:London|New York|Oxford|Cambridge|Chicago|Paris|Berlin|Boston|Albany|Evanston|Hove|NY)\b)")


def _adjust(raw: str, pr: dict, runs: list[tuple[int, int]] | None) -> dict:
    """Readings of the shape that need no second witness: a conference paper, a web page, a subtitle that
    starts "A" or "An", a number left on a title."""
    spans = list(pr["spans"])
    kind = pr["kind"]

    def get(name):
        return next((x for x in spans if x.field == name), None)

    def put(name, s, e, conf=0.8):
        old = get(name)
        if old:
            spans.remove(old)
        spans.append(Span(name, s, e, 0, conf))

    title = get("title")
    pm = _PAPER.search(raw)
    if pm and title and title.start < pm.start() and kind in ("book", "article", "chapter", "edited_book"):
        kind = "conference_paper"
        end = title.start + len(raw[title.start:min(title.end, pm.start() + 1)].rstrip(" .,'’”\"‘“"))
        if raw[end:end + 1] in "?!":
            end += 1
        put("title", title.start, end, 0.95)
        for name in ("container", "publisher", "place"):
            old = get(name)
            if old:
                spans.remove(old)
        whole = None
        return dict(pr, kind=kind, spans=spans, whole=whole, paper=True)

    whole_name = "title" if kind in WHOLE_KINDS or kind == "unpublished" else "container"
    w = get(whole_name)
    if w and kind in ("book", "edited_book"):
        n = re.search(r",\s*(\d{1,3})$", raw[w.start:w.end])
        if n:
            if not re.match(r"[\s.,]*(?:Aufl|ed\b|edn|edition)", raw[w.end:]):
                put("volume", w.start + n.start(1), w.start + n.end(1), 0.7)
            put(whole_name, w.start, w.start + n.start())
            w = get(whole_name)
        sm = _SUBTITLE.match(raw, w.end)
        if sm:
            pr = dict(pr, main=(w.start, w.end))     # print may set only this in italic
            put(whole_name, w.start, sm.end(1))
            w = get(whole_name)
            for name in ("publisher", "place"):      # read from a tail that still held the subtitle
                old = get(name)
                if old and old.start < w.end:
                    spans.remove(old)
        if get("url") and not get("publisher") and not get("place"):
            kind = "web_page"
    whole = (w.start, w.end) if w else None
    return dict(pr, kind=kind, spans=spans, whole=whole)


_JOURNALISH = re.compile(r"\b(?:Journal|Review|Bulletin|Quarterly|Magazine|tidsskrift)\b")
_NUMBERING = (r"(?:[,.]?\s*(?:[IVXL]+,\s*)?(?:(?:No|Vol|Volume|Issue|number|nummer)\b\.?:?\s*\d+.*"
              r"|\d{1,3}(?:[./]\d{1,3})?))$")


def _name_end(raw: str, s: int, e: int, kind: str) -> int:
    """Where a container's name stops: before a colon, a page range, and, for a periodical, its numbering."""
    text = raw[s:e]
    cut = re.sub(r"(?:[,:;.]?\s*\bVol(?:ume)?s?\b\.?(?:\s*(?:\d+|[IVXL]+)(?:\s*(?:[,&-]|and)\s*(?:\d+|[IVXL]+))*)?)?[\s:]*$", "", text) or text
    pages = re.search(r"\s+(?:s\.\s*)?(\d+)\s*[-–]\s*(\d+)$", cut)
    if pages and not all(1500 <= int(n) <= 2100 for n in pages.groups()):
        cut = cut[: pages.start()].rstrip(" :,;")
    if kind in ("article", "magazine_article") or _JOURNALISH.search(cut):
        n = re.search(_NUMBERING, cut)
        if n and n.start():
            cut = cut[: n.start()].rstrip(" ,.:")
    return s + len(cut)


_TITLE_DATES = re.compile(r"[\s.,:]*(?<![\d(])(?:1[5-9]|20)\d\d\s*[-–]\s*(?:(?:1[5-9]|20)?\d\d)(?=\s*(?:[.,]|$))")
_COLLECTION = (r"(?:(?:Vol\.?|Volume|Band|Bd\.?)\s*(?:\d+|[IVXL]+)\s*(?:[.,:]?\s*(?:of\s+)?(?:the\s+)?)?)?"
               r"(?:The\s+)?(?:Collected Works|Collected Papers|Standard Edition|Gesamtausgabe)\b")


def _collection_volume(raw: str, s: int, e: int) -> int:
    """A volume cited by its own title: the title ends before the series and its number."""
    m = re.search(r"[.,:(]\s*" + _COLLECTION, raw[s:e])
    if not m or m.start() <= 3:
        return e
    return s + len(re.sub(r"[\s.,:]*(?:Vol\.?|Volume)\s*(?:\d+|[IVXL]+)$", "", raw[s:s + m.start()]))


def whole_doubts(raw: str, kind: str, spans: list) -> list[str]:
    """What a title's surroundings say against it: an author's name read as the title, a quoted work read
    as a book, a number read as a name."""
    f = {x.field: x for x in spans}
    t, c, out = f.get("title"), f.get("container"), []
    if t and "author" not in f and t.start == 0 and kind != "web_page":
        value = raw[t.start:t.end]
        if kind in PART_KINDS or " " not in value.strip() or re.search(r"[()]|\.\s|^[A-Z][\w'’-]+, ", value):
            out.append("the title may be the author")
    if t and kind in WHOLE_KINDS and raw[t.start - 1: t.start] in ("'", '"', "‘", "“"):
        out.append("a whole work's title is in quote marks")
    if any(x and re.match(r"(?i)(?:ibid|op\.? ?cit)\b", raw[x.start:x.end]) for x in (t, c)):
        out.append("a pointer to another reference")
    for x in (t, c):
        if x and (re.search(r"(?:\b(?:and|of|in|the|about|for|with|to)|&)\s*$", raw[x.start:x.end])
                  or (x is t and kind in WHOLE_KINDS and raw[x.start:x.end].rstrip().endswith(":") and re.match(r"\s*\d", raw[x.end:]))):
            out.append("a name stops half way")
    for x in (t, c):
        if x and raw[: x.start].count("[") > raw[: x.start].count("]"):
            out.append("the name is inside a translation's brackets")
    if t and kind in WHOLE_KINDS and (re.match(r"\s*:\s*(?:A|An|The)\b", raw[t.end:])
                                       or (raw[t.start:t.end].rstrip().endswith(":") and re.match(r"\s*[A-Z]", raw[t.end:]))):
        out.append("a title cut at its colon")
    if t and kind == "book" and ". " in raw[t.start:t.end] and re.match(r"\W*(?:Ed\.? by|Edited by|Eds? )", raw[t.end:]):
        out.append("a paper and its book read as one title")
    if t and kind in PART_KINDS and re.search(r"\.\s+In\s+\S", raw[t.start:t.end]):
        out.append("the title runs on into the book")
    if t and re.match(r"['‘\"“]?(?:Introduction|Foreword|Preface|Afterword)['’\"”]?\s+to\b", raw[t.start:t.end]):
        out.append("an introduction, not a whole work")
    if c and re.fullmatch(r"\W*(?:Vol(?:ume)?|No|Issue)\b\.?:?\s*\d+\W*", raw[c.start:c.end]):
        out.append("the container is only a number")
    return out


def _respan(pr: dict, kind: str, new: dict[str, tuple[int, int]]) -> dict:
    spans = [s for s in pr["spans"] if s.field not in ("title", "container")]
    if "container" not in new:
        spans = [s for s in spans if s.field not in ("publisher", "place") or s.start >= new["title"][1]]
    spans += [Span(k, v[0], v[1], 0, 0.9) for k, v in new.items()]
    w = new.get("container") or new.get("title")
    return dict(pr, kind=kind, spans=spans, whole=w)


# ------------------------------------------------------------ the three readings joined --

def alnum(s: str) -> str:
    """Letters and digits only, lower case, accents folded: 'ę' typed as one character or as 'e' and a
    separate mark in the galley reads the same."""
    s = unicodedata.normalize("NFKD", s.lower())
    return re.sub(r"[^\w]|_", "", "".join(c for c in s if not unicodedata.combining(c)))


# Confidence of the title and container by what agrees (docs/journal-references.md, section 2).
CONF_BOTH, CONF_PRINT, CONF_CROSSREF, CONF_ANCHORED, CONF_PATTERN, CONF_DISAGREE = 0.99, 0.97, 0.95, 0.85, 0.6, 0.3
# Per-field ceilings from the held-out measurement (eval/references/REPORT.md): a field the held-out
# set read right less than 95% of the time is stored with low confidence throughout. Title and
# container are exempt: their confidence is the agreement of the readings, and a reference is
# `placed` only when they agree, which the same measurement checks.
FIELD_CAP: dict[str, float] = {"pages": 0.6, "place": 0.6, "publisher": 0.6}

CROSSREF_KINDS = {
    "journal-article": "article", "book-chapter": "chapter", "proceedings-article": "conference_paper",
    "book": "book", "monograph": "book", "edited-book": "edited_book", "reference-book": "book",
    "dissertation": "thesis", "report": "report", "posted-content": "article",
    "book-section": "chapter", "book-part": "chapter", "reference-entry": "chapter",
}


# What may follow a journal's name in the same italic run: its volume and issue, as typed ("6(2-3),", "6.2:").
_RUN_ON = re.compile(r"(?:(?:vol|volume|no|issue|pp?)?\d+)+")


def print_agrees(raw: str, whole: tuple[int, int] | None, italic_runs: list[tuple[int, int]] | None,
                 title: tuple[int, int] | None = None) -> bool | None:
    """True or False once print's italic is known; None when print has no fonts for this reference.

    The whole work's words must be an italic run on their own. Two slips of the galley's run are read
    through: the run goes on into the volume and issue that follow the name, or it starts with an italic
    word at the end of the title (a term set in italic, then the journal's name, with only a stop between).
    """
    if italic_runs is None:
        return None
    if not whole:
        return False
    key = alnum(raw[whole[0]:whole[1]])
    if not key:
        return False
    for s, e in italic_runs:
        run = alnum(raw[s:e])
        if run == key:
            return True
        if s <= whole[0] < e and alnum(raw[s:whole[0]]) == "" and run.startswith(key) \
                and _RUN_ON.fullmatch(run[len(key):]):
            return True
        if title and title[0] <= s < title[1] and whole[0] < e <= whole[1] + 12 and run.endswith(key):
            before, in_title = run[:len(run) - len(key)], alnum(raw[title[0]:title[1]])
            if before and in_title.endswith(before) and alnum(raw[title[1]:whole[0]]) == "":
                return True
    return False


_STOP = {"of", "the", "and", "in", "for", "on", "a", "an"}


def _abbreviates(mine: str, theirs: str) -> bool:
    """'Am. J. of Psychotherapy' for 'American Journal of Psychotherapy': each word a start of the other's."""
    def words(x: str) -> list[str]:
        return [w for w in re.findall(r"[^\W\d_]+", unicodedata.normalize("NFKD", x.lower())) if w not in _STOP]
    m, t = words(mine), words(theirs)
    def stands_for(w: str, v: str) -> bool:        # 'assn' for 'association': its letters in order, from the first
        it = iter(v)
        return w[0] == v[0] and all(ch in it for ch in w)

    return len(m) == len(t) >= 2 and all(stands_for(w, v) for w, v in zip(m, t))


def _key(s: str) -> str:
    """A name as Crossref and a text may differ in it: entities, '&' for 'and', a leading 'The', accents."""
    s = html.unescape(s).replace("&", " and ")
    return alnum(re.sub(r"^\s*the\s+", "", s, flags=re.I))


def _names_match(mine: str, names: list[str]) -> bool:
    from difflib import SequenceMatcher

    sep = r"[:?!–—]|\s-\s|\s/\s"
    heads = [mine, re.split(sep, mine)[0]]
    for theirs in names:
        theirs = html.unescape(theirs)
        for t in [theirs] + re.split(sep, theirs):
            a = _key(t)
            for m in heads:
                b = _key(m)
                if not a or not b:
                    continue
                if a == b or (m is mine and (SequenceMatcher(None, a, b).ratio() >= 0.9 or (
                        len(a) > 8 and (a in b or b in a) and min(len(a), len(b)) / max(len(a), len(b)) >= 0.6))):
                    return True
            if _abbreviates(mine, t):
                return True
    return False


def crossref_agrees(raw: str, kind: str | None, whole: tuple[int, int] | None, message: dict | None) -> bool | None:
    """Whether Crossref's kind and container (or title, for a whole work) fit the pattern reading.

    A journal's short and long names are one, and so are its abbreviation and its name; a title
    without its subtitle is the same title; and the DOI of a whole book cited for one of its chapters
    agrees when the book's title is the chapter's container."""
    if not message:
        return None
    ctype = message.get("type", "")
    ck = CROSSREF_KINDS.get(ctype)
    if not kind or not whole:
        return False
    mine = raw[whole[0]:whole[1]]
    title = (message.get("title") or [""])[0]
    sub = (message.get("subtitle") or [""])[0]
    titles = [title] + ([f"{title}: {sub}"] if sub else [])
    containers = list(message.get("container-title") or [])[:1] + list(message.get("short-container-title") or [])[:1]
    group = lambda k: "whole" if k in WHOLE_KINDS else k  # noqa: E731
    if ck is None:
        # a record type that names no kind of work ("other"): the words alone decide
        return _names_match(mine, titles + containers)
    if kind == "chapter" and ck in ("book", "edited_book"):
        return _names_match(mine, titles)
    if group(ck) != group(kind) and not (ck == "book" and kind == "edited_book"):
        return False
    return _names_match(mine, titles if kind in WHOLE_KINDS else containers)


def _read_shape(raw: str, *, issue: str | None = None, hints: Hints | None = None,
                    italic_runs: list[tuple[int, int]] | None = None, crossref: dict | None = None) -> dict:
    """One reference's record: kind, confidence, placed, and its fields as spans of `raw`.

    `italic_runs`: spans of `raw` that print set in italic, or None when print has no fonts.
    `crossref`: the `message` of Crossref's work record for the reference's DOI, or None.
    """
    pr = _adjust(raw, pattern_reading(raw, issue, hints), italic_runs)

    def judge(pr):
        kind, whole = pr["kind"], pr["whole"]
        title_span = next(((f.start, f.end) for f in pr["spans"] if f.field == "title"), None)
        runs = italic_runs
        pa = print_agrees(raw, whole, runs, title_span)
        ca = crossref_agrees(raw, kind, whole, crossref)
        if pa is False and whole and runs:
            m = re.match(r"(?:A|An|The)\s+", raw[whole[0]:whole[1]])
            if m and print_agrees(raw, (whole[0] + m.end(), whole[1]), runs):
                pa = True
        if pa is False and pr.get("main") and print_agrees(raw, pr["main"], runs):
            pa = True
        # print italic on the part's container and none on its title shows what Crossref's record only names
        if ca is False and pa is True and kind in PART_KINDS and runs and title_span and not any(
                a < title_span[1] - 3 and b > title_span[0] + 3 for a, b in runs):
            ca = None
        if pa is False and ca and not runs:
            pa = None                   # print set nothing in this reference in italic: it says nothing
        return pa, ca, title_span

    pa, ca, title_span = judge(pr)
    led = False
    if italic_runs and pa is not True and not pr.get("paper"):
        spans_now = {f.field: (f.start, f.end) for f in pr["spans"] if f.field in ("title", "container")}
        found = print_led(raw, pr["kind"], spans_now, italic_runs)
        if found:
            pr = _respan(pr, *found)
            pa, ca, title_span = judge(pr)
            pa, led = True, True
    for i, x in enumerate(pr["spans"]):
        if x.field in ("title", "container"):
            m = re.search(r"[\s.,;]*\[[^\[\]]*[^\W\d][^\[\]]*\][\s.,]*$", raw[x.start:x.end])
            if m and m.start() > 0:
                pr = dict(pr, spans=[*pr["spans"][:i], Span(x.field, x.start, x.start + m.start(), x.ordinal, x.confidence), *pr["spans"][i + 1:]])
    for i, x in enumerate(pr["spans"]):
        if x.field not in ("title", "container"):
            continue
        start, end = x.start, x.end
        m = re.search(r"[.,;:]\s+[Ii]n:?$", raw[start:end])          # "a model. In" before the journal
        if m and x.field == "title":
            end = start + m.start()
        # a title with "An" before the italic words: the article belongs to the title
        a = re.search(r"(?:\)\]?[.,:]?|\d{4}[a-z]?[.,:]?)\s+((?:A|An|The|Le|La|Les|Der|Die|Das|El|Il)\s+)$", raw[:start])
        if a:
            start = a.start(1)
        if (start, end) != (x.start, x.end):
            new = Span(x.field, start, end, x.ordinal, x.confidence)
            pr = dict(pr, spans=[*pr["spans"][:i], new, *pr["spans"][i + 1:]])
            if pr["whole"] == (x.start, x.end):
                pr["whole"] = (start, end)
    kind, whole = pr["kind"], pr["whole"]
    if pr.get("paper"):
        conf = CONF_CROSSREF             # the reference itself says what it is: nothing is italic
    elif pa is False or ca is False:
        conf = CONF_DISAGREE
    elif pa and ca:
        conf = CONF_BOTH
    elif pa:
        conf = CONF_PRINT
    elif ca:
        conf = CONF_CROSSREF
    elif pr["anchored"]:
        conf = CONF_ANCHORED + (0.07 if PLACE_ON_ANCHORS else 0.0)
    else:
        conf = CONF_PATTERN
    doubts = shape_doubts(raw, kind, {f.field: (f.start, f.end) for f in pr["spans"] if f.field in ("title", "container")})
    doubts += whole_doubts(raw, kind, pr["spans"])
    if doubts:
        conf = min(conf, CONF_DISAGREE)
    pr = dict(pr, spans=[Span(x.field, x.start, _name_end(raw, x.start, x.end, kind), x.ordinal, x.confidence)
                         if x.field == "container" or (x.field == "title" and kind in WHOLE_KINDS) else x for x in pr["spans"]])
    has = {s.field for s in pr["spans"]}
    needs = ["title"] + (["container"] if kind in PART_KINDS and kind not in ("unpublished", "conference_paper") else [])
    key_ok = kind in KINDS and all(f in has for f in needs)
    out, seen = [], set()
    for s in sorted(pr["spans"], key=lambda s: (s.start, s.end)):
        if (s.field, s.ordinal) in seen or s.field not in FIELDS:
            continue
        seen.add((s.field, s.ordinal))
        c = s.confidence
        if s.field in ("title", "container"):
            c = conf if key_ok else min(c, CONF_PATTERN)
        if crossref and s.field in ("year", "volume", "issue", "pages"):
            c = max(c, _crossref_confirms(raw, s, crossref))
        c = min(c, FIELD_CAP.get(s.field, 1.0))
        out.append(dict(field=s.field, ordinal=s.ordinal, start=s.start, end=s.end, value=raw[s.start:s.end],
                        source="parser", confidence=round(c, 2)))
    tc = [f["confidence"] for f in out if f["field"] in needs]
    confidence = round(min(tc), 2) if key_ok and tc else 0.0
    return dict(kind=kind, confidence=confidence, placed=bool(key_ok and confidence >= PLACED_BAR),
                fields=out, readings=dict(patterns=True, print=pa, crossref=ca, print_led=led), doubts=doubts)


def _crossref_confirms(raw: str, s: Span, message: dict) -> float:
    v = alnum(raw[s.start:s.end])
    if s.field == "year":
        issued = (message.get("issued") or {}).get("date-parts") or [[None]]
        return 0.97 if str(issued[0][0]) == v[:4] else s.confidence
    theirs = {"volume": message.get("volume"), "issue": message.get("issue"),
              "pages": (message.get("page") or "")}.get(s.field)
    return 0.97 if theirs and alnum(str(theirs)) == v else s.confidence


# --------------------------------------------------------------- print's fonts --

_ITALIC_FONT = re.compile(r"Ital|Obl|-It\b|It$", re.I)


class PrintFonts:
    """The words of one galley PDF with their styles, read once with PyMuPDF.

    `italic_runs(raw)` finds a reference in the galley and returns the spans of
    `raw` set in italic, or None when the galley has no fonts to read (a scan
    with an OCR layer has one font and no italic) or the reference is not there.
    """

    def __init__(self, pdf_path: str | Path):
        import pymupdf  # imported here: the rest of this module is stdlib only

        words: list[tuple[str, bool]] = []
        fonts: set[str] = set()
        with pymupdf.open(str(pdf_path)) as doc:
            for page in doc:
                for block in page.get_text("dict")["blocks"]:
                    for line in block.get("lines", []):
                        for span in line["spans"]:
                            fonts.add(span["font"])
                            it = bool(span["flags"] & 2) or bool(_ITALIC_FONT.search(span["font"]))
                            words.extend((alnum(w), it) for w in span["text"].split())
        self.load(words, len(fonts) > 1)

    def load(self, words: list[tuple[str, bool]], several_fonts: bool = True) -> None:
        """The galley as one run of letters and digits, each with its style: a galley splits words where it
        kerns ("di gnity") or changes font ("N" roman, "o Exit" italic), so words cannot be matched whole."""
        self.chars = "".join(w for w, _ in words)
        self.flags = [it for w, it in words for _ in w]
        self.styled = several_fonts and any(it for _, it in words)

    def italic_runs(self, raw: str) -> list[tuple[int, int]] | None:
        from difflib import SequenceMatcher

        if not self.styled:
            return None
        toks = [(m.start(), m.end(), alnum(m.group())) for m in re.finditer(r"\S+", raw)]
        toks = [t for t in toks if t[2]]
        if not toks:
            return None
        key = "".join(t[2] for t in toks)
        flags: list[bool | None] = [None] * len(key)
        at = self.chars.rfind(key)          # the reference list is at the end of a galley
        if at >= 0:
            flags = list(self.flags[at:at + len(key)])
        else:
            # not letter for letter (a scan's misreadings, a running head in the middle): find where
            # most of it is, from pieces of it, then line the two up
            starts: dict[int, int] = {}
            step = 12
            for off in range(0, max(1, len(key) - step + 1), step):
                piece = key[off:off + step]
                j = self.chars.find(piece)
                while j >= 0 and len(piece) >= 6:
                    b = j - off
                    starts[b // 20] = starts.get(b // 20, 0) + 1
                    j = self.chars.find(piece, j + 1)
            if not starts:
                return None
            best = max(starts, key=lambda k: (starts[k], k)) * 20
            lo = max(0, best - 40)
            window = self.chars[lo:best + len(key) + 300]     # a running head and a folio fit
            sm = SequenceMatcher(None, key, window, autojunk=False)
            for m in sm.get_matching_blocks():
                for k in range(m.size):
                    flags[m.a + k] = self.flags[lo + m.b + k]
            if sum(f is not None for f in flags) < 0.85 * len(key):
                return None
        per_tok: list[bool | None] = []
        i = 0
        for _, _, k in toks:
            seen = [f for f in flags[i:i + len(k)] if f is not None]
            per_tok.append(None if not seen else sum(seen) * 2 >= len(seen))
            i += len(k)
        runs, k = [], 0
        while k < len(toks):
            if per_tok[k]:
                j = k
                while j + 1 < len(toks) and (per_tok[j + 1] or (per_tok[j + 1] is None and j + 2 < len(toks) and per_tok[j + 2])):
                    j += 1
                runs.append((toks[k][0], toks[j][1]))
                k = j + 1
            else:
                k += 1
        return runs


# --------------------------------------------------------------------- Crossref --

USER_AGENT = "harbour-journal-pipeline/1.0"


def crossref_fetch(doi: str, cache_dir: str | Path, *, mailto: str | None = None, pause: float = 0.21,
                   opener=None) -> dict | None:
    """Crossref's work record for a DOI, cached on disk. Polite: one request at a time, at most 5 a second.

    The User-Agent names the tool and nothing personal. A contact address for Crossref's polite pool
    comes from `mailto`, else the CROSSREF_EMAIL environment variable, and is never in this file or sent
    anywhere but api.crossref.org. A DOI Crossref does not hold (404) is cached as no record, so a re-run
    does not ask again; a failure that may pass (a timeout, a 429 or a 5xx, after two retries) is not cached.
    """
    import os
    import urllib.error
    import urllib.parse
    import urllib.request

    cache = Path(cache_dir)
    cache.mkdir(parents=True, exist_ok=True)
    f = cache / (re.sub(r"[^A-Za-z0-9._-]", "_", doi.lower()) + ".json")
    if f.exists():
        return json.loads(f.read_text(encoding="utf-8")).get("message")
    mailto = mailto or os.environ.get("CROSSREF_EMAIL")
    ua = USER_AGENT + (f" (mailto:{mailto})" if mailto else "")
    req = urllib.request.Request("https://api.crossref.org/works/" + urllib.parse.quote(doi), headers={"User-Agent": ua})
    body = None
    for attempt in range(3):
        try:
            with (opener or urllib.request.urlopen)(req, timeout=30) as resp:
                body = json.load(resp)
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                body = {"message": None}
                break
            time.sleep(pause + 2 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError, ValueError, OSError):
            time.sleep(pause + 2 * (attempt + 1))
    time.sleep(pause)
    if body is None:
        return None
    f.write_text(json.dumps(body), encoding="utf-8")
    return body.get("message")


# a letter or a talk, not a publication; and a title that stops at an initial was cut through a name
_NOT_PUBLISHED = re.compile(
    r"(?i)conversation with|(?:personal|membership) communication|communication with|e-?mail (?:communication|to|from)|"
    r"^e-?mail\b|interview with|address to|\bposted\b")
_NOT_A_PERIODICAL = re.compile(
    r"(?i)^(?:January|February|March|April|May|June|July|August|September|October|November|December)\b|\bpp\b|posted|forum|"
    r"anniversary|annual|meeting|\bcollege\b|\bbd\b")


def _not_an_article(raw: str, got: dict) -> bool:
    if got["kind"] not in ("article", "magazine_article"):
        return False
    title, name = raw[slice(*got["title"])], raw[slice(*got["container"])]
    return bool(_NOT_PUBLISHED.search(title) or _NOT_PUBLISHED.search(name) or _NOT_A_PERIODICAL.search(name) or _is_place(name)
                or re.search(r"\b[A-Z]$|:$|\d(?:st|nd|rd|th)$", title) or raw[got["title"][1]:].lstrip(".,'’ ").startswith(":"))


def _print_elsewhere(raw: str, got: dict, runs: list[tuple[int, int]] | None) -> bool:
    """Print's italic points somewhere the shape does not allow for: the publisher, or half a journal's name.

    Print that italicises an article's own title is its commonest slip, and says nothing against the shape."""
    part = got["kind"] in PART_KINDS
    mark = got.get("container") if part else got.get("title")
    inside = False
    for a, b in runs or []:
        on_mark = mark and a < mark[1] and b > mark[0]
        if on_mark:
            inside = True
            if part and len(alnum(raw[max(a, mark[0]):min(b, mark[1])])) < len(alnum(raw[mark[0]:mark[1]])):
                return True
        elif not (part and a < got["title"][1] and b > got["title"][0]):
            return True
    return bool(part and not mark and inside)


def _from(record: dict, raw: str, got: dict, how: float) -> dict:
    """`record` with the kind and spans of a whole-reference reading, placed."""
    spans = {k: got[k] for k in ("title", "container") if k in got}
    over = lambda f: any(f["start"] < e and f["end"] > s for s, e in spans.values())  # noqa: E731
    keep = [f for f in record["fields"] if f["field"] not in ("title", "container") and not over(f)]
    new = [dict(field=k, ordinal=0, start=s, end=e, value=raw[s:e], source="parser", confidence=how) for k, (s, e) in spans.items()]
    return dict(record, kind=got["kind"], placed=True, confidence=how, doubts=[],
                fields=sorted(keep + new, key=lambda f: (f["start"], f["end"])))


CONF_WHOLE_SHAPE = 0.92


def parse_reference(raw: str, *, issue: str | None = None, hints: Hints | None = None,
                    italic_runs: list[tuple[int, int]] | None = None, crossref: dict | None = None) -> dict:
    """One reference's record: kind, confidence, placed, and its fields as spans of `raw`.

    `italic_runs`: spans of `raw` that print set in italic, or None when print has no fonts.
    `crossref`: the `message` of Crossref's work record for the reference's DOI, or None.
    """
    record = _read_shape(raw, issue=issue, hints=hints, italic_runs=italic_runs, crossref=crossref)
    hints = hints or Hints()
    said = thesis_reading(raw) or magazine_reading(raw)
    if said and said["kind"] == "magazine_article" and _name_key(raw[slice(*said["container"])]) not in hints.journals:
        said = None
    if said and _not_an_article(raw, said):
        said, record = None, dict(record, placed=False, confidence=CONF_DISAGREE, doubts=["a letter or a talk, not a publication"])
    if said:
        record = _from(record, raw, said, CONF_WHOLE_SHAPE)
    elif not record["placed"]:
        got = strict_reading(raw, hints)
        if got:
            kind = got["kind"]
            span = got.get("container") if kind in PART_KINDS else got.get("title")
            vetoed = span and crossref_agrees(raw, kind, span, crossref) is False and record["readings"]["print"] is not True
            spans = {k: got[k] for k in ("title", "container") if k in got}
            doubts = [] if got.get("elsewhere") else [d for d in shape_doubts(raw, kind, spans) if not d.startswith("an unexplained")]
            if not vetoed and not doubts and not _not_an_article(raw, got) and not _print_elsewhere(raw, got, italic_runs):
                record = _from(record, raw, got, CONF_WHOLE_SHAPE)
    return _rules(raw, record, italic_runs, hints)


_A_REVIEW = re.compile(r"(?i)^\W*(?:essay[ -]|book[ -])?review(?:\s+of\b|\s*:)|\bbook[ -]review")
# a collected edition with a volume's own title after its number: which words are which is not marked here
_VOLUME_AFTER = re.compile(r"(?:Vol\.?|Volume|Papers|Works)\s*(?:\d+|[IVXL]+)\b\W+[A-Z]")


# titles that only describe what stands there
_DESCRIPTION = re.compile(r"(?i)^(?:an? )?(?:interview|editorial|letter(?: to the editor)?|chapter \w+|book review|review|obituary|personal communication)$")
_BOOK_INSIDE = re.compile(r"\b(?:[Aa]|[Tt]he) (?:book|novel|play|film) (?:entitled|called) [A-Z]")
_SEVERAL = re.compile(r"(?<=[\d.)] )[A-Z][\w'’-]+,\s(?:[A-Z]\.[-\s]?)+\s?\((?:1[5-9]|20)\d\d[a-z]?\)")
_TALK_NOTE = re.compile(r"\s*\((?:Presentation|Paper|Talk|Lecture)\b[^()]*\)$")
_SERIES_AFTER = re.compile(r",\s+[^,]*\b(?:Textbooks|Series|Library)\b[^,]*$")
_VOLUME_BETWEEN = re.compile(r"[,.:]?\s+(?:Vol\.?|Volume)\s*(?:\d+|[IVXL]+)\s*[.:,]\s+(?=[A-ZÀ-Þ])")
_TRANSLATED = re.compile(r"\s*\[(?P<t>[A-ZÀ-Þ][^\[\]\d]{5,200}?)\]")
_NOT_A_TRANSLATION = re.compile(
    r"(?i)^(?:online|internet|film|documentary|video|audio|song|album|music|trans|accessed|in |doctoral|thesis|dvd|cd|broadcast|"
    r"kindle|pdf|electronic|e-?book|retrieved|unpublished|manuscript|abstract|original|press release|workshop|webinar|lecture|"
    r"speech|interview|presentation|conference|paper|report|review|podcast|blog|radio|television|tv|exhibition|computer|software|"
    r"sic|emphasis|revised|reprint|play|poem|painting|letter)|^\W*[A-Z]\W*[A-Z]?\W*$")


def _rules(raw: str, record: dict, runs: list[tuple[int, int]] | None, hints: Hints) -> dict:
    """The house rulings on what is marked, applied to a placed record."""
    if not record["placed"]:
        return record
    kind = record["kind"]
    fields = [dict(f) for f in record["fields"]]
    at = {(f["field"], f["ordinal"]): f for f in fields}
    title, container = at.get(("title", 0)), at.get(("container", 0))
    plain = lambda why: dict(record, placed=False, confidence=CONF_DISAGREE, doubts=[why])  # noqa: E731

    def end_at(f, e):
        f["end"], f["value"] = e, raw[f["start"]:e]

    if any(m.start() > 40 and not re.search(r"(?i)\b(?:in|of|to):? $", raw[:m.start()]) for m in _SEVERAL.finditer(raw)):
        return plain("several references run together")

    def span(f, s, e):
        f["start"], f["end"], f["value"] = s, e, raw[s:e]

    if title and kind in PART_KINDS:
        if _BOOK_INSIDE.search(title["value"]):
            return plain("a book's name inside the title")
        lead = re.match(r"[A-Z]\.\s+(?=[A-Z][a-z])", title["value"])
        if lead:
            span(title, title["start"] + lead.end(), title["end"])
        note = _TALK_NOTE.search(title["value"])
        if note:
            span(title, title["start"], title["start"] + note.start())
    if container:
        abbr = re.search(r"\s*\([A-Z]{2,6}\)$", container["value"])
        if abbr:
            span(container, container["start"], container["start"] + abbr.start())
        series = _SERIES_AFTER.search(container["value"]) if kind == "chapter" else None
        if series:
            span(container, container["start"], container["start"] + series.start())
    if title and container and kind in ("article", "magazine_article"):
        place = container["value"].split(":")[0]
        if ":" in container["value"] and _known_place(place.replace("-", ",")):
            # "Title. London-Boston: Publisher": a book
            record, kind = dict(record, kind="book"), "book"
            fields = [f for f in fields if f is not container]
            container = None
    if title and kind in WHOLE_KINDS:
        volume = re.match(r"[\s.,?!'’]*(?P<j>[^.,()\d]{3,80}?),?\s+Vol\.?\s*\d+", raw[title["end"]:])
        if volume and _name_key(volume["j"]) in hints.journals:
            s, e = title["end"] + volume.start("j"), title["end"] + volume.end("j")
            if raw[title["end"]:title["end"] + 1] in ("?", "!"):
                span(title, title["start"], title["end"] + 1)
            fields.append(dict(title, field="container", start=s, end=e, value=raw[s:e]))
            return dict(record, kind="article", fields=sorted(fields, key=lambda f: (f["start"], f["end"])))
    if title and _name_key(title["value"]) in hints.standard_edition_books and container and re.search(
            r"Standard Edition|S\.\s?E\.|Gesamtausgabe", container["value"]):
        fields = [f for f in fields if f is not container] + [dict(container, field="title", ordinal=1)]
        return dict(record, kind="book", fields=sorted(fields, key=lambda f: (f["start"], f["end"])))
    if title and kind in PART_KINDS and _DESCRIPTION.match(title["value"].strip(" .")):
        return dict(record, fields=[f for f in fields if f is not title])
    if title and kind in PART_KINDS and _A_REVIEW.search(title["value"]):
        return plain("a review: the reviewed book's title cannot be marked inside its quotes")
    url = at.get(("url", 0))
    if url and kind == "web_page" and _NEWSPAPER_SITE.search(url["value"]):
        return plain("a newspaper article with no newspaper named")
    if container and kind == "chapter" and re.match(r"(?:Standard Edition|S\.\s?E\.|Gesamtausgabe)", container["value"]):
        on = lambda f: any(a <= f["start"] + 3 and b >= f["end"] - 3 for a, b in runs or [])  # noqa: E731
        if not on(title):
            if on(container) or raw[title["start"] - 1:title["start"]] in ("'", "‘", '"', "“"):
                return record                   # a paper: only the edition is in italic
            return plain("a paper or a book inside a collected edition: the text does not say which")
        fields = [f for f in fields if f is not container] + [dict(container, field="title", ordinal=1)]
        return dict(record, kind="book", fields=sorted(fields, key=lambda f: (f["start"], f["end"])))
    if title and kind in WHOLE_KINDS:
        if re.match(_COLLECTION, title["value"]) and _VOLUME_AFTER.search(title["value"]):
            return plain("a collected edition and its volume read as one title")
        end_at(title, _collection_volume(raw, title["start"], title["end"]))
        m = _TITLE_DATES.match(raw, title["end"])
        if m:
            end_at(title, m.end())
        for town in _TOWNS:
            if title["value"].lower().endswith(" " + town) and re.match(r"\s*,\s*[A-Z]", raw[title["end"]:]):
                end_at(title, title["start"] + len(title["value"][:-len(town)].rstrip(" .,")))
        between = _VOLUME_BETWEEN.search(title["value"])
        translated = _TRANSLATED.match(raw, title["end"])
        if between and between.start() > 3 and not re.match(_COLLECTION, title["value"]):
            s, e = title["start"] + between.end(), title["end"]
            end_at(title, title["start"] + between.start())
            fields.append(dict(title, ordinal=1, start=s, end=e, value=raw[s:e]))
        elif translated and not _NOT_A_TRANSLATION.match(translated["t"]):
            fields.append(dict(title, ordinal=1, start=translated.start("t"), end=translated.end("t"), value=translated["t"]))
        o = re.search(r"\b(?:[Oo]riginally published|[Oo]riginal work published|[Ff]irst published)\s+as\s+(?P<o>[A-ZÀ-Þ][^.,()\[\]\d'‘’\"“”]{3,150}?)(?=\s*(?:[.,(]|$))", raw)
        if o and o.start("o") >= title["end"] and not any(f["field"] == "title" and f.get("ordinal") == 1 for f in fields):
            fields.append(dict(title, ordinal=1, start=o.start("o"), end=o.end("o"), value=o["o"]))
    return dict(record, fields=sorted(fields, key=lambda f: (f["start"], f["end"])))
