"""pipe4b: cached matches are scored again under the current rules."""

from html_pipeline.pipe4b_match_dois import process_article
from lib.crossref import TIER_MATCHED, TIER_NO_MATCH

MORVANE = ('Morvane, J.-P. (1958). Tides and Stillness. New York: '
           'Philosophic Library.')
SALLIS = ('Sallis, L.E. (1990). A patient account of pilotage practice: '
          'Strengths and limits. Coastal Psychology, 3(1), 5-23.')


def _jats(tmp_path):
    path = tmp_path / 'article.jats.xml'
    path.write_text(
        '<article><back><ref-list>'
        f'<ref id="ref1"><mixed-citation>{MORVANE}</mixed-citation></ref>'
        f'<ref id="ref2"><mixed-citation>{SALLIS}</mixed-citation></ref>'
        '</ref-list></back></article>')
    return path


def _cached(text, doi, title, container, authors, score):
    return {'ref_id': 'old', 'text': text, 'tier': TIER_MATCHED,
            'matched_doi': doi, 'crossref_score': score,
            'crossref_title': title, 'crossref_container': container,
            'crossref_authors': authors, 'crossref_type': 'journal-article'}


def test_cached_review_of_a_cited_book_is_dropped(tmp_path):
    existing = {'articles': {'a': {'refs': [
        # Matched before the journal and first-author rules: a review.
        _cached(MORVANE, '10.5555/review.1', 'Tides and Stillness.',
                'The Philosophic Review',
                'Orlebar, Frederick A.; Morvane, Jean-Paul; Tamsett, Hazel E.', 49.7),
        _cached(SALLIS, '10.5555/09515089008572987',
                'A patient account of pilotage practice: Strengths and limits',
                'Coastal Psychology', 'Sallis, Louise E.', 80),
    ]}}}
    results = process_article(_jats(tmp_path), 'test@example.org', 'a',
                              existing_matches=existing)
    by_id = {r['ref_id']: r for r in results}
    assert by_id['ref1']['tier'] == TIER_NO_MATCH
    assert by_id['ref1']['type_mismatch'] is True
    assert by_id['ref2']['tier'] == TIER_MATCHED
    assert by_id['ref2']['matched_doi'] == '10.5555/09515089008572987'
