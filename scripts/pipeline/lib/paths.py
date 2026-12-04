#!/usr/bin/env python3
"""Where an article's split PDF actually is.

toc.json records ``split_pdf`` as a path relative to the repository root --
``./backfill/private/output/37.2/01-editorial.pdf`` in every toc.json written
before this pipeline moved into Harbour. Storing it repo-relative rather than
absolute was itself a fix: absolute paths are how 36.1 got hollowed out on
2026-08-03, generated on one host and resolving on no other.

Moving the pipeline moved the repository root, so those stored paths no longer
resolve -- and every consumer of ``split_pdf`` treats a missing file as "nothing
to do" rather than as an error. pipe3 would skip reflow, pipe1d would skip the
article, postprocess would skip back-matter extraction, all silently, on a run
that otherwise looked complete.

The split PDF is always a sibling of the toc.json that describes it, so that is
what we resolve against; the stored path is used only for its filename. pipe2
already worked this way, which is why it was the one stage the move would not
have broken.

Both functions return a TREE path: where the PDF sits in the corpus, which
is what outputs are named after. After the PDFs left git the file may exist
only in the store, so a path counts as there when the corpus's manifest lists
it (`lib.corpus.pdf_known`), and a stage opens it through
`lib.corpus.locate_pdf`, which raises on a missing PDF rather than skipping it.
"""

import os

from lib.corpus import pdf_known


def article_pdf(toc_path, article):
    """Absolute path to an article's split PDF, or None if it has none.

    Returns the path whether or not the PDF is there -- open it with
    `lib.corpus.locate_pdf`, which raises when it is not.
    """
    stored = (article or {}).get('split_pdf') or ''
    if not stored:
        return None

    vol_dir = os.path.dirname(os.path.abspath(toc_path))
    sibling = os.path.join(vol_dir, os.path.basename(stored))
    if pdf_known(sibling):
        return sibling

    # Fall back to the stored path, so a toc.json that deliberately points
    # outside its own folder keeps working.
    literal = stored[2:] if stored.startswith('./') else stored
    return os.path.abspath(literal)


def issue_pdf(toc_path, toc, input_dir=None):
    """Absolute tree path to an issue's source PDF, or None. Open it with `locate_pdf`.

    ``source_pdf`` has the same problem as ``split_pdf`` -- it is recorded
    against the repository root that wrote it, so a toc.json written before the
    move points at ``./backfill/private/input/...``. Unlike the split PDFs the
    source is NOT a sibling of toc.json, so the fallback is the input directory,
    then the volume-numbered name.
    """
    stored = (toc or {}).get('source_pdf') or ''
    if input_dir is None:
        # The corpus root is an input, not a constant -- see lib/corpus.py.
        from lib.corpus import input_dir as corpus_input_dir
        input_dir = str(corpus_input_dir())

    candidates = []
    if stored:
        literal = stored[2:] if stored.startswith('./') else stored
        candidates.append(literal)
        candidates.append(os.path.join(input_dir, os.path.basename(stored)))

    vol = (toc or {}).get('volume')
    iss = (toc or {}).get('issue', (toc or {}).get('number'))
    if vol is not None:
        if iss:
            candidates.append(os.path.join(input_dir, f'{vol}.{iss}.pdf'))
        # Volumes 1-5 are single-issue and named by volume alone.
        candidates.append(os.path.join(input_dir, f'{vol}.pdf'))

    for c in candidates:
        if pdf_known(c):
            return os.path.abspath(c)
    return None

