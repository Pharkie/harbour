"""Tests for lib.crossref module."""

import pytest

from lib.journal_identity import DOI_PREFIX as P, JOURNAL_TITLE, PUBLISHER  # noqa: E402
from lib.crossref import (
    TIER_MATCHED,
    candidate_from_details,
    TIER_NO_MATCH,
    _normalise_title,
    _title_similarity,
    has_existing_doi,
    score_match,
)


# ---------- has_existing_doi ----------

@pytest.mark.parametrize('text, expected', [
    # Standard DOI formats
    ('Smith (2020). Title. doi:10.1234/test', '10.1234/test'),
    ('Smith (2020). Title. https://doi.org/10.1234/test', '10.1234/test'),
    ('Smith (2020). Title. DOI: 10.1234/test.foo', '10.1234/test.foo'),
    # DOI with trailing punctuation stripped
    ('Smith (2020). Title. doi:10.1234/test.', '10.1234/test'),
    ('Smith (2020). Title. (10.1234/test)', '10.1234/test'),
    # No DOI
    ('Smith (2020). Title. London: Publisher.', None),
    ('Kjeldsen, S. (1849). The Lantern Unto Harbour.', None),
    # Our own DOI prefix is now returned (articles deposited to Crossref).
    # Suffixes are 8 alphanumerics.
    (f'Article. {P}/zz8test1', f'{P}/zz8test1'),
    (f'Article. doi:{P}/zz8test2', f'{P}/zz8test2'),
    # Mixed: returns first DOI found (our prefix appears first)
    (f'Article {P}/zz8test5. See also 10.1234/external.', f'{P}/zz8test5'),
])
def test_has_existing_doi(text, expected):
    assert has_existing_doi(text) == expected


# ---------- clean_doi: regressions from greedy extraction ----------
# Each case below has the shape of a DOI that failed to resolve. The values are invented.

@pytest.mark.parametrize('raw, expected', [
    # Bracketed or escaped citations — the closing character was swallowed.
    (f'{P}/zz8test3]', f'{P}/zz8test3'),          # %5D
    (f'{P}/zz8test4\\', f'{P}/zz8test4'),         # %5C
    (f'{P}/zz8test5/', f'{P}/zz8test5'),          # trailing slash
    (f'{P}/zz8test6.', f'{P}/zz8test6'),          # trailing stop
    (f'[{P}/zz8test1]', f'{P}/zz8test1'),
    # The next reference's prefix ran on. Rejected rather than repaired: a
    # plausible-but-wrong DOI in published metadata is worse than none.
    # suggest_own_doi() offers the likely value for guard messages.
    (f'{P}/zz8test2{P}', None),                  # prefix ran on
    # Two DOIs concatenated: the leftover prefix is not a DOI, so reject.
    ('10.5555/10.5072/fk20p1509b', None),
    # A following word ran on — invisible to shape checks, caught by our
    # own-prefix suffix rule.
    (f'{P}/zz8test1LINKS', None),                     # word ran on
    (f'{P}/zz8test7Vočiūnas,', None),                 # next name ran on
    # OCR and copy/paste damage.
    ('10.5555/17.04.XR0.113×17z0', '10.5555/17.04.XR0.113x17z0'),
    ('10.5555/12345678901234​567', '10.5555/12345678901234567'),
    # Not DOIs at all.
    ('https://www.example.org/articles/x/', None),
    ('', None),
    (None, None),
    # Wiley DOIs legitimately contain <, > and # — must survive untouched.
    ('10.5555/(sici)0000-0000(199912)55:12<1481::aid-test6>3.0.co;2-#',
     '10.5555/(sici)0000-0000(199912)55:12<1481::aid-test6>3.0.co;2-#'),
])
def test_clean_doi(raw, expected):
    from lib.crossref import clean_doi
    assert clean_doi(raw) == expected


@pytest.mark.parametrize('doi, expected', [
    (f'{P}/zz8test1', True),
    (f'{P}/ea.34.1.001', True),      # Harbour's readable scheme
    (f'{P}/ea.34.1', True),          # issue-level DOI
    (f'{P}/zz8test1LINKS', False),   # run-on
    (f'{P}/zz8test2{P}', False),
    ('10.1234/notours', False),          # different prefix
])
def test_is_valid_own_doi(doi, expected):
    from lib.crossref import is_valid_own_doi
    assert is_valid_own_doi(doi) is expected


# ---------- _normalise_title ----------

