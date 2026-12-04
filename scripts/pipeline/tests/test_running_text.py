"""RUNNING_TEXT_RE strips a running head even when the extraction wrapped or
misread it, so it keys on the publisher's first word, not its whole name."""
import pytest

from lib.journal_identity import JOURNAL_TITLE, PUBLISHER
from lib.pdf_utils import RUNNING_TEXT_RE

_first = PUBLISHER.split()[0]


@pytest.mark.parametrize('line', [
    f'JOURNAL OF THE {_first.upper()} FOR',
    f'Journal of the {_first} for',
    f'Journal of the {_first} far Exist',
    f'Journal of the {PUBLISHER[:-1]}',
    f'{JOURNAL_TITLE} 37.1',
    '42',
])
def test_running_text_is_stripped(line):
    assert RUNNING_TEXT_RE.match(line)


def test_body_text_is_kept():
    assert not RUNNING_TEXT_RE.match('The journal of the week was quiet.')
