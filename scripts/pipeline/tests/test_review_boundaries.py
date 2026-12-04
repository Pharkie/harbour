"""Where one book review ends and the next begins, on shared pages.

Each case is a shape that put one review's text inside another's galley in the
back-issue archive (galley audit, 8 Nov 2026). Fixtures are invented text in
the printed layout, never the journal's own.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.postprocess import _strip_tags, postprocess_article  # noqa: E402

LONG = ' '.join(['word'] * 60)


def review(title, imprint, body, signer):
    return (f'<h2>{title}</h2><p>{imprint}</p>'
            f'<p>{body} {LONG}</p><p>{LONG} closing.</p><p>{signer}</p>')


def text(html, article):
    return _strip_tags(postprocess_article(html, article))


def test_second_review_starts_at_the_second_header():
    html = (review('Tide Tables of the Self', 'A. Writer (2012). London: Routledge.',
                   'FIRST REVIEW opens', 'Pat First')
            + review('Tide Tables of the Self', 'A. Writer (2012). London: Routledge.',
                     'SECOND REVIEW opens', 'Sam Second'))
    first = {'title': 'Book Review: Tide Tables of the Self', 'section': 'Book Reviews',
             '_next_title': 'Book Review: Tide Tables of the Self (second review)'}
    second = {'title': 'Book Review: Tide Tables of the Self (second review)',
              'section': 'Book Reviews'}
    a, b = text(html, first), text(html, second)
    assert 'FIRST REVIEW' in a and 'SECOND REVIEW' not in a
    assert 'SECOND REVIEW' in b and 'FIRST REVIEW' not in b


def test_second_review_of_a_title_with_a_subtitle_keeps_the_first():
    """The toc shortens the second entry's title; the first review must not be
    cut at its own header for matching it (21.1 lost its whole review)."""
    html = ('<h2>BOOK REVIEWS</h2><p>In this issue we pair two reviews of one book. '
            f'{LONG}</p>'
            + review('Lanterns at Low Water: Essays in Practice.', 'B. Editor (ed.) (2009). London: Routledge.',
                     'FIRST REVIEW opens', 'Pat First'))
    first = {'title': 'Book Review: Lanterns at Low Water: Essays in Practice', 'section': 'Book Reviews',
             '_next_title': 'Book Review: Lanterns at Low Water (second review)'}
    a = text(html, first)
    assert 'FIRST REVIEW' in a and 'Pat First' in a
    assert 'SECOND REVIEW' not in a


def test_combined_review_ends_at_the_next_distinct_review():
    """One printed review of two books has an entry per book on the same pages;
    the first entry ran on into the next review (34.1)."""
    html = (review('Quiet Rooms', 'C. One (2021). Cambridge: Polity Press.', 'JOINT REVIEW opens', 'Jo Joint')
            + review('Harbour Lights: A Dialogue', 'D. Two (2021). London: Example Press.', 'NEXT REVIEW opens', 'Nat Next'))
    art = {'title': 'Book Review: Quiet Rooms', 'section': 'Book Reviews',
           'pdf_page_start': 10, 'pdf_page_end': 12,
           '_next_title': 'Book Review: Loud Halls', '_next_page_start': 10, '_next_page_end': 12,
           '_next_distinct_title': 'Book Review: Harbour Lights: A Dialogue'}
    a = text(html, art)
    assert 'JOINT REVIEW' in a
    assert 'NEXT REVIEW' not in a


def test_header_printed_without_a_year_is_still_the_header():
    """Old issues print the imprint inside the heading; a body paragraph naming
    the book and a year was taken for the header, losing the opening (3.1)."""
    html = ('<p>Tail of the previous review.</p><p>Kim Before</p>'
            '<h2>Maps of Human Nature: Notes for Researchers and Practitioners in Every Field by Lawrence S. Author.</h2>'
            f'<p>OPENING paragraph. {LONG}</p>'
            f'<p>Chapter 8 (1991) explores how maps of human nature develop. {LONG}</p>'
            '<p>Lee Reviewer</p>')
    art = {'title': 'Book Review: Maps of Human Nature', 'section': 'Book Reviews'}
    a = text(html, art)
    assert 'OPENING paragraph' in a
    assert 'Tail of the previous review' not in a


def test_response_naming_the_next_title_mid_paragraph_is_kept():
    """After the references, a paragraph is the next article only if it opens
    with the next title (8.2's author response was cut at a mention)."""
    html = (review('Ordinary Riddles', 'E. Author. London, Routledge 1997.', 'REVIEW opens', 'Hal Reviewer')
            + '<h2>References</h2><p>Someone, A. (1972) A Book. London.</p>'
            + "<h2>Response to Hal's review</h2>"
            + f'<p>I am grateful for the review. {LONG}</p>'
            + f'<p>What matters is how philosophy and psychotherapy meet. RESPONSE CONTINUES {LONG}</p>'
            + '<p>Eve Author</p>'
            + '<p>* Philosophy and Psychotherapy by F. Other. London, Sage 1997.</p>'
            + f'<p>NEXT REVIEW body. {LONG}</p>')
    art = {'title': 'Book Review: Ordinary Riddles (with author response)', 'section': 'Book Reviews',
           '_next_title': 'Book Review: Philosophy and Psychotherapy'}
    a = text(html, art)
    assert 'RESPONSE CONTINUES' in a and 'Eve Author' in a
    assert 'NEXT REVIEW body' not in a


def test_start_bleed_found_by_a_heading_with_extra_words():
    """An article whose printed heading adds words to its toc title still loses
    the previous review's tail that opens its pages (18.1)."""
    html = (f'<h2>Book Reviews</h2><p>TAIL of the review before. {LONG}</p><p>Dee Reviewer</p>'
            '<h2>Reply to Robin Example\'s Essay Review in Existential Analysis 17.2 on '
            'The Art of Waiting by Jo Writer, by Kit Replier</h2>'
            f'<p>I wish to thank Robin Example. REPLY BODY {LONG}</p>')
    art = {'title': "Reply to Robin Example's Essay Review on The Art of Waiting by Jo Writer",
           'section': 'Articles', 'authors': 'Kit Replier'}
    a = text(html, art)
    assert 'REPLY BODY' in a
    assert 'TAIL of the review before' not in a


def test_next_header_printing_only_the_main_title_ends_the_review():
    """The next review's heading carries the main title, its subtitle set in
    the line below (13.2)."""
    html = (review('Held Doubt in Therapy', 'L. Editor (Ed.) (1999). London: Whurr.', 'THIS REVIEW opens', 'Max Host')
            + '<h2>References</h2><p>Someone, A. (1970). A Book. London.</p>'
            + '<h2>Seminar Notebooks</h2><p>Protocols - Talks - Letters by A. Thinker (2001). Evanston.</p>'
            + f'<p>NEXT REVIEW body. {LONG}</p>')
    art = {'title': 'Book Review: Held Doubt in Therapy', 'section': 'Book Reviews',
           '_next_title': 'Book Review: Seminar Notebooks: Protocols – Talks – Letters'}
    a = text(html, art)
    assert 'THIS REVIEW' in a
    assert 'NEXT REVIEW body' not in a
