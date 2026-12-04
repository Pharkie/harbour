"""The journal this pipeline typesets and its publisher, by name.

One place for the names the stages print (JATS publisher) and recognise (the
running heads a galley carries), so another journal changes this file and
nothing in the stages. These are the example values that ship with Harbour.
"""

JOURNAL_TITLE = "Journal of Example Studies"
PUBLISHER = "Example Society"

#: The DOI prefix the journal's own articles are registered under, without the
#: trailing slash (the stages recognise a reference to the journal's own work,
#: and a run-on DOI under it, by this).
DOI_PREFIX = "10.5555"

#: Where the corpus's PDF store is when `$SEA_JOURNAL_PDFS` is not set, as
#: path parts under the home directory (lib/corpus.py).
DEFAULT_STORE_DIR = ("journal-pdfs",)
