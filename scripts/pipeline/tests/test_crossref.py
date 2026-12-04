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
    ('Kierkegaard, S. (1849). The Sickness Unto Death.', None),
    # Our own DOI prefix is now returned (articles deposited to Crossref).
    # Suffixes are 8 alphanumerics — every one of the 1,496 we have registered.
    (f'Article. {P}/c8ecrh72', f'{P}/c8ecrh72'),
    (f'Article. doi:{P}/cjf3pr23', f'{P}/cjf3pr23'),
    # Mixed: returns first DOI found (our prefix appears first)
    (f'Article {P}/cee5p953. See also 10.1234/external.', f'{P}/cee5p953'),
])
def test_has_existing_doi(text, expected):
    assert has_existing_doi(text) == expected


# ---------- clean_doi: regressions from the Crossref resolution reports ----------
# Each case below is a real failed resolution against prefix <prefix> (or a real
# corrupt value found in citation_settings), traced back to greedy extraction.

@pytest.mark.parametrize('raw, expected', [
    # Bracketed or escaped citations — the closing character was swallowed.
    (f'{P}/324f6976]', f'{P}/324f6976'),          # 2026-07 report, %5D
    (f'{P}/djt90z93\\', f'{P}/djt90z93'),         # 2026-07 report, %5C
    (f'{P}/cee5p953/', f'{P}/cee5p953'),          # 2026-07 report
    (f'{P}/4dcx0d67.', f'{P}/4dcx0d67'),          # 2026-05 report
    (f'[{P}/c8ecrh72]', f'{P}/c8ecrh72'),
    # The next reference's prefix ran on. Rejected rather than repaired: a
    # plausible-but-wrong DOI in published metadata is worse than none.
    # suggest_own_doi() offers the likely value for guard messages.
    (f'{P}/cjf3pr23{P}', None),                  # 2026-07 report
    # Two DOIs concatenated: the leftover prefix is not a DOI, so reject.
    ('10.15697/10.5072/fk20p1509b', None),                # live in 7.2 and 10.2
    # A following word ran on — invisible to shape checks, caught by our
    # own-prefix suffix rule.
    (f'{P}/c8ecrh72LINKS', None),                     # 2026-07 report
    (f'{P}/nnfvfq11Kočiūnas,', None),                 # live in 37.2
    # OCR and copy/paste damage.
    ('10.2466/17.04.PR0.113×17z0', '10.2466/17.04.PR0.113x17z0'),  # live in 34.2
    ('10.1177/18344909211057​657', '10.1177/18344909211057657'),
    # Not DOIs at all.
    ('https://www.journal-psychoanalysis.eu/articles/x/', None),  # live in 35.2
    ('', None),
    (None, None),
    # Wiley DOIs legitimately contain <, > and # — must survive untouched.
    ('10.1002/(sici)1097-4679(199912)55:12<1481::aid-jclp6>3.0.co;2-#',
     '10.1002/(sici)1097-4679(199912)55:12<1481::aid-jclp6>3.0.co;2-#'),
])
def test_clean_doi(raw, expected):
    from lib.crossref import clean_doi
    assert clean_doi(raw) == expected


