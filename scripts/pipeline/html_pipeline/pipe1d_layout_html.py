#!/usr/bin/env python3
"""
Generate HTML galleys from born-digital split PDFs using layout analysis.

Drop-in alternative to pipe1_haiku_html.py for issues typeset in InDesign
(vol 36 onwards). Instead of rendering pages as images and asking a model to
transcribe them, this reads the PDF's own text layer and infers structure from
font, size and geometry. No API calls, no cost, and byte-identical output on
every re-run.

Writes .raw.html next to each split PDF, exactly like pipe1, so the rest of
the pipeline (pipe2 -> pipe5) is unchanged.

Only use this on issues with a real text layer and a consistent template --
run --audit first, which reports whether the layout model fits. Scanned
back-issues still need pipe1.

Usage:
    python3 backfill/html_pipeline/pipe1d_layout_html.py backfill/private/output/37.2/toc.json --audit
    python3 backfill/html_pipeline/pipe1d_layout_html.py backfill/private/output/37.2/toc.json
    python3 backfill/html_pipeline/pipe1d_layout_html.py backfill/private/output/37.2/toc.json --article=3
    python3 backfill/html_pipeline/pipe1d_layout_html.py backfill/private/output/37.2/toc.json --overwrite
"""

import argparse
import html
import json
import os
import re
import sys
import unicodedata

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from lib.corpus import locate_pdf, pdf_known
from lib.paths import article_pdf

try:
    import fitz  # PyMuPDF
except ImportError:
    print("ERROR: PyMuPDF not installed. pip install pymupdf", file=sys.stderr)
    sys.exit(1)

EXTRACTOR_VERSION = 1  # Bump when the layout model changes; tracked in toc.json

# --- layout model -----------------------------------------------------------
# Tuned against the Existential Analysis InDesign template (vol 36+).
# --audit checks every assumption below against the actual PDF and fails loudly
# rather than quietly producing wrong markup.

FURNITURE_MAX_SIZE = 8.5   # running heads/feet and folios are 7pt
BANNER_MIN_SIZE = 20.0     # "EDITORIAL" / "BOOK REVIEWS" section banners
TITLE_MIN_SIZE = 14.0      # sans bold: article title
BOOK_TITLE_MIN_SIZE = 11.5  # sans bold: book title on a review
BYLINE_MIN_SIZE = 10.0     # sans bold: author byline
HEADING_MIN_SIZE = 11.5    # serif bold: section heading ("Abstract", "Introduction")
SUBHEADING_MIN_SIZE = 9.0  # serif bold-italic: numbered sub-heading

INDENT_MIN = 5.0           # a line is "indented" if x0 exceeds a margin by more than this
INDENT_MAX = 15.0          # ...and by no more than this (the template's indent is ~10pt)
QUOTE_RIGHT_INSET = 8.0    # a quote line falls short of the justified right edge by this
BULLET_START = re.compile(r'\s*[\u2022\u25aa\u25cf\u25e6]\s')  # a line that opens with a bullet glyph
PUBLICATIONS_RECEIVED = re.compile(
    r'\s*(?:publications|books|films)(?:\s+and\s+(?:publications|books|films))?\s+received(?:\s+for\s+(?:possible\s+)?review)?\s*:?\s*$',
    re.I)
SUP_RATIO = 0.8            # a span smaller than this fraction of the line size is a <sup>

# Headings after which the body switches to hanging indent are detected
# geometrically, not by name -- see _region_is_hanging.


def _norm(s):
    return unicodedata.normalize('NFC', s)


def _is_sans(font):
    return 'Arial' in font or 'Helvetica' in font


def _is_bold(font):
    return 'Bold' in font or 'bold' in font


def _is_italic(font):
    return 'Italic' in font or 'Ital' in font or 'Oblique' in font


class Line:
    __slots__ = ('x0', 'x1', 'y0', 'y1', 'page', 'spans', 'size', 'font', 'text')

    def __init__(self, raw_line, page_index):
        spans = [s for s in raw_line['spans'] if s['text'].strip()]
        self.spans = spans
        self.x0, self.y0, self.x1, self.y1 = raw_line['bbox']
        self.page = page_index
        # Dominant span = the one contributing most characters
        dom = max(spans, key=lambda s: len(s['text']))
        self.size = round(dom['size'], 1)
        self.font = dom['font']
        self.text = _norm(''.join(s['text'] for s in spans))

    @property
    def max_size(self):
        return max(round(s['size'], 1) for s in self.spans)


