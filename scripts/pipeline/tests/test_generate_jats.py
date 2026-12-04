"""Tests for the JATS generator (pipe3) and the shared issue vocabulary.

Split out of the backfill suite's test_generate_xml.py when the pipeline moved
into Harbour. Everything testing pipe6_ojs_xml.generate_xml stayed behind with
it -- OJS Native XML has no consumer here. What is left is the half that always
tested pipe3: TestH3ToJats, TestParseDate, TestSplitAuthorName, TestSectionAccessStatus, TestJatsProduct, TestOrcid.

TestParseDate, TestSplitAuthorName and TestSectionAccessStatus came across
unchanged; they are the tests for the three helpers that used to live inside
pipe6 and now live in lib/issue_meta.py.
"""

import os
import sys
from xml.etree import ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.journal_identity import DOI_PREFIX as P  # noqa: E402
from lib.issue_meta import parse_date, split_author_name, SECTIONS
from html_pipeline.pipe3_generate_jats import (
    generate_article_jats,
    HTMLToJATSConverter,
)


class TestH3ToJats:
    """h3 subheadings must produce nested <sec> in JATS body."""

    def _convert(self, html):
        converter = HTMLToJATSConverter()
        converter.feed(html)
        return converter.get_jats()

    def test_h3_produces_nested_sec(self):
        html = '<h2>Main</h2><p>Intro.</p><h3>Sub</h3><p>Detail.</p>'
        jats = self._convert(html)
        assert '<sec><title>Main</title>' in jats
        assert '<sec><title>Sub</title>' in jats
        # Nested sec should close before parent
        main_pos = jats.index('Main')
        sub_pos = jats.index('Sub')
        assert main_pos < sub_pos

    def test_h3_closed_before_next_h2(self):
        html = '<h2>Section A</h2><h3>Sub A</h3><p>Text.</p><h2>Section B</h2><p>More.</p>'
        jats = self._convert(html)
        # Count sec closings — should have sub closed, then parent, then new section
        assert jats.count('<sec>') == 3  # Section A, Sub A, Section B
        assert jats.count('</sec>') == 3

    def test_multiple_h3_in_section(self):
        html = '<h2>Poems</h2><h3>Inspiration</h3><p>A.</p><h3>Audience response</h3><p>B.</p>'
        jats = self._convert(html)
        assert 'Inspiration' in jats
        assert 'Audience response' in jats
        # Each h3 should be its own sec
        assert jats.count('<sec><title>Inspiration') == 1
        assert jats.count('<sec><title>Audience response') == 1

    def test_h3_without_parent_h2(self):
        """h3 with no preceding h2 still produces a sec."""
        html = '<h3>Standalone Sub</h3><p>Content.</p>'
        jats = self._convert(html)
        assert '<sec><title>Standalone Sub</title>' in jats


class TestParseDate:
    def test_january_2026(self):
        assert parse_date('January 2026') == '2026-01-01'

    def test_july_2024(self):
        assert parse_date('July 2024') == '2024-07-01'

    def test_december_1999(self):
        assert parse_date('December 1999') == '1999-12-01'

    def test_none_returns_today(self):
        result = parse_date(None)
        # Should be a valid date string
        assert len(result) == 10
        assert result[4] == '-'

    def test_empty_returns_today(self):
        result = parse_date('')
        assert len(result) == 10

    def test_invalid_format_returns_today(self):
        result = parse_date('not a date')
        assert len(result) == 10


