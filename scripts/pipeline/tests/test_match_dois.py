"""pipe4b: cached matches are scored again under the current rules."""

from html_pipeline.pipe4b_match_dois import process_article
from lib.crossref import TIER_MATCHED, TIER_NO_MATCH

SARTRE = ('Sartre, J.-P. (1958). Being and Nothingness. New York: '
          'Philosophical Library.')
SILVERN = ('Silvern, L.E. (1990). A hermeneutic account of clinical psychology: '
           'Strengths and limits. Philosophical Psychology, 3(1), 5-23.')


def _jats(tmp_path):
    path = tmp_path / 'article.jats.xml'
    path.write_text(
        '<article><back><ref-list>'
        f'<ref id="ref1"><mixed-citation>{SARTRE}</mixed-citation></ref>'
        f'<ref id="ref2"><mixed-citation>{SILVERN}</mixed-citation></ref>'
        '</ref-list></back></article>')
    return path


def _cached(text, doi, title, container, authors, score):
    return {'ref_id': 'old', 'text': text, 'tier': TIER_MATCHED,
            'matched_doi': doi, 'crossref_score': score,
            'crossref_title': title, 'crossref_container': container,
            'crossref_authors': authors, 'crossref_type': 'journal-article'}


def test_cached_review_of_a_cited_book_is_dropped(tmp_path):
    existing = {'articles': {'a': {'refs': [
        # Matched before the journal and first-author rules: Olafson's review.
        _cached(SARTRE, '10.2307/2182625', 'Being and Nothingness.',
                'The Philosophical Review',
                'Olafson, Frederick A.; Sartre, Jean-Paul; Barnes, Hazel E.', 49.7),
        _cached(SILVERN, '10.1080/09515089008572987',
                'A hermeneutic account of clinical psychology: Strengths and limits',
                'Philosophical Psychology', 'Silvern, Louise E.', 80),
    ]}}}
    results = process_article(_jats(tmp_path), 'test@example.org', 'a',
                              existing_matches=existing)
    by_id = {r['ref_id']: r for r in results}
    assert by_id['ref1']['tier'] == TIER_NO_MATCH
    assert by_id['ref1']['type_mismatch'] is True
    assert by_id['ref2']['tier'] == TIER_MATCHED
    assert by_id['ref2']['matched_doi'] == '10.1080/09515089008572987'
