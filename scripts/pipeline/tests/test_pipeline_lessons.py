"""Faults fixed by hand in the back archive (20-22 Nov 2026) that a new issue
could still have met in the pipeline, each on the smallest input that shows it.
The names, titles and publishers are invented."""
import xml.etree.ElementTree as ET
from types import SimpleNamespace

from bs4 import BeautifulSoup

from html_pipeline.pipe1d_layout_html import BULLET_START, PUBLICATIONS_RECEIVED, classify, ends_in_bold
from html_pipeline.pipe3_generate_jats import generate_article_jats, reviewed_works
from html_pipeline.pipe5_galley_html import _render_product
from html_pipeline.reflow_paragraphs import balance, resplit


# --- reflow: a cut inside an element must not leave a tag open ----------------

def test_a_bold_name_cut_at_its_end_keeps_its_closing_tag():
    # 36.1/01: the cut falls after the surname, before </bold>; the whole article's
    # reflow was then refused as not well-formed.
    stream = 'First paragraph here. <bold>Prof Simon du Prell</bold> <bold>Co-Editor</bold>'
    pieces = resplit(stream, ['First paragraph here.', 'Prof Simon du Prell', 'Co-Editor'])
    assert pieces == ['First paragraph here.', '<bold>Prof Simon du Prell</bold>', '<bold>Co-Editor</bold>']
    ET.fromstring('<body>' + ''.join(f'<p>{p}</p>' for p in pieces) + '</body>')


def test_an_element_spanning_two_paragraphs_is_closed_and_reopened():
    pieces = balance(['<italic>one sentence.', 'and another.</italic> Plain.'])
    assert pieces == ['<italic>one sentence.</italic>', '<italic>and another.</italic> Plain.']
    ET.fromstring('<body>' + ''.join(f'<p>{p}</p>' for p in pieces) + '</body>')


def test_balanced_pieces_are_left_alone():
    assert balance(['a <bold>b</bold>', 'c<break />d']) == ['a <bold>b</bold>', 'c<break />d']


# --- pipe1d: heading and list rules -------------------------------------------

def span(text, font, size=10.5):
    return {'text': text, 'font': font, 'size': size, 'flags': 0}


def line(spans, size=10.5):
    dom = max(spans, key=lambda s: len(s['text']))
    return SimpleNamespace(spans=spans, size=size, font=dom['font'], text=''.join(s['text'] for s in spans),
                           max_size=max(s['size'] for s in spans))


BOLD_ITALIC = 'TimesNewRomanPS-BoldItalicMT'
ROMAN = 'TimesNewRomanPSMT'


def test_a_run_in_label_with_roman_text_after_it_is_not_a_heading():
    # 37.1/10: a run-in label like this one is the larger share of the
    # line, so the dominant span called the whole line a sub-heading.
    run_in = line([span('Harbour charts and the want of soundings: ', BOLD_ITALIC), span('There is a want of', ROMAN)])
    assert not ends_in_bold(run_in)
    assert classify(run_in) == 'body'


def test_a_line_that_is_all_bold_italic_is_still_a_sub_heading():
    heading = line([span('1a. They sailed from a wide range of harbours', BOLD_ITALIC)])
    assert classify(heading) == 'subheading'


def test_a_bold_heading_ending_in_a_superscript_note_marker_is_still_a_heading():
    heading = line([span('Introduction', 'TimesNewRomanPS-BoldMT', 12.0), span('1', ROMAN, 7.0)], size=12.0)
    assert classify(heading) == 'heading'


def test_a_bullet_line_is_recognised():
    assert BULLET_START.match('• We can ignore it and hope for the best.')
    assert not BULLET_START.match('A bulleted • inside a sentence')


def test_the_publications_received_heading_is_recognised():
    for text in ('Publications and films received for review', 'Publications Received for Review', 'Books received'):
        assert PUBLICATIONS_RECEIVED.match(text), text
    assert not PUBLICATIONS_RECEIVED.match('The following publications and films have been received for possible')


# --- pipe3 and pipe5: one reviewed-work block per book --------------------------

MULTI = {
    'title': 'Book Review: Dawn and Dusk / A Quiet Beyond Tides',
    'authors': 'Ondine Smulders',
    'section': 'Book Reviews',
    'book_title': 'Dawn and Dusk / A Quiet Beyond Tides',
    'book_author': 'Jon Fossum / Peter Hanke',
    'book_year': 2015,
    'publisher': 'London: Fernhollow Editions, 2015 / New York: Farrow, Stroud & Gillow, 1975',
    'journal_page_start': 201,
    'journal_page_end': 203,
}


def test_a_two_book_review_has_two_works():
    first, second = reviewed_works(MULTI)
    assert (first['title'], first['author'], first['year'], first['publisher']) == (
        'Dawn and Dusk', 'Jon Fossum', '2015', 'London: Fernhollow Editions')
    assert (second['title'], second['author'], second['year'], second['publisher']) == (
        'A Quiet Beyond Tides', 'Peter Hanke', '1975', 'New York: Farrow, Stroud & Gillow')