class TestSplitAuthorName:
    def test_simple_two_word(self):
        result = split_author_name('Kim Loliya')
        assert result == [('Kim', 'Loliya')]

    def test_particle_van(self):
        result = split_author_name('Edda van Doorne')
        assert result == [('Edda', 'van Doorne')]

    def test_particle_von(self):
        result = split_author_name('Carl von Weizsacker')
        assert result == [('Carl', 'von Weizsacker')]

    def test_middle_initial(self):
        result = split_author_name('Malcolm R. Mortimer')
        assert result == [('Malcolm R.', 'Mortimer')]

    def test_multiple_authors_ampersand(self):
        result = split_author_name('Shona Boateng-Dale & Nerys Osborne')
        assert len(result) == 2
        assert result[0] == ('Shona', 'Boateng-Dale')
        assert result[1] == ('Nerys', 'Osborne')

    def test_single_name(self):
        result = split_author_name('Plato')
        assert result == [('', 'Plato')]

    def test_empty_string(self):
        result = split_author_name('')
        assert result == [('', '')]

    def test_none(self):
        result = split_author_name(None)
        assert result == [('', '')]


class TestSectionAccessStatus:
    def test_editorial_is_free(self):
        assert SECTIONS['Editorial']['access_status'] == '1'

    def test_articles_are_paywalled(self):
        assert SECTIONS['Articles']['access_status'] == '0'

    def test_book_review_editorial_is_free(self):
        assert SECTIONS['Book Review Editorial']['access_status'] == '1'

    def test_book_reviews_are_free(self):
        assert SECTIONS['Book Reviews']['access_status'] == '1'


class TestJatsProduct:
    """Test that pipe3 generates <product> for book reviews."""

    def _book_review_article(self, **overrides):
        article = {
            'title': 'Book Review: Anxiety',
            'authors': 'Andrew Mellor',
            'section': 'Book Reviews',
            'book_title': 'Anxiety: A philosophical guide',
            'book_author': 'Samir Chopra',
            'book_year': 2024,
            'publisher': 'Princeton: Princeton University Press',
            'journal_page_start': 201,
            'journal_page_end': 203,
        }
        article.update(overrides)
        return article

    def _parse_jats(self, article, **kwargs):
        jats_str = generate_article_jats(
            article, volume=36, issue=1,
            date_published='2025-01-01', html_path=None, doi=None,
            **kwargs,
        )
        return ET.fromstring(jats_str)

    def test_product_present_for_book_review(self):
        root = self._parse_jats(self._book_review_article())
        product = root.find('.//{*}product')
        assert product is not None

    def test_product_absent_for_regular_article(self):
        article = {
            'title': 'Test Article', 'authors': 'John Doe',
            'section': 'Articles',
            'journal_page_start': 1, 'journal_page_end': 10,
        }
        root = self._parse_jats(article)
        product = root.find('.//{*}product')
        assert product is None

    def test_product_absent_without_book_title(self):
        root = self._parse_jats(self._book_review_article(book_title=None))
        product = root.find('.//{*}product')
        assert product is None

    def test_product_source(self):
        root = self._parse_jats(self._book_review_article())
        source = root.find('.//{*}product/{*}source')
        assert source is not None
        assert source.text == 'Anxiety: A philosophical guide'

    def test_product_year(self):
        root = self._parse_jats(self._book_review_article())
        year = root.find('.//{*}product/{*}year')
        assert year is not None
        assert year.text == '2024'

    def test_product_author(self):
        root = self._parse_jats(self._book_review_article())
        pg = root.find('.//{*}product/{*}person-group')
        assert pg is not None
        assert pg.get('person-group-type') == 'author'
        surname = pg.find('.//{*}surname')
        assert surname.text == 'Chopra'

    def test_product_editor_annotation_any_case(self):
        for marker in ('(Eds.)', '(Ed.)', '(EDS)', '(ed)'):
            root = self._parse_jats(self._book_review_article(
                book_author=f'Susan Iliadou {marker}',
            ))
            pg = root.find('.//{*}product/{*}person-group')
            assert pg.get('person-group-type') == 'editor', marker
            assert pg.find('.//{*}surname').text == 'Iliadou', marker

    def test_product_editor_annotation(self):
        root = self._parse_jats(self._book_review_article(
            book_author='Edda van Doorne & Susan Iliadou (eds.)',
        ))
        pg = root.find('.//{*}product/{*}person-group')
        assert pg.get('person-group-type') == 'editor'
        names = pg.findall('{*}name')
        assert len(names) == 2

    def test_product_publisher_split(self):
        root = self._parse_jats(self._book_review_article())
        pub_loc = root.find('.//{*}product/{*}publisher-loc')
        pub_name = root.find('.//{*}product/{*}publisher-name')
        assert pub_loc.text == 'Princeton'
        assert pub_name.text == 'Princeton University Press'

    def test_product_publisher_no_location(self):
        root = self._parse_jats(self._book_review_article(
            publisher='Open Press',
        ))
        pub_loc = root.find('.//{*}product/{*}publisher-loc')
        pub_name = root.find('.//{*}product/{*}publisher-name')
        assert pub_loc is None
        assert pub_name.text == 'Open Press'


