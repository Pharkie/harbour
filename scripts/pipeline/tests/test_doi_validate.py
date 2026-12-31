"""Tests for lib.doi_validate — the DOI guards.

Every fixture below has the shape of a defect that reached a live journal and,
in most cases, Crossref's monthly failed-resolution report. Names, titles and
DOIs are invented.
"""

import pytest

from lib.journal_identity import DOI_PREFIX as P  # noqa: E402
from lib.doi_validate import (
    bad_doi_links,
    doi_problem,
    runon_doi_links,
)


# ---------- doi_problem ----------

@pytest.mark.parametrize('doi, expect_problem', [
    (f'{P}/zz8test1', False),
    ('10.5555//0000-000x.55.10.1117', False),   # a double slash is real
    ('10.5555/0000-000x.44.10.1285', False),    # ".10.1285" is volume.page
    ('10.5555/12345678.2010.123456', False),    # ".2010." is a year
    ('10.5555/(sici)0000-0000(199912)55:12<1481::aid-test6>3.0.co;2-#', False),
    ('', True),
    ('10.5555/10.5072/fk20p1509b', True),      # two DOIs concatenated
    ('10.5555/oi/', True),                      # trailing separator
    ('10.5555/17.04.XR0.113×17z0', True),       # OCR look-alike
    (f'{P}/zz8test1LINKS', True),           # run-on under our prefix
    ('https://www.example.org/x/', True),
])
def test_doi_problem(doi, expect_problem):
    assert (doi_problem(doi) is not None) is expect_problem


def test_doi_problem_names_the_fix():
    assert "'10.5555/17.04.XR0.113x17z0'" in doi_problem('10.5555/17.04.XR0.113×17z0')


def test_doi_problem_suggests_the_base_for_a_run_on():
    assert f"'{P}/zz8test1'" in doi_problem(f'{P}/zz8test1LINKS')


# ---------- runon_doi_links ----------

# The shape of one galley's markup: the href is correct, but
# there is no whitespace between </a> and the next paragraph's text.
GALLEY = (
    '<p>Vočiūnas, R. (2000). Harbour drill and crew practice. '
    f'11.2: 91-112. DOI: <a href="https://doi.org/{P}/zz8test7">'
    f'https://doi.org/{P}/zz8test7</a></p><p>Vočiūnas, R. &amp; '
    'Dravik, T. (2008). The custom of the night watch.</p>'
)


def test_runon_detects_a_name_stuck_to_a_link():
    found = runon_doi_links(GALLEY)
    assert found == [(f'{P}/zz8test7', 'Vočiūnas,')]


def test_runon_accepts_whitespace_after_the_link():
    ok = GALLEY.replace('</a></p><p>', '</a></p>\n<p>')
    assert runon_doi_links(ok) == []


def test_runon_ignores_a_link_at_the_end_of_the_document():
    assert runon_doi_links(f'<p>DOI: <a href="https://doi.org/{P}/zz8test1">x</a></p>') == []


# ---------- bad_doi_links ----------

def test_bad_doi_links_catches_a_web_address_behind_the_resolver():
    html = ('<p>Lothian, Z. (2010). The legacies of two lighthouse keepers. '
            '<a href="https://doi.org/https://www.example.org/articles/x/">'
            'link</a> [Accessed 2023.]</p>')
    found = bad_doi_links(html)
    assert len(found) == 1
    assert found[0][0].startswith('https://www.example.org')


def test_bad_doi_links_passes_a_correct_link():
    html = f'<p><a href="https://doi.org/{P}/zz8test1">zz8test1</a> .</p>'
    assert bad_doi_links(html) == []
