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

PARSER_VERSION = "refs-2"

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
    """Which shape to try first, by issue. Neutral by default."""
    eras: list[dict] = field(default_factory=list)  # [{"through": "12.2", "shapes": ["author_year"]}]

    def shapes_for(self, issue: str | None) -> tuple[str, ...]:
        if issue:
            key = _issue_key(issue)
            for era in self.eras:
                if key <= _issue_key(era["through"]):
                    return tuple(era.get("shapes", ())) + tuple(s for s in SHAPES if s not in era.get("shapes", ()))
        return SHAPES


def load_hints(path: str | Path | None) -> Hints:
    """A site's era hints from its configuration file; a neutral default without one."""
    if not path or not Path(path).is_file():
        return Hints()
    return Hints(eras=json.loads(Path(path).read_text(encoding="utf-8")).get("eras", []))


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
    if m and len(m.group(1)) < 120 and not re.search(r'\b(?:Press|Books|Publish|Trans\.)', m.group(1)):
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
        r',\s(?=' + EDN + r')|\s\((?=' + EDN + r')|,\s\(ed\.\)|\s\((?:GA|Vol|vol)\b|,?\s\((?:translated|edited|trans|ed)\b|,\s[A-Z][\w .]{1,30}:\s?[A-Z][\w&.\'’\- ]*'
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
    "Rome Milan Turin Florence Naples Athens Moscow Warsaw Prague Budapest Stockholm Copenhagen Oslo Helsinki "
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


def _is_place(s: str) -> bool:
    return s.strip(" .,").lower() in _PLACES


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


def parse_reference(raw: str, *, issue: str | None = None, hints: Hints | None = None,
                    italic_runs: list[tuple[int, int]] | None = None, crossref: dict | None = None) -> dict:
    """One reference's record: kind, confidence, placed, and its fields as spans of `raw`.

    `italic_runs`: spans of `raw` that print set in italic, or None when print has no fonts.
    `crossref`: the `message` of Crossref's work record for the reference's DOI, or None.
    """
    pr = pattern_reading(raw, issue, hints)
    kind, whole = pr["kind"], pr["whole"]
    title_span = next(((f.start, f.end) for f in pr["spans"] if f.field == "title"), None)
    pa = print_agrees(raw, whole, italic_runs, title_span)
    ca = crossref_agrees(raw, kind, whole, crossref)
    if pa is False or ca is False:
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
    has = {s.field for s in pr["spans"]}
    needs = ["title"] + (["container"] if kind in PART_KINDS and kind != "unpublished" else [])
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
                fields=out, readings=dict(patterns=True, print=pa, crossref=ca))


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

        self.words: list[tuple[str, bool]] = []
        fonts: set[str] = set()
        with pymupdf.open(str(pdf_path)) as doc:
            for page in doc:
                for block in page.get_text("dict")["blocks"]:
                    for line in block.get("lines", []):
                        for span in line["spans"]:
                            fonts.add(span["font"])
                            it = bool(span["flags"] & 2) or bool(_ITALIC_FONT.search(span["font"]))
                            for w in span["text"].split():
                                self.words.append((alnum(w), it))
        self.styled = len(fonts) > 1 and any(it for _, it in self.words)
        self._first: dict[str, list[int]] = {}
        for i, (w, _) in enumerate(self.words):
            if w:
                self._first.setdefault(w, []).append(i)

    def italic_runs(self, raw: str) -> list[tuple[int, int]] | None:
        from difflib import SequenceMatcher

        if not self.styled:
            return None
        toks = [(m.start(), m.end(), alnum(m.group())) for m in re.finditer(r"\S+", raw)]
        toks = [t for t in toks if t[2]]
        if not toks:
            return None
        keys = [t[2] for t in toks]
        seq = [w for w, _ in self.words]
        best, at = 0, None
        for i in self._first.get(keys[0], []):
            sm = SequenceMatcher(None, keys, seq[i:i + len(keys) + 6], autojunk=False)
            score = sum(b.size for b in sm.get_matching_blocks())
            if score > best:
                best, at = score, i
        if at is None or best < 0.6 * len(keys):
            return None
        sm = SequenceMatcher(None, keys, seq[at:at + len(keys) + 6], autojunk=False)
        flags: list[bool | None] = [None] * len(keys)
        for b in sm.get_matching_blocks():
            for k in range(b.size):
                flags[b.a + k] = self.words[at + b.b + k][1]
        runs, k = [], 0
        while k < len(keys):
            if flags[k]:
                j = k
                while j + 1 < len(keys) and (flags[j + 1] or (flags[j + 1] is None and j + 2 < len(keys) and flags[j + 2])):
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