class Figure:
    """A raster image lifted out of the PDF, standing in the line stream so it
    can be placed in reading order alongside the text."""

    __slots__ = ('meta', 'alt', 'page', 'y0')

    def __init__(self, meta, alt=''):
        self.meta = meta
        self.alt = alt
        self.page = meta['page']
        self.y0 = meta['y0']

    def html(self):
        alt = html.escape(self.alt, quote=True)
        pct = self.meta.get('measure_pct')
        width = f' data-width="{pct}%"' if pct else ''
        return (f'<figure><img src="{html.escape(self.meta["filename"], quote=True)}"'
                f' alt="{alt}"{width}/></figure>')


def read_lines(doc):
    """Flatten a PDF into a list of Line objects in reading order."""
    out = []
    for pi, page in enumerate(doc):
        for block in page.get_text('dict')['blocks']:
            if block['type'] != 0:
                continue
            for raw in block['lines']:
                if not ''.join(s['text'] for s in raw['spans']).strip():
                    continue
                out.append(Line(raw, pi))
    return out


def page_metrics(lines):
    """Per-page left margins and justified right edge, from body text only.

    A page can have more than one left margin: text that wraps around a
    photograph runs in a narrow column with its own margin, and a single
    page-wide margin would read every one of those lines as indented. So
    collect the distinct margins: walk the left edges in order, and treat an
    edge as a new margin unless it sits an indent's width inside one already
    known."""
    metrics = {}
    by_page = {}
    for ln in lines:
        if ln.max_size <= FURNITURE_MAX_SIZE:
            continue
        by_page.setdefault(ln.page, []).append(ln)
    for pi, page_lines in by_page.items():
        margins = []
        for x in sorted(round(l.x0, 1) for l in page_lines):
            if not any(INDENT_MIN < (x - m) <= INDENT_MAX for m in margins):
                if not any(abs(x - m) <= INDENT_MIN for m in margins):
                    margins.append(x)
        metrics[pi] = {
            'margins': margins,
            'right': max(round(l.x1, 1) for l in page_lines),
        }
    return metrics


def is_indented(x0, margins):
    """True if this left edge is an indent off one of the page's margins,
    rather than a margin in its own right."""
    return any(INDENT_MIN < (x0 - m) <= INDENT_MAX for m in margins)


def classify(ln):
    """Return a role for a line: furniture, banner, title, booktitle, byline,
    strapline, heading, subheading or body."""
    if ln.max_size <= FURNITURE_MAX_SIZE:
        return 'furniture'
    sans, bold, ital = _is_sans(ln.font), _is_bold(ln.font), _is_italic(ln.font)
    if sans and bold and ln.size >= BANNER_MIN_SIZE:
        return 'banner'
    if sans and bold and ln.size >= TITLE_MIN_SIZE:
        return 'title'
    if sans and bold and ln.size >= BOOK_TITLE_MIN_SIZE:
        return 'booktitle'
    if sans and bold and ln.size >= BYLINE_MIN_SIZE:
        return 'byline'
    if sans:
        return 'strapline'
    # A heading line ends in bold. A line whose bold part is only a run-in label
    # ("Legal uncertainty: There is a lack of...") ends in roman, and the label
    # may still be the larger share of its characters, so the dominant span
    # alone calls it a heading and the rest of the paragraph becomes a stray
    # lowercase one (37.1/10).
    if bold and ln.size >= HEADING_MIN_SIZE and ends_in_bold(ln):
        return 'heading'
    if bold and ital and ln.size >= SUBHEADING_MIN_SIZE and ends_in_bold(ln):
        return 'subheading'
    return 'body'


def ends_in_bold(ln):
    """True if the last full-size span of the line that holds a letter is bold.
    A trailing stop, bracket or symbol set in roman after a bold heading
    ("Existential Therapy." with a roman ".") does not make it run-in text."""
    for s in reversed(ln.spans):
        if round(s['size'], 1) >= SUP_RATIO * ln.size and any(c.isalpha() for c in s['text']):
            return _is_bold(s['font'])
    return True