def test_normalise_title():
    assert _normalise_title('  Hello, World!  ') == 'hello world'
    assert _normalise_title('Being-in-the-World') == 'beingintheworld'
    assert _normalise_title('') == ''


# ---------- _title_similarity ----------

def test_title_similarity_exact_containment():
    sim = _title_similarity(
        'When Fog Enters the Harbour Office',
        'Barnard, L. (2009). When Fog Enters the Harbour Office. London: Routledge.',
    )
    assert sim == 1.0


def test_title_similarity_word_overlap():
    sim = _title_similarity(
        'The Lantern Unto Harbour',
        'Kjeldsen, S. (1849). The Lantern Unto Harbour. Princeton University Press.',
    )
    assert sim == 1.0


def test_title_similarity_partial():
    sim = _title_similarity(
        'Introduction to Seamanship',
        'Hartnoll, M. (2000). Intro to Seamanship. Yale.',
    )
    # "introduction" won't match "intro" exactly, but "to" and "seamanship" will
    assert 0.3 < sim < 1.0


def test_title_similarity_no_match():
    sim = _title_similarity(
        'Quantum Computing Basics',
        'Kjeldsen, S. (1849). The Lantern Unto Harbour.',
    )
    assert sim < 0.3


def test_title_similarity_empty():
    assert _title_similarity('', 'some text') == 0.0
    assert _title_similarity('some text', '') == 0.0


# ---------- score_match ----------

def _make_result(doi='10.1234/test', score=80, title='Test Title',
                 authors=None, container='', type_='journal-article'):
    """Helper to build a Crossref-style result dict."""
    return {
        'DOI': doi,
        'score': score,
        'title': [title] if title else [],
        'author': authors or [],
        'container-title': [container] if container else [],
        'type': type_,
    }


def test_score_match_matched():
    result = _make_result(
        score=90, title='The Lantern Unto Harbour',
        authors=[{'family': 'Kjeldsen', 'given': 'Søren'}],
        type_='book',
    )
    ref_text = 'Kjeldsen, S. (1849). The Lantern Unto Harbour. Princeton.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert sim >= 0.7
    assert details['matched_doi'] == '10.1234/test'
    assert details['author_match'] is True


def test_score_match_no_match_when_author_mismatch():
    """A high-similarity match with wrong author should be no_match."""
    result = _make_result(
        score=90, title='The Lantern Unto Harbour',
        authors=[{'family': 'ReviewerSmith', 'given': 'J.'}],
    )
    ref_text = 'Kjeldsen, S. (1849). The Lantern Unto Harbour. Princeton.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['author_match'] is False


def test_score_match_no_match_low_similarity():
    result = _make_result(score=50, title='Somewhat Different Title')
    ref_text = 'Smith (2020). A completely different reference. London.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH


def test_score_match_no_match():
    result = _make_result(score=10, title='Unrelated Paper')
    ref_text = 'Kjeldsen, S. (1849). The Lantern Unto Harbour.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH


def test_score_match_type_mismatch_book_vs_journal_article():
    """A book reference matched to a journal-article should be no_match."""
    result = _make_result(
        score=99, title='Côte-à-Côte: Odile de Varenne and Jean-Marc Ruel',
        authors=[{'family': 'Rowe', 'given': 'H.'}],
        type_='journal-article',
    )
    ref_text = 'Rowe, H. (2007). Côte-à-Côte. London: Vintage.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_reference_entry():
    """Encyclopedia entries about an author are not the cited work."""
    result = _make_result(
        score=60, title='Lin Van Tao',
        authors=[],
        type_='reference-entry',
    )
    ref_text = 'Lin Van Tao. (2006). Reading Our Tides. Berkeley: Slack Water Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_dataset():
    """Database records are metadata about a book, not the book itself."""
    result = _make_result(
        score=50, title='Tide-Based Pilot Training for Fog',
        authors=[{'family': 'Seager', 'given': 'Z.'}],
        type_='dataset',
    )
    ref_text = 'Seager, Z.V. et al. (2002). Tide-Based Pilot Training for Fog. Gullford Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_standalone_book_vs_chapter():
    """A standalone book matched to a book-chapter from a different book."""
    result = _make_result(
        score=90, title='ODILE DE VARENNE AND JEAN-MARC RUEL',
        authors=[{'family': 'Rowe', 'given': 'H.'}],
        type_='book-chapter',
    )
    # No "In" pattern — this is a standalone book reference
    ref_text = 'Rowe, H. (2007). Côte-à-Côte: The lives and works of Odile de Varenne and Jean-Marc Ruel. London: Vintage.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_reference_work_container_mismatch():
    """An entry in a dictionary/companion about the cited work is not the work."""
    result = _make_result(
        score=50, title='Notebooks for a Pilotage',
        authors=[],
        container='The Varenne Dictionary',
        type_='other',
    )
    ref_text = 'Varenne, J.P. (1992). Notebooks for a Pilotage. Trans. Pellow, D. London: University of Chicago Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_no_type_mismatch_chapter_in_book():
    """A chapter reference with 'In' pattern matched to book-chapter is fine."""
    result = _make_result(
        score=60, title='Letter on Moorings',
        authors=[{'family': 'Hartnoll', 'given': 'M.'}],
        type_='book-chapter',
    )
    ref_text = 'Hartnoll, M. (1998). Letter on Moorings. In Hartnoll, M. Waymarks. Cambridge UP.'
    tier, sim, details = score_match(result, ref_text)
    assert details['type_mismatch'] is False


