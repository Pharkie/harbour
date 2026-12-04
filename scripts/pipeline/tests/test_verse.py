"""Verse in a born-digital PDF: lines that end where the poet ended them.

Without this the extractor poured a poem into one paragraph, losing every line
break and gluing stanzas together ("...forbidden!If I do not have..."): 36.1/06
and 36.1/09 held 170 lost paragraph breaks between them.
"""
from types import SimpleNamespace

from html_pipeline.pipe1d_layout_html import (
    flush_left_verse,
    looks_like_verse,
    verse_stanzas,
    _emit_quote,
)


def line(text, y, x1, page=1, x0=72.0):
    span = {'text': text, 'font': 'Times-Roman', 'size': 10.0, 'flags': 0}
    return SimpleNamespace(text=text, x0=x0, x1=x1, y0=y, y1=y + 10, page=page, spans=[span],
                           font='Times-Roman', size=10.0)


PROSE = [line('a justified line of prose that runs the whole measure', 100 + 12 * i, 400.0) for i in range(4)]
PROSE.append(line('and a short last line', 148, 250.0))
VERSE = [
    line('Shame', 100, 110.0),
    line('Is that my lot?', 112, 160.0),
    line('To be laughed at', 124, 170.0),
    line('And my authority undermined?', 136, 230.0),
    line('What did I do?', 160, 150.0),   # a gap: a new stanza
    line('Well, what did he do?', 172, 180.0),
    line('Then made a spectacle of me!', 184, 250.0),
]


def test_prose_is_not_verse():
    assert not looks_like_verse(PROSE)


def test_ragged_lines_are_verse():
    assert looks_like_verse(VERSE)


def test_two_lines_are_a_quotation_not_a_poem():
    assert not looks_like_verse(VERSE[:2])


def test_stanzas_split_at_the_wider_gap():
    assert [len(s) for s in verse_stanzas(VERSE)] == [4, 3]


def test_a_page_turn_does_not_end_a_stanza():
    turned = [line('one', 700, 100.0), line('two', 712, 120.0), line('three', 50, 90.0, page=2), line('four', 62, 130.0, page=2)]
    assert len(verse_stanzas(turned)) == 1


def test_verse_quote_keeps_lines_and_stanzas():
    out = []
    _emit_quote(VERSE, out)
    assert out[0] == '<blockquote>' and out[-1] == '</blockquote>'
    paras = out[1:-1]
    assert paras == [
        '<p>Shame<br/>Is that my lot?<br/>To be laughed at<br/>And my authority undermined?</p>',
        '<p>What did I do?<br/>Well, what did he do?<br/>Then made a spectacle of me!</p>',
    ]


def body(lines, right=400.0):
    return [(ln, False, False, right - ln.x1) for ln in lines]


def test_flush_left_poem_after_a_gap_is_found():
    para_end = line('the last short line of a paragraph', 80, 200.0)
    # the poem starts after a stanza-sized gap, so the short paragraph end stays out of it
    poem = [line('Socially', 112, 120.0), line('Religiously', 124, 130.0), line('Legally', 136, 125.0), line('Politically', 148, 135.0)]
    runs = flush_left_verse(body([line('full width', 68, 400.0), para_end] + poem))
    assert runs == {2: 6}


def test_a_paragraphs_short_last_line_alone_is_not_verse():
    assert flush_left_verse(body(PROSE)) == {}