def test_a_one_book_review_is_one_work_as_written():
    one = dict(MULTI, book_title='Drift: A practical guide', book_author='Sanjit Cobley',
               publisher='Norwich: Norwich University Press')
    assert reviewed_works(one) == [{'title': 'Drift: A practical guide', 'author': 'Sanjit Cobley',
                                    'year': 2015, 'publisher': 'Norwich: Norwich University Press'}]


def test_titles_and_authors_that_do_not_pair_up_stay_one_work():
    odd = dict(MULTI, book_author='Jon Fossum / Peter Hanke / Karl Ove Knudsen')
    assert len(reviewed_works(odd)) == 1


def test_jats_and_galley_carry_a_product_each():
    jats = generate_article_jats(MULTI, volume=37, issue=2, date_published='2025-07-01', html_path=None, doi=None)
    root = ET.fromstring(jats)
    products = root.findall('.//{*}product')
    assert [p.find('{*}source').text for p in products] == ['Dawn and Dusk', 'A Quiet Beyond Tides']
    assert [p.find('{*}person-group/{*}name/{*}surname').text for p in products] == ['Fossum', 'Hanke']
    soup = BeautifulSoup('<p>Body.</p>', 'html.parser')
    _render_product(root.find('.//{*}article-meta'), soup)
    blocks = soup.find_all('div', class_='jats-reviewed-work')
    assert len(blocks) == 1
    assert [b.get_text() for b in blocks[0].find_all('p')] == [
        'Jon Fossum (2015). Dawn and Dusk. London: Fernhollow Editions',
        'Peter Hanke (1975). A Quiet Beyond Tides. New York: Farrow, Stroud & Gillow',
    ]
    assert [c.name for c in soup.contents if c.name] == ['div', 'p']


# --- pipe1d: a reference entry whose second line is set flush left --------------

def test_a_flush_line_after_a_full_unfinished_line_continues_the_entry():
    from html_pipeline.pipe1d_layout_html import entry_continues
    prev = line([span('Duffield, S. (2024). A Patient Observational Exploration Into the Lived ', ROMAN)])
    assert entry_continues(prev, 0.0, line([span('Rhythms and Routines of Night Pilotage. DProf thesis.', ROMAN)]))


def test_a_new_entry_after_a_full_line_is_not_a_continuation():
    # 37.1/11: an entry ending "London: Routledge" ran the full measure and the next entry began below it.
    from html_pipeline.pipe1d_layout_html import entry_continues
    prev = line([span('Wharton, S. (ed.) (2025). Steady Nerves After Autumn Storms. London: Routledge', ROMAN)])
    assert not entry_continues(prev, 0.0, line([span('Wilmot, C., Finn, M. (2011). Patient Dredging', ROMAN)]))


def test_a_short_last_line_or_a_finished_entry_is_not_continued():
    from html_pipeline.pipe1d_layout_html import entry_continues
    nxt = line([span('Rhythms and Routines of Night Pilotage.', ROMAN)])
    assert not entry_continues(line([span('London: Routledge.', ROMAN)]), 0.0, nxt)
    assert not entry_continues(line([span('London: Routledge', ROMAN)]), 40.0, nxt)


# --- pipe2: an editorial keeps the names signed at its foot ----------------------

PROSE = ('We are pleased to include this paper in the issue, which explores the ideas of two '
         'thinkers and what they might mean for practice today.')


def test_an_editorial_keeps_its_signatures():
    from lib.postprocess import postprocess_article
    html = (f'<p>{PROSE}</p>\n<p>A second paragraph of prose follows here, long enough to count as running text.</p>\n'
            '<p><strong>Prof Simon du Prell</strong></p>\n<p><strong>Dr Maria Alder</strong></p>')
    article = {'section': 'Editorial', 'title': 'Editorial', 'authors': 'Simon du Prell, Maria Alder'}
    out = postprocess_article(html, article)
    assert 'Prof Simon du Prell' in out and 'Dr Maria Alder' in out


def test_a_byline_above_the_first_paragraph_of_an_editorial_is_still_dropped():
    from lib.postprocess import postprocess_article
    html = f'<p>Simon du Prell</p>\n<p>{PROSE}</p>'
    article = {'section': 'Editorial', 'title': 'Editorial', 'authors': 'Simon du Prell'}
    assert 'du Prell' not in postprocess_article(html, article)


# --- reflow: print's first-line indent ends a paragraph the trailing space cannot ---

def _pdf_with_lines(tmp_path, lines):
    import fitz
    doc = fitz.open()
    page = doc.new_page()
    y = 100
    for x, text in lines:
        page.insert_text((x, y), text, fontsize=10)
        y += 14
    path = tmp_path / 'p.pdf'
    doc.save(path)
    return path