FULL_WIDTH_GAP = 6.0  # a justified line ends this close to the right edge


def _region_is_hanging(region):
    """References/bibliography use a hanging indent (first line flush left,
    continuations indented) -- the mirror image of body paragraphs.

    Tell them apart by what precedes each indented line. In body text an
    indented line opens a paragraph, so the line above it is the previous
    paragraph's last line and falls short of the measure. In a hanging list an
    indented line continues an entry, so the line above it is justified to the
    full measure. Counting lines instead of looking at their neighbours gets
    this wrong whenever most references happen to fit on one line."""
    hanging_votes = body_votes = 0
    for i, (_line, indented, _qw, _gap) in enumerate(region):
        if not indented or i == 0:
            continue
        prev_gap = region[i - 1][3]
        if prev_gap <= FULL_WIDTH_GAP:
            hanging_votes += 1
        else:
            body_votes += 1
    return hanging_votes > body_votes


REFERENCE_START = re.compile(
    r"(?:(?:van|von|de|del|della|di|du|der|den|le|la|ten|ter|dos|da)\s+)*"    # "van Dyke, E.", "du Plock, S."
    r"(?:[A-Z\u00c0-\u00de][\w'\u2019.\- ]*,\s+[A-Z]"                          # "Williams, C." opens an entry
    r"|[A-Z\u00c0-\u00de][^()]*\(\d{4}[a-z]?\))"                              # "World Health Organization (2020)"
)


def entry_continues(prev_line, prev_gap, line):
    """True if a reference-list line that is flush left still continues the entry
    above it: that line ran the full measure and ends on a letter (an entry ends
    on a stop, bracket or digit), and this one does not open with "Surname, I"."""
    text = prev_line.text.rstrip()
    return (prev_gap <= FULL_WIDTH_GAP and bool(text) and text[-1].isalpha()
            and not REFERENCE_START.match(line.text))


def _mark_spans(ln):
    """Turn a line's spans into (text, bold, italic, sup) tuples."""
    out = []
    for s in ln.spans:
        size = round(s['size'], 1)
        out.append((
            _norm(s['text']),
            _is_bold(s['font']),
            _is_italic(s['font']),
            size < SUP_RATIO * ln.size,
        ))
    return out


def _join(chunks_a, chunks_b):
    """Append one line's chunks to a running paragraph.

    Whether a line break is also a word break is mostly not something to
    infer: the typesetter recorded it. A line wrapping mid-word -- a compound
    hyphen, or a URL split across lines -- carries no trailing space, and a
    line wrapping between words does.

    The exception is a line ending in a hyphen that *does* carry a trailing
    space, which happens when a long URL breaks at a hyphen in its path
    (".../a-moment-that-changed-me-i-was-bullied- " continuing "over-my-..."):
    there the space is justification padding, not a word break. A line-final
    hyphen always means the word continues, so it wins over the space."""
    if not chunks_a:
        return list(chunks_b)
    raw_prev = chunks_a[-1][0]
    prev_text = raw_prev.rstrip()
    if prev_text.endswith(('-', '‐', '‑')):
        sep = ''
    else:
        sep = ' ' if raw_prev != prev_text else ''
    merged = list(chunks_a)
    merged[-1] = (prev_text + sep,) + merged[-1][1:]
    merged.extend(chunks_b)
    return merged


def _render(chunks, suppress_bold=False):
    """Render (text, bold, italic, sup) chunks as inline HTML.

    suppress_bold is for headings: the whole line is bold because it *is* a
    heading, so wrapping it in <strong> again adds nothing."""
    if suppress_bold:
        chunks = [(t, False, i, s) for t, _b, i, s in chunks]
    # Merge adjacent chunks sharing a style so we don't emit <em>a</em><em>b</em>
    merged = []
    for c in chunks:
        if merged and merged[-1][1:] == c[1:]:
            merged[-1] = (merged[-1][0] + c[0],) + c[1:]
        else:
            merged.append(c)
    parts = []
    for text, bold, ital, sup in merged:
        esc = html.escape(text, quote=False)
        if not esc.strip():
            parts.append(esc)
            continue
        lead = esc[:len(esc) - len(esc.lstrip())]
        trail = esc[len(esc.rstrip()):]
        core = esc.strip()
        if sup:
            core = f'<sup>{core}</sup>'
        if ital:
            core = f'<em>{core}</em>'
        if bold:
            core = f'<strong>{core}</strong>'
        parts.append(lead + core + trail)
    return re.sub(r'\s+', ' ', ''.join(parts)).strip()