class TestOrcid:
    """Per-article `orcids` map: {author name as written in "authors": URL}.

    Kwon (37.2) was the first author in the corpus to carry an ORCID; going
    forward the editors request them from all authors, so the map must flow
    into the JATS contrib-id, which is what Harbour's importer and outside
    harvesters read."""

    ORCID = 'https://orcid.org/0009-0000-0000-0025'

    def _article(self, **overrides):
        article = {
            'title': 'Test Article', 'authors': 'Min Jae Seo',
            'section': 'Articles',
            'journal_page_start': 249, 'journal_page_end': 258,
            'orcids': {'Min Jae Seo': ORCID_URL},
        }
        article.update(overrides)
        return article

    def test_jats_contrib_id(self):
        jats_str = generate_article_jats(
            self._article(), volume=37, issue=2,
            date_published='2026-07-01', html_path=None, doi=None)
        root = ET.fromstring(jats_str)
        cid = root.find('.//{*}contrib-group/{*}contrib/{*}contrib-id')
        assert cid is not None
        assert cid.get('contrib-id-type') == 'orcid'
        assert cid.text == ORCID_URL

    def test_jats_no_contrib_id_without_map(self):
        jats_str = generate_article_jats(
            self._article(orcids={}), volume=37, issue=2,
            date_published='2026-07-01', html_path=None, doi=None)
        root = ET.fromstring(jats_str)
        assert root.find('.//{*}contrib-group/{*}contrib/{*}contrib-id') is None

    def test_jats_name_mismatch_emits_nothing(self):
        """A key that matches no author must not attach to a different author."""
        jats_str = generate_article_jats(
            self._article(orcids={'Someone Else': ORCID_URL}), volume=37, issue=2,
            date_published='2026-07-01', html_path=None, doi=None)
        root = ET.fromstring(jats_str)
        assert root.find('.//{*}contrib-group/{*}contrib/{*}contrib-id') is None

