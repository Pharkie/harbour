"""Tests for scripts/pipeline/verify_split.py — title-to-PDF verification."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from split_pipeline.split3_verify import extract_title_words, verify_title_in_pdf


class TestExtractTitleWords:
    def test_simple_title(self):
        words = extract_title_words('Lanterns for the Regatta')
        assert 'lanterns' in words
        assert 'regatta' in words
        assert 'the' not in words
        assert 'for' not in words

    def test_strips_book_review_prefix(self):
        words = extract_title_words("Book Review: Love's Labour")
        assert 'book' not in words
        assert 'review' not in words
        assert "love" in words
        assert 'labour' in words

    def test_strips_obituary_prefix(self):
        words = extract_title_words('Obituary: Andrea Sandalwood (1950-2025)')
        assert 'obituary' not in words
        assert 'andrea' in words
        assert 'sandalwood' in words

    def test_editorial_has_no_words(self):
        words = extract_title_words('Editorial')
        # 'editorial' is a stop word, so nothing left
        assert words == []

    def test_book_reviews_has_no_words(self):
        words = extract_title_words('Book Reviews')
        assert words == []

    def test_filters_short_words(self):
        words = extract_title_words('On Lying: A Look at Truth')
        assert 'lying' in words
        assert 'look' in words
        assert 'truth' in words
        # 'on' and 'at' are stop words, 'a' is too short
        assert 'on' not in words

    def test_subtitle_included(self):
        words = extract_title_words(
            'The Geometry of Coastal Rowing: Towards an inclusive practice'
        )
        assert 'geometry' in words
        assert 'coastal' in words
        assert 'rowing' in words
        assert 'towards' in words
        assert 'inclusive' in words
        assert 'practice' in words

    def test_handles_special_characters(self):
        words = extract_title_words("Sabine du Pont and the Craft of Boatbuilding")
        assert 'sabine' in words
        assert 'pont' in words
        assert 'craft' in words
        assert 'boatbuilding' in words

    def test_empty_title(self):
        assert extract_title_words('') == []

    def test_only_stop_words(self):
        assert extract_title_words('The And Of In') == []