def test_score_match_type_mismatch_journal_ref_vs_book_chapter():
    """A journal article ref matched to a book-chapter by the same author."""
    result = _make_result(
        score=48, title='Varenne, Drift, and the Shore',
        authors=[{'family': 'Ray', 'given': 'G.'}],
        type_='book-chapter',
    )
    ref_text = 'Ray, G. (2009). Varenne & the Shore. Varenne Studies International, 15(2), 54-77.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_no_type_mismatch_for_journal_ref():
    """A journal ref matched to journal-article should NOT be demoted."""
    result = _make_result(
        score=90, title='Fog and the Search for Harbour',
        authors=[{'family': 'Smith', 'given': 'J.'}],
        type_='journal-article',
    )
    ref_text = 'Smith, J. (2005). Fog and the search for harbour. Journal of Existential Analysis, 16(2), 45-67.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert details['type_mismatch'] is False


def test_score_match_self_citation_boost():
    """Self-citation to our journal should be boosted when ref names our journal."""
    result = _make_result(
        doi=f'{P}/ea.15.2.03',
        score=10,  # Below all normal thresholds (MIN_SCORE_EXACT_TITLE=20)
        title='Tides and Candour',
        authors=[{'family': 'Adair', 'given': 'M.'}],
        container=JOURNAL_TITLE,
        type_='journal-article',
    )
    ref_text = ('Adair, M. (2004). Tides and Candour. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert details.get('self_citation_boost') is True


def test_score_match_no_false_self_citation_boost():
    """External journal result should NOT get boost even if ref cites our journal."""
    result = _make_result(
        doi='10.5555/external',
        score=45,
        title='Tides and Candour',
        authors=[{'family': 'Adair', 'given': 'M.'}],
        container='British Journal of Pilotage',
        type_='journal-article',
    )
    ref_text = ('Adair, M. (2004). Tides and Candour. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert details.get('self_citation_boost') is not True


def test_score_match_self_citation_still_needs_author():
    """Self-citation boost should not override author mismatch."""
    result = _make_result(
        doi=f'{P}/ea.15.2.03',
        score=25,
        title='Tides and Candour',
        authors=[{'family': 'WrongAuthor', 'given': 'X.'}],
        container=JOURNAL_TITLE,
        type_='journal-article',
    )
    ref_text = ('Adair, M. (2004). Tides and Candour. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH


# ---------- score_match: a cited book matched to a review of it ----------
# The matcher linked books to journal reviews of them. Each row is an invented
# reference and Crossref record with the shape of one of those matches.

_REVIEWS_OF_CITED_BOOKS = [
    # The reviewer is listed first and the book's author after, and "Philosophic
    # Library" is no publisher keyword, so nothing flags the reference as a book.
    ('Morvane, J.-P. (1958). Tides and Stillness. New York: Philosophic Library.',
     _make_result(doi='10.5555/review.1', score=49.7, title='Tides and Stillness.',
                  container='The Philosophic Review',
                  authors=[{'family': 'Orlebar', 'given': 'Frederick A.'},
                           {'family': 'Morvane', 'given': 'Jean-Paul'},
                           {'family': 'Tamsett', 'given': 'Hazel E.'}])),
    ('Karsz, Thomas S. (1961) The Fable of Calm Water: Foundations of a Theory '
     'of Harbour Conduct. New York: Paul B. Hodder.',
     _make_result(doi='10.5555/review.2', score=60,
                  title='The Fable of Calm Water: Foundations of a Theory of Harbour Conduct.',
                  container='The Northern Quarterly',
                  authors=[{'family': 'Ulverton', 'given': 'J. D.'},
                           {'family': 'Karsz', 'given': 'Thomas S.'}])),
    # No authors on the record: only the journal rule can catch it.
    ('Lanning, R.D. (1959). The Folded Chart: An Existential Study in Tides and '
     'Fog. London: Tamworth.',
     _make_result(doi='10.5555/j.0000-0000.1966.zz19657.x', score=60,
                  title='The Folded Chart: An Existential Study in Tides and Fog',
                  container='Medical Journal of the Fens')),
    ('Lanning, R.D., Pennock, H., & Lowe, A.R. (1966). Mutual Signalling: '
     'A Theory and a Method of Research. London: Tamworth Publications.',
     _make_result(doi='10.5555/review.4', score=60,
                  title='Mutual Signalling: A Theory and a Method of Research',
                  container='The Coastal Journal of Sociology',
                  authors=[{'family': 'Dunn', 'given': 'Pearl'},
                           {'family': 'Lanning', 'given': 'R. D.'},
                           {'family': 'Pennock', 'given': 'H.'},
                           {'family': 'Lowe', 'given': 'A. R.'}])),
    ('Spindler, E. (2001). The Bell and the Anchor: Questions for Maritime '
     'Custom. London: Continuum.',
     _make_result(doi='10.5555/qmj.322.7283.0/a', score=60,
                  title='Questions for custom?', container='QMJ')),
]


@pytest.mark.parametrize('ref_text, result', _REVIEWS_OF_CITED_BOOKS,
                         ids=[r.get('DOI') for _, r in _REVIEWS_OF_CITED_BOOKS])
def test_score_match_rejects_review_of_cited_book(ref_text, result):
    tier, _, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


# Journal articles that must still match.
_JOURNAL_ARTICLES = [
    ('Shaw, P., Holt, R., Catmore, C. & Byrd, G. (2016). Silt, not salt, is '
     'associated with impaired buoyancy. Keel. 81, 215-220.',
     _make_result(doi='10.5555/j.keel.2016.03.021',
                  title='Silt, not salt, is associated with impaired buoyancy',
                  container='Keel',
                  authors=[{'family': 'Shaw', 'given': 'Punit'},
                           {'family': 'Holt', 'given': 'Richard'}])),
    ('Berrin, J. (1968). Practical aspects of mooring: night-time working. '
     'Harbourologist, 8, 16-19.',
     _make_result(doi='10.5555/harb/8.1_part_2.16',
                  title='Practical Aspects of Mooring: Night-Time Working',
                  container='The Harbourologist',
                  authors=[{'family': 'Berrin', 'given': 'J. E.'}])),
    ("Ramsden Vale, V., Kenward, A. & O'Nell, E. (2017). Harbour lamp and "
     'buoy use: The influence of tide height. Journal of Dock & Estuary '
     'Signal Craft. 26 (3): 219.',
     _make_result(doi='10.5555/1234567X.2017.1279992',
                  title='Harbour Lamp and Buoy Use: The Influence of Tide Height',
                  container='Journal of Dock &amp; Estuary Signal Craft',
                  authors=[{'family': 'Ramsden Vale', 'given': 'Virginia'},
                           {'family': 'Kenward', 'given': 'Andrea K.'}])),
    ('Silvester, H.J. (1979). Coastal situations, tidal structures and harbour '
     'development: Comparing Morvane and Tamsett. Journal of Estuarial '
     'Studies 10.2:119-137.',
     _make_result(doi='10.5555/000000079x00095',
                  title='Coastal Situations, Tidal Structures and Harbour '
                        'Development: Comparing Morvane and Tamsett',
                  container='Journal of Estuarial Studies',
                  authors=[{'family': 'Silvester', 'given': 'Hugh J.'}])),
    # Our own journal, cited by its short name and volume.issue only.
    ('Adair, M. (2001). Practising seamanship: Some remarks and '
     f'cautions. {JOURNAL_TITLE}, 12.1.',
     _make_result(doi=f'{P}/abcd1234',
                  title='Practising seamanship: Some remarks and cautions',
                  container=f'{JOURNAL_TITLE}: Journal of the {PUBLISHER}',
                  authors=[{'family': 'Adair', 'given': 'Martin'}])),
    # Crossref lists the authors in another order; the reference names the
    # journal, so author order is not held against it.
    ('Mahrin, F. & Yelland, D. (2017). The influence of tide tables on pilot '
     'training. International Journal of Rowing and Sailing. 9 (3): 354-363.',
     _make_result(doi='10.5555/ijrs.v9i3.600',
                  title='The influence of tide tables on pilot training',
                  container='International Journal of Rowing and Sailing',
                  authors=[{'family': 'Yelland', 'given': 'D.'},
                           {'family': 'Mahrin', 'given': 'F.'}])),
]


@pytest.mark.parametrize('ref_text, result', _JOURNAL_ARTICLES,
                         ids=[r.get('DOI') for _, r in _JOURNAL_ARTICLES])
def test_score_match_accepts_journal_article(ref_text, result):
    tier, _, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert details['type_mismatch'] is False


def test_candidate_from_details_rescores_like_the_original():
    """pipe4b re-scores cached matches from their stored details."""
    ref_text, result = _REVIEWS_OF_CITED_BOOKS[0]
    _, _, details = score_match(result, ref_text)
    rebuilt = candidate_from_details(details)
    assert rebuilt['author'][0]['family'] == 'Orlebar'
    assert rebuilt['container-title'] == ['The Philosophic Review']
    assert score_match(rebuilt, ref_text)[0] == TIER_NO_MATCH
    ref_text, result = _JOURNAL_ARTICLES[0]
    _, _, details = score_match(result, ref_text)
    assert score_match(candidate_from_details(details), ref_text)[0] == TIER_MATCHED


def test_score_match_no_title():
    result = _make_result(score=80, title='')
    ref_text = 'Some reference text.'
    tier, sim, details = score_match(result, ref_text)
    # No title means similarity=0, so shouldn't auto-accept
    assert tier != TIER_MATCHED
    assert details['title_similarity'] == 0.0


# ---------- strip_doi_from_text ----------

@pytest.mark.parametrize('text, doi, expected', [
    # doi: prefix
    ('Smith (2020). Title. Journal, 49: 9-21. doi: 10.5555/abc0000152.',
     '10.5555/abc0000152',
     'Smith (2020). Title. Journal, 49: 9-21.'),
    # doi: prefix no space
    ('Smith (2020). Title. 18(4), 189-194. doi:10.5555/j.0000-0000',
     '10.5555/j.0000-0000',
     'Smith (2020). Title. 18(4), 189-194.'),
    # DOI: https://doi.org/ prefix
    ('Smith (2020). Title. 49: 9-21. DOI: https://doi.org/10.5555/abc0000152',
     '10.5555/abc0000152',
     'Smith (2020). Title. 49: 9-21.'),
    # With [Accessed...] after DOI
    ('Smith (2020). Title. 49: 9-21. 10.5555/abc0000152. [Accessed on 30th November 2025.]',
     '10.5555/abc0000152',
     'Smith (2020). Title. 49: 9-21.'),
    # DOI not in text — no change
    ('Smith (2020). Title. London: Publisher.',
     '10.1234/test',
     'Smith (2020). Title. London: Publisher.'),
    # Bare DOI at end
    ('Smith (2020). Title. Journal, 1(4), 251-264. 10.5555/bs.123',
     '10.5555/bs.123',
     'Smith (2020). Title. Journal, 1(4), 251-264.'),
    # A DOI inside another address stays: cutting it left "doi/abs/." behind
    ('Smith (2020). Title. Retrieved from http://www.example.org/doi/abs/10.5555/1234',
     '10.5555/1234',
     'Smith (2020). Title. Retrieved from http://www.example.org/doi/abs/10.5555/1234'),
    # ...but a doi.org address is the DOI written out, and goes
    ('Smith (2020). Title. 49: 9-21. https://doi.org/10.5555/abc0000152',
     '10.5555/abc0000152',
     'Smith (2020). Title. 49: 9-21.'),
])
def test_strip_doi_from_text(text, doi, expected):
    from lib.crossref import strip_doi_from_text
    assert strip_doi_from_text(text, doi) == expected


@pytest.mark.parametrize('doi, expected', [
    (f'{P}/zz8test2{P}', f'{P}/zz8test2'),
    (f'{P}/zz8test1LINKS', f'{P}/zz8test1'),
    (f'{P}/zz8test1', None),      # already correct — nothing to suggest
    ('10.1234/notours', None),        # not our prefix
])
def test_suggest_own_doi(doi, expected):
    from lib.crossref import suggest_own_doi
    assert suggest_own_doi(doi) == expected