class TestJatsPreservation:
    """Test that generate_jats preserves DOI and publisher-id from existing JATS."""

    def test_doi_preserved_on_regeneration(self, tmp_path):
        """Regenerating JATS should preserve existing DOI."""
        from pathlib import Path
        from html_pipeline.pipe3_generate_jats import process_toc

        # Create toc.json
        toc = {
            'volume': 99, 'issue': 1, 'date': 'January 2026',
            'articles': [{
                'title': 'Test Article',
                'authors': 'John Doe',
                'section': 'Articles',
                'split_pdf': str(tmp_path / '01-test.pdf'),
                'pdf_page_start': 1, 'pdf_page_end': 1,
            }],
        }
        toc_path = tmp_path / 'toc.json'
        import json
        toc_path.write_text(json.dumps(toc))

        # Create split PDF — a real one: pipe3 opens it for paragraph reflow
        import fitz
        pdf = fitz.open()
        pdf.new_page()
        pdf.save(str(tmp_path / '01-test.pdf'))

        # Create existing JATS with DOI and publisher-id
        jats_path = tmp_path / '01-test.jats.xml'
        jats_path.write_text(
            '<?xml version="1.0"?>\n'
            '<article><front><article-meta>'
            '<article-id pub-id-type="publisher-id">5678</article-id>'
            f'<article-id pub-id-type="doi">{P}/preserved</article-id>'
            '</article-meta></front></article>')

        # Create HTML file (needed for body content)
        (tmp_path / '01-test.html').write_text('<p>Test body</p>')

        # Regenerate
        stats = process_toc(Path(toc_path))

        # Read regenerated JATS
        import xml.etree.ElementTree as ET
        tree = ET.parse(jats_path)
        doi_el = tree.find('.//{*}article-id[@pub-id-type="doi"]')
        pid_el = tree.find('.//{*}article-id[@pub-id-type="publisher-id"]')
        assert doi_el is not None and doi_el.text == f'{P}/preserved'
        assert pid_el is not None and pid_el.text == '5678'

    def test_no_doi_for_new_article(self, tmp_path):
        """New article without existing JATS should have no DOI."""
        from pathlib import Path
        from html_pipeline.pipe3_generate_jats import process_toc

        toc = {
            'volume': 99, 'issue': 1, 'date': 'January 2026',
            'articles': [{
                'title': 'Brand New',
                'authors': 'Jane Doe',
                'section': 'Articles',
                'split_pdf': str(tmp_path / '01-brand-new.pdf'),
                'pdf_page_start': 1, 'pdf_page_end': 1,
            }],
        }
        toc_path = tmp_path / 'toc.json'
        import json
        toc_path.write_text(json.dumps(toc))
        import fitz
        pdf = fitz.open()
        pdf.new_page()
        pdf.save(str(tmp_path / '01-brand-new.pdf'))
        (tmp_path / '01-brand-new.html').write_text('<p>New content</p>')

        stats = process_toc(Path(toc_path))

        import xml.etree.ElementTree as ET
        jats_path = tmp_path / '01-brand-new.jats.xml'
        assert jats_path.exists()
        tree = ET.parse(jats_path)
        doi_el = tree.find('.//{*}article-id[@pub-id-type="doi"]')
        assert doi_el is None  # No DOI for brand new article

    def test_unreadable_pdf_declines_reflow(self, tmp_path):
        """A corrupt split PDF must decline the reflow gate, not crash pipe3.

        The reflow step opens the split PDF for its wrap markers; a file it
        can't parse is a gate failure like any other — the JATS is written
        as generated (DOI intact), the run continues.
        """
        from pathlib import Path
        from html_pipeline.pipe3_generate_jats import process_toc

        toc = {
            'volume': 99, 'issue': 1, 'date': 'January 2026',
            'articles': [{
                'title': 'Corrupt Split',
                'authors': 'John Doe',
                'section': 'Articles',
                'split_pdf': str(tmp_path / '01-corrupt-split.pdf'),
                'pdf_page_start': 1, 'pdf_page_end': 1,
            }],
        }
        toc_path = tmp_path / 'toc.json'
        import json
        toc_path.write_text(json.dumps(toc))
        (tmp_path / '01-corrupt-split.pdf').write_bytes(b'%PDF-fake')
        (tmp_path / '01-corrupt-split.html').write_text('<p>Body</p>')
        jats_path = tmp_path / '01-corrupt-split.jats.xml'
        jats_path.write_text(
            '<?xml version="1.0"?>\n'
            '<article><front><article-meta>'
            '<article-id pub-id-type="publisher-id">5678</article-id>'
            f'<article-id pub-id-type="doi">{P}/preserved</article-id>'
            '</article-meta></front></article>')

        process_toc(Path(toc_path))  # must not raise

        import xml.etree.ElementTree as ET
        tree = ET.parse(jats_path)
        doi_el = tree.find('.//{*}article-id[@pub-id-type="doi"]')
        assert doi_el is not None and doi_el.text == f'{P}/preserved'


# Defined after the class in the original suite, and used by its methods.
ORCID_URL = TestOrcid.ORCID
