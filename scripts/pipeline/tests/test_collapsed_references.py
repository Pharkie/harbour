"""A reference list set as one paragraph must split; prose that isn't must not.

Some authors set their references as a single paragraph with <br> between
entries. Those breaks arrive here as newlines inside one item, so the whole list
became a single citation: one article had all 18 references as one, another all
25, and a third had 34 split across three lumps. Live OJS had them correctly
separated throughout, so the issues could not be reimported without destroying 71
citations between them.

The split has to be conditional. One issue carries a letter's address block and a
block quotation under the same heading, and splitting those would invent
citations that do not exist.
"""

import pytest

from html_pipeline.pipe4_extract_citations import split_collapsed_references

# Invented entries with the shape of a real list: no brackets, the year anywhere.
TIDE_LIST = "\n".join([
    "Lorimer, D. M. The Keel's Memory of Water Routledge Kegan and Paul 1985",
    "Gantlet, E. Soundings 1978 Bantam Books",
    "Hartnoll, M. Tides and Clocks (tr. Macklin J and Rowntree E.) 1962 London SCM",
    "Morvane-Poole, M. The Practice of Pilotage (tr. Smale C.) 1962 Routledge Kegan and Paul",
    "Hurrell, E. Harbour Inquiries (tr Findon J.) 1970 NY Humanities Press",
    "Stroud, D. The Working Life of the Lighthouse 1985 Basic Books Inc",
])

# The addressee block of a letter, which sits under the same trailing heading; the
# names and the address are made up.
LETTER_ADDRESS = "\n".join([
    "Messrs Sabine du Pont & Jon Heaney",
    "Editors",
    "Journal of the Example Society",
    "BM Example",
    "London EC1A 1BB",
])


def test_a_collapsed_reference_list_splits_into_its_entries():
    assert split_collapsed_references(TIDE_LIST) == TIDE_LIST.split("\n")


def test_a_letters_address_block_is_left_alone():
    assert split_collapsed_references(LETTER_ADDRESS) == [LETTER_ADDRESS]


def test_a_single_reference_is_unchanged():
    one = "Buckler, M. (1937). Me and Tide. Clark, Edinburgh."
    assert split_collapsed_references(one) == [one]


def test_blank_lines_do_not_become_entries():
    out = split_collapsed_references(TIDE_LIST.replace("\n", "\n\n"))
    assert out == TIDE_LIST.split("\n")
    assert all(line.strip() for line in out)


@pytest.mark.parametrize('text', ['', '   ', '\n\n'])
def test_empty_input_is_returned_untouched(text):
    assert split_collapsed_references(text) == [text]