def _flush_para(buf, out, tag='p'):
    if not buf:
        return
    text = _render(buf)
    if text:
        out.append(f'<{tag}>{text}</{tag}>')
    buf.clear()


VERSE_MIN_LINES = 3      # fewer lines than this is a short quotation, not a poem
VERSE_RAGGED_SHARE = 0.6  # share of lines (bar the last) that stop well short of the longest
VERSE_SHORT_BY = 15.0    # "well short": points left of the run's longest line
STANZA_GAP_RATIO = 1.35  # a line pitch this much over the median opens a new stanza


def looks_like_verse(group):
    """True when a quoted run is set as verse: lines that end where the poet
    ended them (ragged right), where prose is justified to the measure and only
    its last line falls short. Without this a poem is poured into one paragraph
    ("...forbidden!If I do not have ownership...") and every line break and
    stanza is lost (36.1/06 and 36.1/09: 170 paragraph breaks in two articles)."""
    if len(group) < VERSE_MIN_LINES:
        return False
    longest = max(ln.x1 for ln in group)
    body = group[:-1]
    short = sum(1 for ln in body if longest - ln.x1 > VERSE_SHORT_BY)
    return short >= VERSE_RAGGED_SHARE * len(body)


def verse_stanzas(group):
    """Split verse lines into stanzas at the vertical gaps wider than the
    set line pitch. A page turn does not end a stanza: the pitch is not
    comparable across pages, and a stanza broken by one is the commoner fault."""
    pitches = sorted(b.y0 - a.y0 for a, b in zip(group, group[1:]) if b.page == a.page and b.y0 > a.y0)
    if not pitches:
        return [list(group)]
    median = pitches[len(pitches) // 2]
    stanzas = [[group[0]]]
    for a, b in zip(group, group[1:]):
        if b.page == a.page and b.y0 - a.y0 > STANZA_GAP_RATIO * median:
            stanzas.append([])
        stanzas[-1].append(b)
    return stanzas


def _emit_verse(group, out):
    """One <p> per stanza, its lines separated by <br/> (pipe3 writes <break/>)."""
    out.append('<blockquote>')
    for stanza in verse_stanzas(group):
        lines = [_render(_join([], _mark_spans(ln))) for ln in stanza]
        out.append('<p>' + '<br/>'.join(t for t in lines if t) + '</p>')
    out.append('</blockquote>')


def flush_left_verse(body):
    """Runs of flush-left lines that are verse, as a map from the body index of
    a run's first line to the index one past its last.

    A justified paragraph has one short line, its last; three short lines in a
    row are a poem (or an address, a list), and the indent test that opens a
    paragraph cannot see them. A run must follow a vertical gap or open the
    region, which keeps a paragraph's own short last line out of it.
    `body` is the region's (line, indented, quote_width, right_gap) tuples."""
    runs = {}
    pitches = sorted(b[0].y0 - a[0].y0 for a, b in zip(body, body[1:]) if b[0].page == a[0].page and b[0].y0 > a[0].y0)
    if not pitches:
        return runs
    median = pitches[len(pitches) // 2]

    def candidate(item):
        line, indented, quote_width, gap = item
        return not indented and not quote_width and gap > VERSE_SHORT_BY and not all(_is_bold(sp['font']) for sp in line.spans)

    i = 0
    while i < len(body):
        if not candidate(body[i]):
            i += 1
            continue
        j = i
        while j + 1 < len(body) and candidate(body[j + 1]):
            j += 1
        after_gap = i == 0 or (body[i][0].page == body[i - 1][0].page and body[i][0].y0 - body[i - 1][0].y0 > STANZA_GAP_RATIO * median)
        start = i if after_gap else i + 1
        if j - start + 1 >= VERSE_MIN_LINES:
            runs[start] = j + 1
        i = j + 1
    return runs


def _emit_flush_verse(lines, out):
    for stanza in verse_stanzas(lines):
        parts = [_render(_join([], _mark_spans(ln))) for ln in stanza]
        out.append('<p>' + '<br/>'.join(t for t in parts if t) + '</p>')


def _emit_quote(group, out):
    """A blockquote: split into paragraphs where the italic/roman style flips
    (the trailing '(ibid: 18)' citation is set roman). A run set as verse keeps
    its line breaks and stanzas instead."""
    if looks_like_verse(group):
        _emit_verse(group, out)
        return
    out.append('<blockquote>')
    buf = []
    prev_ital = None
    for ln in group:
        ital = _is_italic(ln.font)
        if prev_ital is not None and ital != prev_ital:
            _flush_para(buf, out)
        buf = _join(buf, _mark_spans(ln))
        prev_ital = ital
    _flush_para(buf, out)
    out.append('</blockquote>')


# JPEG only accepts Grayscale, RGB or CMYK. A PDF image can be indexed, a
# stencil mask, or -- as in 37.2 revB -- a DeviceN separation, and InDesign's
# export settings decide which, so the same photograph can change colourspace
# between two exports of the same issue.
_JPEG_SAFE = {'DeviceGray', 'DeviceRGB'}


def _normalise_pixmap(pix):
    """Return (pixmap, use_png) ready to encode.

    Transparency and stencil masks go to PNG. Anything else is converted into a
    colourspace JPEG understands: single-channel to greyscale (a black-only
    separation is greyscale in all but name, and staying 1-channel keeps the
    inlined data URI small), everything else to RGB.
    """
    if pix.alpha or pix.colorspace is None:
        return pix, True
    if pix.colorspace.name not in _JPEG_SAFE:
        pix = fitz.Pixmap(fitz.csGRAY if pix.n == 1 else fitz.csRGB, pix)
    return pix, False


def extract_figures(doc, pdf_path, write=True):
    """Pull embedded raster images out of the PDF and save them alongside it.

    Historic scans had nothing worth extracting -- every page WAS an image --
    so the backfill dropped figures entirely. Born-digital issues carry real
    photographs as separate objects, and those belong in the HTML.

    Returns a list of dicts ordered by position in the document.
    """
    stem = os.path.splitext(pdf_path)[0]
    figures = []
    for page_index, page in enumerate(doc):
        placed = []
        for xref, *_ in page.get_images(full=True):
            rects = page.get_image_rects(xref)
            if not rects:
                continue
            placed.append((rects[0], xref))
        for rect, xref in sorted(placed, key=lambda r: (r[0].y0, r[0].x0)):
            n = len(figures) + 1
            pix, use_png = _normalise_pixmap(fitz.Pixmap(doc, xref))
            filename = f'{os.path.basename(stem)}-fig{n}.' + ('png' if use_png else 'jpg')
            # Encode even when not writing, so --audit exercises this path.
            # A colourspace JPEG cannot represent is a hard failure at write
            # time, and an audit that skipped encoding would miss it: revB of
            # 37.2 came back with its photographs as DeviceN separations and
            # the audit passed 22/22 immediately before the run crashed.
            data = (pix.tobytes('png') if use_png
                    else pix.tobytes('jpeg', jpg_quality=85))
            if write:
                with open(os.path.join(os.path.dirname(stem), filename), 'wb') as fh:
                    fh.write(data)
            figures.append({
                'filename': filename,
                'page': page_index,
                'y0': rect.y0,
                'width': int(rect.width),
                'height': int(rect.height),
            })
    return figures


def article_html(pdf_path, alts=None, write_figures=True):
    """Convert one split PDF into body-only HTML.

    alts maps a 1-based figure number to its alt text (from toc.json
    "figures"). Anything not supplied gets alt="", which is honest -- nobody
    can write a useful description of a photograph from its bounding box.
    """
    alts = alts or {}
    doc = fitz.open(locate_pdf(pdf_path))
    lines = read_lines(doc)
    metrics = page_metrics(lines)
    figures = extract_figures(doc, pdf_path, write=write_figures)

    # Annotate each line: (line, is_indented, is_quote_width)
    annotated = []
    for ln in lines:
        m = metrics.get(ln.page)
        if m is None:
            continue
        role = classify(ln)
        indented = is_indented(round(ln.x0, 1), m['margins'])
        right_gap = m['right'] - ln.x1
        quote_width = indented and right_gap > QUOTE_RIGHT_INSET
        annotated.append((ln, role, indented, quote_width, right_gap))

    # Drop each figure into the flow at the top of the paragraph it sits
    # beside. These are floated portraits with text wrapping round them, so
    # the nearest paragraph boundary above is the honest place for it.
    for n, fig in enumerate(reversed(figures), 1):
        number = len(figures) - n + 1
        at = len(annotated)
        for i, (ln, role, _ind, _qw, _gap) in enumerate(annotated):
            if role == 'furniture':
                continue
            if (ln.page, ln.y0) >= (fig['page'], fig['y0']):
                at = i
                break
        while at > 0:
            prev = annotated[at - 1]
            if prev[1] != 'body' or prev[0].page != fig['page'] or prev[2]:
                break
            at -= 1
        # Reproduce the proportion the image had in print. These are floated
        # portraits set to about half the measure; blown up to the full column
        # they dominate a page they were never meant to.
        page_metric = metrics.get(fig['page'])
        if page_metric and page_metric['margins']:
            measure = page_metric['right'] - page_metric['margins'][0]
            if measure > 0:
                fig['measure_pct'] = max(25, min(100, round(100 * fig['width'] / measure)))
        alt = alts.get(number, '')
        annotated.insert(at, (Figure(fig, alt), 'figure', False, False, 0.0))

    # Split into regions at headings so hanging-indent detection is local.
    # Titles and headings wrap over several lines in this template, so
    # consecutive lines of the same role belong to one element.
    non_body = ('banner', 'title', 'booktitle', 'byline', 'strapline',
                'heading', 'subheading', 'figure')
    regions = []
    current = []
    for item in annotated:
        role = item[1]
        if role == 'furniture':
            continue
        if role in non_body:
            if role != 'figure' and regions and current == [] and regions[-1][0][1] == role:
                regions[-1].append(item)   # continuation of the previous heading
                continue
            if current:
                regions.append(current)
                current = []
            regions.append([item])
        else:
            current.append(item)
    if current:
        regions.append(current)

    tag_for = {'banner': 'h1', 'title': 'h1', 'booktitle': 'h1', 'byline': 'h2',
               'strapline': 'p', 'heading': 'h2', 'subheading': 'h3'}

    out = []
    for region in regions:
        role = region[0][1]
        if role == 'figure':
            out.append(region[0][0].html())
            continue
        if role in tag_for:
            chunks = []
            for ln, *_rest in region:
                chunks = _join(chunks, _mark_spans(ln))
            text = _render(chunks, suppress_bold=(role != 'strapline'))
            if text:
                tag = tag_for[role]
                out.append(f'<{tag}>{text}</{tag}>')
            continue

        body = [(line, ind, qw, gap) for (line, _role, ind, qw, gap) in region]
        hanging = _region_is_hanging(body)
        buf = []
        quote_run = []

        def flush_quote():
            nonlocal quote_run, buf
            if not quote_run:
                return
            if len(quote_run) >= 2:
                _flush_para(buf, out)
                _emit_quote(quote_run, out)
            else:
                # A lone short indented line is a normal paragraph, not a quote
                _flush_para(buf, out)
                buf = _join(buf, _mark_spans(quote_run[0]))
            quote_run = []

        verse = {} if hanging else flush_left_verse(body)
        prev_all_bold = None
        in_bullet = False
        skip_to = 0
        for idx, (line, indented, quote_width, _gap) in enumerate(body):
            if idx < skip_to:
                continue
            if idx in verse:
                flush_quote()
                _flush_para(buf, out)
                _emit_flush_verse([b[0] for b in body[idx:verse[idx]]], out)
                skip_to = verse[idx]
                prev_all_bold = None
                in_bullet = False
                continue
            # The second line of a wrapped bullet item is set under the item's
            # text, so it is indented (and, being short, quote-width): it
            # continues the item when the line above ran the full measure
            # (37.1/13, 36.1/02).
            if (not hanging and in_bullet and indented and idx > 0 and not quote_run
                    and body[idx - 1][3] <= FULL_WIDTH_GAP and not BULLET_START.match(line.text)):
                buf = _join(buf, _mark_spans(line))
                continue
            if not hanging and quote_width:
                in_bullet = False
                quote_run.append(line)
                continue
            flush_quote()
            all_bold = all(_is_bold(s['font']) for s in line.spans)
            starts_new = indented if not hanging else (not indented)
            # In a hanging list a flush-left line normally opens an entry. But an
            # entry whose second line the typesetter set flush (an italic title
            # wrapping to the margin) follows a line that runs the full measure
            # and stops mid-phrase, so it continues that entry (36.1/09 Duffy).
            if hanging and starts_new and idx > 0 and entry_continues(body[idx - 1][0], body[idx - 1][3], line):
                starts_new = False
            # A wholly-bold body line is a byline or sign-off, never a
            # continuation of the roman paragraph above it.
            if all_bold or (prev_all_bold is not None and all_bold != prev_all_bold):
                starts_new = True
            # A bullet opens an item. The template hangs it left of the margin,
            # so the line is not indented and, left to the indent rule, ran on
            # from the paragraph above ("alternatives:\u2022 We can ignore it",
            # 36.1/01, 36.1/02, 37.1/07).
            if BULLET_START.match(line.text):
                starts_new = True
            if starts_new:
                in_bullet = bool(BULLET_START.match(line.text))
            if starts_new:
                _flush_para(buf, out)
            buf = _join(buf, _mark_spans(line))
            prev_all_bold = all_bold
        flush_quote()
        _flush_para(buf, out)

    return '\n\n'.join(out) + '\n'


# --- audit ------------------------------------------------------------------

def audit_article(pdf_path, section='', alts=None):
    """Check the layout model actually fits this PDF. Returns list of problems."""
    problems = []
    doc = fitz.open(locate_pdf(pdf_path))
    lines = read_lines(doc)
    metrics = page_metrics(lines)

    roles = {}
    for ln in lines:
        if ln.page not in metrics:
            continue
        roles[classify(ln)] = roles.get(classify(ln), 0) + 1

    if not roles.get('body'):
        problems.append('no body text found (scanned PDF? wrong template?)')
    # Editorials and the book-review intro run under a section banner
    # ("EDITORIAL" / "BOOK REVIEWS") and carry no title line of their own.
    if section not in ('Editorial', 'Book Review Editorial'):
        if not roles.get('title') and not roles.get('booktitle'):
            problems.append('no title line found')
    elif not roles.get('banner'):
        problems.append(f'{section} has neither a title nor a section banner')

    # Every non-furniture character in the PDF must survive into the HTML.
    produced = article_html(pdf_path, alts=alts, write_figures=False)
    stripped = re.sub(r'<[^>]+>', '', produced)
    stripped = html.unescape(stripped)

    def sig(s):
        return re.sub(r'[^0-9a-z]', '', unicodedata.normalize('NFKD', s.lower()))

    src_chars = []
    for ln in lines:
        if ln.page not in metrics:
            continue
        if classify(ln) == 'furniture':
            continue
        src_chars.append(ln.text)
    src = sig(''.join(src_chars))
    got = sig(stripped)
    if src != got:
        # Report the first divergence so it can actually be fixed
        i = 0
        while i < min(len(src), len(got)) and src[i] == got[i]:
            i += 1
        problems.append(
            f'text mismatch at char {i} (source {len(src)} chars, html {len(got)}): '
            f'source={src[max(0, i - 30):i + 30]!r} html={got[max(0, i - 30):i + 30]!r}'
        )

    # The "Publications and films received for review" list is not an article
    # and is not published. It sits after
    # the last review, so it is in this PDF only when toc.json's last page
    # range runs past the review.
    if any(PUBLICATIONS_RECEIVED.match(ln.text) for ln in lines if ln.page in metrics):
        problems.append('a "publications received for review" list is inside this '
                        "article's pages: end its page range before the list")

    # The character check above ignores spacing, so it cannot see two words
    # run together at a line join. Long unbroken letter runs are the tell.
    for token in stripped.split():
        if re.search(r'[/@.:]', token):
            continue
        # A compound joined by hyphens or dashes is several words, each its own length.
        if any(len(re.sub(r'[^A-Za-z]', '', part)) > 28 for part in re.split(r'[-\u2010\u2011\u2013\u2014]', token)):
            problems.append(f'words look run together at a line break: {token[:60]!r}')
            break

    return problems


# --- driver -----------------------------------------------------------------

def raw_output_path(split_pdf_path):
    return os.path.splitext(split_pdf_path)[0] + '.raw.html'


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('toc_json', nargs='+')
    ap.add_argument('--article', type=int, default=None, help='1-indexed article')
    ap.add_argument('--overwrite', action='store_true',
                    help='regenerate existing .raw.html (still skips _manual_html)')
    ap.add_argument('--audit', action='store_true',
                    help='check the layout model fits; write nothing')
    args = ap.parse_args()

    total = written = skipped = failed = 0
    missing = []

    for toc_path in args.toc_json:
        with open(toc_path) as f:
            toc = json.load(f)
        articles = toc.get('articles', [])
        vol_iss = os.path.basename(os.path.dirname(os.path.abspath(toc_path)))

        for idx, art in enumerate(articles):
            if args.article is not None and idx + 1 != args.article:
                continue
            pdf = article_pdf(toc_path, art)
            if not pdf or not pdf_known(pdf):
                # 🛑 COUNT IT. Skipped in silence, a toc entry whose split PDF is
                # missing (a single-article rebuild whose entry has no
                # `split_pdf`, say) makes a run where NOTHING was there print
                # "0 written ... (of 0)" and exit 0 -- the stage reports ok and
                # the wizard draws a green tick over an article nobody touched.
                missing.append(f"{art.get('title', '(untitled)')[:60]} ({pdf or 'no split_pdf'})")
                continue
            total += 1
            label = f'{vol_iss}/{idx + 1:02d} {art["title"][:48]}'

            alts = {i + 1: (f or {}).get('alt', '')
                    for i, f in enumerate(art.get('figures') or [])}

            if args.audit:
                problems = audit_article(pdf, art.get('section', ''), alts)
                if problems:
                    failed += 1
                    print(f'  FAIL  {label}')
                    for p in problems:
                        print(f'          {p}')
                else:
                    print(f'  ok    {label}')
                continue

            out_path = raw_output_path(pdf)
            # Hand-corrected HTML is never regenerated, --overwrite or not.
            # Same contract as pipe1_haiku_html: the flag is the only thing
            # standing between an editorial correction and the next rerun.
            if art.get('_manual_html') and os.path.exists(out_path):
                skipped += 1
                print(f'  skip  {label} (_manual_html)')
                continue
            if os.path.exists(out_path) and not args.overwrite:
                skipped += 1
                print(f'  skip  {label} (exists)')
                continue

            problems = audit_article(pdf, art.get('section', ''), alts)
            if problems:
                failed += 1
                print(f'  FAIL  {label}', file=sys.stderr)
                for p in problems:
                    print(f'          {p}', file=sys.stderr)
                continue

            body = article_html(pdf, alts=alts)
            with open(out_path, 'w') as f:
                f.write(body)
            art['_html_extractor'] = f'layout-v{EXTRACTOR_VERSION}'
            written += 1
            missing_alt = body.count('alt=""')
            note = f'  ({missing_alt} figure(s) need alt text)' if missing_alt else ''
            print(f'  ok    {label}{note}')

        if not args.audit:
            with open(toc_path, 'w') as f:
                json.dump(toc, f, indent=2, ensure_ascii=False)
                f.write('\n')

    if missing:
        print(f'\n{len(missing)} article(s) in the toc have no split PDF:', file=sys.stderr)
        for t in missing:
            print(f'  - {t}', file=sys.stderr)
        print('  Run split first, or set `split_pdf` on the entry.', file=sys.stderr)

    if args.audit:
        print(f'\nAudit: {total - failed}/{total} articles fit the layout model')
    else:
        print(f'\n{written} written, {skipped} skipped, {failed} failed (of {total})')

    # Nothing to do is a FAILURE, not a quiet success. Every caller of this runs
    # it to produce HTML; producing none and exiting 0 tells the stage runner the
    # stage worked.
    if total == 0:
        print('No articles were processed. Nothing has been written.', file=sys.stderr)
        sys.exit(1)
    sys.exit(1 if failed or missing else 0)


if __name__ == '__main__':
    main()