def test_an_indented_line_after_a_full_last_line_starts_a_paragraph(tmp_path):
    from html_pipeline.reflow_paragraphs import pdf_paragraphs
    body = 'This is a long enough body line of prose to count as a full one '
    pdf = _pdf_with_lines(tmp_path, [
        (72, body + 'here. '),      # a paragraph's last line, full measure, ends with a space
        (82, body + 'and it goes on '),   # the next paragraph, indented
        (72, 'to a wrapped second line. '),
    ])
    paras = pdf_paragraphs(pdf)
    assert len(paras) == 2 and paras[1].startswith('This is a long') and paras[1].endswith('second line.')


def test_an_indented_line_inside_a_sentence_does_not_split_it(tmp_path):
    from html_pipeline.reflow_paragraphs import pdf_paragraphs
    body = 'This is a long enough body line of prose to count as a full one '
    pdf = _pdf_with_lines(tmp_path, [(72, body + 'which '), (82, body + 'carries on '), (72, 'to its end. ')])
    assert len(pdf_paragraphs(pdf)) == 1


def test_every_line_of_an_indented_quotation_continues_it(tmp_path):
    # 37.1/22, 36.1/12, 36.2/14: a block quotation is indented on every line, so a
    # line ending on a full stop must not cut it into paragraphs.
    from html_pipeline.reflow_paragraphs import pdf_paragraphs
    body = 'This is a long enough body line of prose to count as a full one '
    pdf = _pdf_with_lines(tmp_path, [
        (72, body + 'goes on and on '),
        (72, body + 'ends here. '),
        (82, 'First quoted sentence stops here at the end of a line. '),
        (82, 'Second quoted sentence follows straight on from it and stops. '),
        (82, 'And a third line of the same quotation, running out.'),
        (72, body + 'back in the text. '),
        (72, body + 'and carries on. '),
    ])
    paras = pdf_paragraphs(pdf)
    assert len(paras) == 3
    assert paras[1].startswith('First quoted') and paras[1].endswith('running out.')


def _styled_pdf(tmp_path, lines):
    """lines: (x, text, fontname) rows set 14pt apart on one A4 page."""
    import fitz
    doc = fitz.open()
    page = doc.new_page()
    page.insert_font(fontname='noto', fontbuffer=fitz.Font('tiro').buffer)  # has the bullet glyph
    y = 100
    for x, text, _font in lines:
        page.insert_text((x, y), text, fontsize=10.5, fontname='noto')
        y += 14
    path = tmp_path / 's.pdf'
    doc.save(path)
    return path


FULL = 'This is a long enough body line of prose to count as a full one and it keeps going on'


def test_a_wrapped_bullet_item_stays_one_paragraph(tmp_path):
    from html_pipeline.pipe1d_layout_html import article_html
    pdf = _styled_pdf(tmp_path, [
        (72, FULL[:70] + ' ', 'helv'), (62, FULL + ' ', 'helv'), (62, 'the end of it.', 'helv'),
        (72, FULL[:70] + ' ', 'helv'), (62, FULL + ' ', 'helv'), (62, 'the end of that.', 'helv'),
        (62, '\u2022 externalise responsibility: ' + FULL[:56] + ' I never had ', 'helv'),
        (72, 'a choice";', 'helv'),
        (62, '\u2022 a second item that stands alone', 'helv'),
    ])
    html = article_html(pdf, write_figures=False)
    assert 'I never had a choice";' in html
    assert html.count('<p>•') == 2


def test_a_heading_whose_last_span_is_only_punctuation_or_a_symbol_is_still_a_heading():
    for tail in ('.', ' ↔∞', ')'):
        h = line([span('Coastal Pilotage Associates ', 'TimesNewRomanPS-BoldMT', 12), span(tail, ROMAN, 12)], size=12)
        assert ends_in_bold(h), tail
    run_in = line([span('Label: ', 'TimesNewRomanPS-BoldMT'), span('Some roman words', ROMAN)])
    assert not ends_in_bold(run_in)


def test_one_author_with_several_titles_is_one_work_each():
    works = reviewed_works(dict(MULTI, book_title='Varenne / Seamanship', book_author='Ada Author',
                                publisher='London: Continuum'))
    assert [(w['title'], w['author']) for w in works] == [('Varenne', 'Ada Author'), ('Seamanship', 'Ada Author')]


def test_a_reference_entry_with_a_particle_or_an_organisation_author_opens_an_entry():
    from html_pipeline.pipe1d_layout_html import entry_continues
    prev = line([span('Duffield, S. (2024). A Patient Observational Exploration Into the Lived ', ROMAN)])
    for text in ('van Dyke, E. (2012). Estuary signalling.', 'du Prell, S. (2010). Pilotage.',
                 'World Rowing Organization (2020). Water safety.'):
        assert not entry_continues(prev, 0.0, line([span(text, ROMAN)])), text
    assert entry_continues(prev, 0.0, line([span('Observational Exploration of fog', ROMAN)]))