@pytest.mark.parametrize('doi, expected', [
    (f'{P}/c8ecrh72', True),
    (f'{P}/ea.34.1.001', True),      # Harbour's readable scheme
    (f'{P}/ea.34.1', True),          # issue-level DOI
    (f'{P}/c8ecrh72LINKS', False),   # run-on
    (f'{P}/cjf3pr23{P}', False),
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
        'When Death Enters the Therapeutic Space',
        'Barnett, L. (2009). When Death Enters the Therapeutic Space. London: Routledge.',
    )
    assert sim == 1.0


def test_title_similarity_word_overlap():
    sim = _title_similarity(
        'The Sickness Unto Death',
        'Kierkegaard, S. (1849). The Sickness Unto Death. Princeton University Press.',
    )
    assert sim == 1.0


def test_title_similarity_partial():
    sim = _title_similarity(
        'Introduction to Metaphysics',
        'Heidegger, M. (2000). Intro to Metaphysics. Yale.',
    )
    # "introduction" won't match "intro" exactly, but "to" and "metaphysics" will
    assert 0.3 < sim < 1.0


def test_title_similarity_no_match():
    sim = _title_similarity(
        'Quantum Computing Basics',
        'Kierkegaard, S. (1849). The Sickness Unto Death.',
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
        score=90, title='The Sickness Unto Death',
        authors=[{'family': 'Kierkegaard', 'given': 'Søren'}],
        type_='book',
    )
    ref_text = 'Kierkegaard, S. (1849). The Sickness Unto Death. Princeton.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert sim >= 0.7
    assert details['matched_doi'] == '10.1234/test'
    assert details['author_match'] is True


def test_score_match_no_match_when_author_mismatch():
    """A high-similarity match with wrong author should be no_match."""
    result = _make_result(
        score=90, title='The Sickness Unto Death',
        authors=[{'family': 'ReviewerSmith', 'given': 'J.'}],
    )
    ref_text = 'Kierkegaard, S. (1849). The Sickness Unto Death. Princeton.'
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
    ref_text = 'Kierkegaard, S. (1849). The Sickness Unto Death.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH


def test_score_match_type_mismatch_book_vs_journal_article():
    """A book reference matched to a journal-article should be no_match."""
    result = _make_result(
        score=99, title='Tête-à-Tête: Simone de Beauvoir and Jean-Paul Sartre',
        authors=[{'family': 'Rowley', 'given': 'H.'}],
        type_='journal-article',
    )
    ref_text = 'Rowley, H. (2007). Tête-à-Tête. London: Vintage.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_reference_entry():
    """Encyclopedia entries about an author are not the cited work."""
    result = _make_result(
        score=60, title='Thich Nhat Hanh',
        authors=[],
        type_='reference-entry',
    )
    ref_text = 'Thich Nhat Hanh. (2006). Understanding Our Mind. Berkeley: Parallax Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_dataset():
    """APA PsycINFO records are metadata about a book, not the book itself."""
    result = _make_result(
        score=50, title='Mindfulness-Based Cognitive Therapy for Depression',
        authors=[{'family': 'Segal', 'given': 'Z.'}],
        type_='dataset',
    )
    ref_text = 'Segal, Z.V. et al. (2002). Mindfulness-Based Cognitive Therapy for Depression. Guilford Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_type_mismatch_standalone_book_vs_chapter():
    """A standalone book matched to a book-chapter from a different book."""
    result = _make_result(
        score=90, title='SIMONE DE BEAUVOIR AND JEAN-PAUL SARTRE',
        authors=[{'family': 'Rowley', 'given': 'H.'}],
        type_='book-chapter',
    )
    # No "In" pattern — this is a standalone book reference
    ref_text = 'Rowley, H. (2007). Tête-à-Tête: The lives and loves of Simone de Beauvoir and Jean-Paul Sartre. London: Vintage.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_reference_work_container_mismatch():
    """An entry in a dictionary/companion about the cited work is not the work."""
    result = _make_result(
        score=50, title='Notebooks for an Ethics',
        authors=[],
        container='The Sartre Dictionary',
        type_='other',
    )
    ref_text = 'Sartre, J.P. (1992). Notebooks for an Ethics. Trans. Pellauer, D. London: University of Chicago Press.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_no_type_mismatch_chapter_in_book():
    """A chapter reference with 'In' pattern matched to book-chapter is fine."""
    result = _make_result(
        score=60, title='Letter on Humanism',
        authors=[{'family': 'Heidegger', 'given': 'M.'}],
        type_='book-chapter',
    )
    ref_text = 'Heidegger, M. (1998). Letter on Humanism. In Heidegger, M. Pathmarks. Cambridge UP.'
    tier, sim, details = score_match(result, ref_text)
    assert details['type_mismatch'] is False


def test_score_match_type_mismatch_journal_ref_vs_book_chapter():
    """A journal article ref matched to a book-chapter by the same author."""
    result = _make_result(
        score=48, title='Sartre, Alienation, and the Other',
        authors=[{'family': 'Rae', 'given': 'G.'}],
        type_='book-chapter',
    )
    ref_text = 'Rae, G. (2009). Sartre & the Other. Sartre Studies International, 15(2), 54-77.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


def test_score_match_no_type_mismatch_for_journal_ref():
    """A journal ref matched to journal-article should NOT be demoted."""
    result = _make_result(
        score=90, title='Anxiety and the Search for Meaning',
        authors=[{'family': 'Smith', 'given': 'J.'}],
        type_='journal-article',
    )
    ref_text = 'Smith, J. (2005). Anxiety and the search for meaning. Journal of Existential Analysis, 16(2), 45-67.'
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert details['type_mismatch'] is False


def test_score_match_self_citation_boost():
    """Self-citation to our journal should be boosted when ref names our journal."""
    result = _make_result(
        doi=f'{P}/ea.15.2.03',
        score=10,  # Below all normal thresholds (MIN_SCORE_EXACT_TITLE=20)
        title='Anxiety and Authenticity',
        authors=[{'family': 'Adams', 'given': 'M.'}],
        container=JOURNAL_TITLE,
        type_='journal-article',
    )
    ref_text = ('Adams, M. (2004). Anxiety and Authenticity. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_MATCHED
    assert details.get('self_citation_boost') is True


def test_score_match_no_false_self_citation_boost():
    """External journal result should NOT get boost even if ref cites our journal."""
    result = _make_result(
        doi='10.1080/external',
        score=45,
        title='Anxiety and Authenticity',
        authors=[{'family': 'Adams', 'given': 'M.'}],
        container='British Journal of Psychotherapy',
        type_='journal-article',
    )
    ref_text = ('Adams, M. (2004). Anxiety and Authenticity. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert details.get('self_citation_boost') is not True


def test_score_match_self_citation_still_needs_author():
    """Self-citation boost should not override author mismatch."""
    result = _make_result(
        doi=f'{P}/ea.15.2.03',
        score=25,
        title='Anxiety and Authenticity',
        authors=[{'family': 'WrongAuthor', 'given': 'X.'}],
        container=JOURNAL_TITLE,
        type_='journal-article',
    )
    ref_text = ('Adams, M. (2004). Anxiety and Authenticity. '
                f'{JOURNAL_TITLE}, 15(2), 30-45.')
    tier, sim, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH


# ---------- score_match: a cited book matched to a review of it ----------
# Audit of 11 Nov 2026: the matcher linked books to journal reviews of them.
# Each row is a real reference and the Crossref record it was matched to.

_REVIEWS_OF_CITED_BOOKS = [
    # Olafson's review in The Philosophical Review; JSTOR lists the reviewer
    # first and Sartre after, and "Philosophical Library" is no publisher
    # keyword, so nothing flagged the reference as a book.
    ('Sartre, J.-P. (1958). Being and Nothingness. New York: Philosophical Library.',
     _make_result(doi='10.2307/2182625', score=49.7, title='Being and Nothingness.',
                  container='The Philosophical Review',
                  authors=[{'family': 'Olafson', 'given': 'Frederick A.'},
                           {'family': 'Sartre', 'given': 'Jean-Paul'},
                           {'family': 'Barnes', 'given': 'Hazel E.'}])),
    ('Szasz, Thomas S. (1961) The Myth of Mental Illness: Foundations of a Theory '
     'of Personal Conduct. New York: Paul B. Hoeber.',
     _make_result(doi='10.2307/2218648', score=60,
                  title='The Myth of Mental Illness: Foundations of a Theory of Personal Conduct.',
                  container='The Philosophical Quarterly',
                  authors=[{'family': 'Uytman', 'given': 'J. D.'},
                           {'family': 'Szasz', 'given': 'Thomas S.'}])),
    # No authors on the record: only the journal rule can catch it.
    ('Laing, R.D. (1959). The Divided Self: An Existential Study in Sanity and '
     'Madness. London: Tavistock.',
     _make_result(doi='10.5694/j.1326-5377.1966.tb19657.x', score=60,
                  title='The Divided Self: An Existential Study in Sanity and Madness',
                  container='Medical Journal of Australia')),
    ('Laing, R.D., Phillipson, H., & Lee, A.R. (1966). Interpersonal Perception: '
     'A Theory and a Method of Research. London: Tavistock Publications.',
     _make_result(doi='10.2307/588644', score=60,
                  title='Interpersonal Perception: A Theory and a Method of Research',
                  container='The British Journal of Sociology',
                  authors=[{'family': 'King', 'given': 'Pearl'},
                           {'family': 'Laing', 'given': 'R. D.'},
                           {'family': 'Phillipson', 'given': 'H.'},
                           {'family': 'Lee', 'given': 'A. R.'}])),
    ('Spindler, E. (2001). The Mirror and the Hammer: Challenges to Therapeutic '
     'Orthodoxy. London: Continuum.',
     _make_result(doi='10.1136/bmj.322.7283.0/a', score=60,
                  title='Challenges to orthodoxy?', container='BMJ')),
]


@pytest.mark.parametrize('ref_text, result', _REVIEWS_OF_CITED_BOOKS,
                         ids=[r.get('DOI') for _, r in _REVIEWS_OF_CITED_BOOKS])
def test_score_match_rejects_review_of_cited_book(ref_text, result):
    tier, _, details = score_match(result, ref_text)
    assert tier == TIER_NO_MATCH
    assert details['type_mismatch'] is True


# Correct journal-article matches from the same audit (verdict OK).
_JOURNAL_ARTICLES = [
    ('Shah, P., Hall, R., Catmur, C. & Bird, G. (2016). Alexithymia, not autism, is '
     'associated with impaired interoception. Cortex. 81, 215-220.',
     _make_result(doi='10.1016/j.cortex.2016.03.021',
                  title='Alexithymia, not autism, is associated with impaired interoception',
                  container='Cortex',
                  authors=[{'family': 'Shah', 'given': 'Punit'},
                           {'family': 'Hall', 'given': 'Richard'}])),
    ('Birren, J. (1968). Psychological aspects of aging: intellectual functioning. '
     'Gerontologist, 8, 16-19.',
     _make_result(doi='10.1093/geront/8.1_part_2.16',
                  title='Psychological Aspects of Aging: Intellectual Functioning',
                  container='The Gerontologist',
                  authors=[{'family': 'Birren', 'given': 'J. E.'}])),
    ("Ramseyer Winter, V., Kennedy, A. & O'Neill, E. (2017). Adolescent tobacco and "
     'alcohol use: The influence of body image. Journal of Child & Adolescent '
     'Substance Abuse. 26 (3): 219.',
     _make_result(doi='10.1080/1067828X.2017.1279992',
                  title='Adolescent Tobacco and Alcohol Use: The Influence of Body Image',
                  container='Journal of Child &amp; Adolescent Substance Abuse',
                  authors=[{'family': 'Ramseyer Winter', 'given': 'Virginia'},
                           {'family': 'Kennedy', 'given': 'Andrea K.'}])),
    ('Silverman, H.J. (1979). Biographical situations, cognitive structures and human '
     'development: Confronting Sartre and Piaget. Journal of Phenomenological '
     'Psychology 10.2:119-137.',
     _make_result(doi='10.1163/156916279x00095',
                  title='Biographical Situations, Cognitive Structures and Human '
                        'Development: Confronting Sartre and Piaget',
                  container='Journal of Phenomenological Psychology',
                  authors=[{'family': 'Silverman', 'given': 'Hugh J.'}])),
    # Our own journal, cited by its short name and volume.issue only.
    ('Adams, M. (2001). Practising phenomenology: Some reflections and '
     f'considerations. {JOURNAL_TITLE}, 12.1.',
     _make_result(doi=f'{P}/abcd1234',
                  title='Practising phenomenology: Some reflections and considerations',
                  container=f'{JOURNAL_TITLE}: Journal of the {PUBLISHER}',
                  authors=[{'family': 'Adams', 'given': 'Martin'}])),
    # Crossref lists the authors in another order; the reference names the
    # journal, so author order is not held against it.
    ('Mahini, F. & Yahyaei, D. (2017). The influence of existentialism on teaching '
     'methods. International Journal of Learning and Teaching. 9 (3): 354-363.',
     _make_result(doi='10.18844/ijlt.v9i3.600',
                  title='The influence of existentialism on teaching methods',
                  container='International Journal of Learning and Teaching',
                  authors=[{'family': 'Yahyaei', 'given': 'D.'},
                           {'family': 'Mahini', 'given': 'F.'}])),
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
    assert rebuilt['author'][0]['family'] == 'Olafson'
    assert rebuilt['container-title'] == ['The Philosophical Review']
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
    ('Smith (2020). Title. Journal, 49: 9-21. doi: 10.1037/pro0000152.',
     '10.1037/pro0000152',
     'Smith (2020). Title. Journal, 49: 9-21.'),
    # doi: prefix no space
    ('Smith (2020). Title. 18(4), 189-194. doi:10.1111/j.1467-8721',
     '10.1111/j.1467-8721',
     'Smith (2020). Title. 18(4), 189-194.'),
    # DOI: https://doi.org/ prefix
    ('Smith (2020). Title. 49: 9-21. DOI: https://doi.org/10.1037/pro0000152',
     '10.1037/pro0000152',
     'Smith (2020). Title. 49: 9-21.'),
    # With [Accessed...] after DOI
    ('Smith (2020). Title. 49: 9-21. 10.1037/pro0000152. [Accessed on 30th November 2025.]',
     '10.1037/pro0000152',
     'Smith (2020). Title. 49: 9-21.'),
    # DOI not in text — no change
    ('Smith (2020). Title. London: Publisher.',
     '10.1234/test',
     'Smith (2020). Title. London: Publisher.'),
    # Bare DOI at end
    ('Smith (2020). Title. Journal, 1(4), 251-264. 10.1002/bs.123',
     '10.1002/bs.123',
     'Smith (2020). Title. Journal, 1(4), 251-264.'),
    # A DOI inside another address stays: cutting it left "doi/abs/." behind
    ('Smith (2020). Title. Retrieved from http://www.tandfonline.com/doi/abs/10.1080/1234',
     '10.1080/1234',
     'Smith (2020). Title. Retrieved from http://www.tandfonline.com/doi/abs/10.1080/1234'),
    # ...but a doi.org address is the DOI written out, and goes
    ('Smith (2020). Title. 49: 9-21. https://doi.org/10.1037/pro0000152',
     '10.1037/pro0000152',
     'Smith (2020). Title. 49: 9-21.'),
])
def test_strip_doi_from_text(text, doi, expected):
    from lib.crossref import strip_doi_from_text
    assert strip_doi_from_text(text, doi) == expected


@pytest.mark.parametrize('doi, expected', [
    (f'{P}/cjf3pr23{P}', f'{P}/cjf3pr23'),
    (f'{P}/c8ecrh72LINKS', f'{P}/c8ecrh72'),
    (f'{P}/c8ecrh72', None),      # already correct — nothing to suggest
    ('10.1234/notours', None),        # not our prefix
])
def test_suggest_own_doi(doi, expected):
    from lib.crossref import suggest_own_doi
    assert suggest_own_doi(doi) == expected
