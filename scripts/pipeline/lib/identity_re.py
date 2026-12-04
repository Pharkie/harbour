"""Regular-expression pieces built from the journal's identity.

`lib/journal_identity.py` names the journal, its publisher and its DOI prefix;
the stages that recognise them in text (running heads, a reference to the
journal's own work, a run-on DOI) build their patterns from here, so another
journal changes that one file and nothing in the stages.
"""

import re

from lib.journal_identity import DOI_PREFIX, JOURNAL_TITLE, PUBLISHER


def words_re(text):
    """`text` as a pattern: each word escaped, any run of whitespace between."""
    return r'\s+'.join(re.escape(w) for w in text.split())


#: The journal's title and its publisher's name as patterns.
TITLE_RE = words_re(JOURNAL_TITLE)
PUBLISHER_RE = words_re(PUBLISHER)
#: The journal's DOI prefix as a pattern, dot escaped.
DOI_PREFIX_RE = re.escape(DOI_PREFIX)
