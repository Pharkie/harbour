#!/usr/bin/env python3
"""Issue-level vocabulary shared across the pipeline: the Society's sections,
and the two parsers that turn toc.json's human-written fields into structured
data.

These three lived in pipe6_ojs_xml.py, the OJS Native XML generator, because
that is where they were first needed. pipe3_generate_jats.py imported them from
there, which meant the JATS step -- ordinary file-in, file-out Python that never
needed an OJS server -- could not be separated from the OJS module. Harbour
publishes issues through scripts/ops/import-issue.ts now, so pipe6 is dead code;
this module is what pipe3 imports instead.

`access_status` follows OJS's spelling ('1' open, '0' subscription) because that
is what the values have always been and the printed record of which sections are
free is worth more than a tidier encoding. Harbour applies the same convention
in its own vocabulary -- see docs/journal-publishing.md.
"""

import re
from datetime import datetime


# Section config: ref, title, abbreviation, access_status, seq
SECTIONS = {
    'Editorial': {
        'ref': 'ED', 'title': 'Editorial', 'abbrev': 'ED',
        'access_status': '1',  # open (free)
        'seq': 0,
        'abstracts_not_required': '1',
        'meta_reviewed': '0',
    },
    'Articles': {
        'ref': 'ART', 'title': 'Articles', 'abbrev': 'ART',
        'access_status': '0',  # subscription (paywalled)
        'seq': 1,
        'abstracts_not_required': '0',
        'meta_reviewed': '1',
    },
    'Book Review Editorial': {
        'ref': 'bookeditorial', 'title': 'Book Review Editorial', 'abbrev': 'bookeditorial',
        'access_status': '1',  # open (free)
        'seq': 2,
        'abstracts_not_required': '1',
        'meta_reviewed': '0',
    },
    'Book Reviews': {
        'ref': 'BR', 'title': 'Book Reviews', 'abbrev': 'BR',
        'access_status': '1',  # open (free) — book reviews are not paywalled
        'seq': 3,
        'abstracts_not_required': '1',
        'meta_reviewed': '0',
    },
}


# Month name to number
MONTH_MAP = {
    'January': '01', 'February': '02', 'March': '03', 'April': '04',
    'May': '05', 'June': '06', 'July': '07', 'August': '08',
    'September': '09', 'October': '10', 'November': '11', 'December': '12',
}


def parse_date(date_str):
    """Convert 'January 2026' to '2026-01-01', or '1991' to '1991-07-01'."""
    if not date_str:
        return datetime.now().strftime('%Y-%m-%d')
    parts = date_str.split()
    if len(parts) == 2:
        month = MONTH_MAP.get(parts[0], '01')
        year = parts[1]
        return f'{year}-{month}-01'
    if len(parts) == 1 and parts[0].isdigit():
        # Year-only date — use mid-year as default
        return f'{parts[0]}-07-01'
    return datetime.now().strftime('%Y-%m-%d')


def split_author_name(full_name):
    """Split 'Kim Loliya' into ('Kim', 'Loliya').

    Handles:
    - 'Edda van Doorne' -> ('Emmy', 'van Doorne')
    - 'Sheba Boakye-Duah & Neresia Osbourne' -> [('Sheba', 'Boakye-Duah'), ('Neresia', 'Osbourne')]
    - 'Michael R. Montgomery & Noah Cebuliak' -> [('Michael R.', 'Montgomery'), ('Noah', 'Cebuliak')]
    """
    if not full_name:
        return [('', '')]

    # Normalize separators: commas, " and ", " & " all become "&"
    # Handle trailing period (e.g., "Alice Smith and Bob Jones.")
    normalized = full_name.rstrip('. ')
    # Replace ", and " / " and " with "&" (order matters: longest first)
    normalized = re.sub(r',\s+and\s+', ' & ', normalized, flags=re.IGNORECASE)
    normalized = re.sub(r'\s+and\s+', ' & ', normalized, flags=re.IGNORECASE)
    # Replace remaining commas (between authors) with "&"
    normalized = re.sub(r',\s+', ' & ', normalized)

    # Split on & for multiple authors
    parts = [a.strip() for a in normalized.split('&')]
    authors = []

    for name in parts:
        if not name:
            continue
        words = name.split()
        if len(words) == 1:
            authors.append(('', words[0]))
        elif len(words) == 2:
            authors.append((words[0], words[1]))
        else:
            # Check for particles: van, de, du, von, etc.
            particles = {'van', 'de', 'du', 'von', 'di', 'la', 'le', 'el'}
            # Find where family name starts
            family_start = len(words) - 1
            for i in range(1, len(words)):
                if words[i].lower() in particles:
                    family_start = i
                    break
                # If it's the last word and previous weren't particles
                if i == len(words) - 1:
                    family_start = i
            given = ' '.join(words[:family_start])
            family = ' '.join(words[family_start:])
            authors.append((given, family))

    return authors if authors else [('', '')]
