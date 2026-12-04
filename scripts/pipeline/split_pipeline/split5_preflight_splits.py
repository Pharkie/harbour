#!/usr/bin/env python3
"""
Preflight check: verify article titles appear on page 1 of split PDFs.

Iterates all toc.json files and checks every article (including book reviews).
Reports any where the title is not found on the first page — possible bad split.

Title matching (see split.py title_in_split_pdf):
- Strips toc.json prefixes not in PDF: "Book Review:", "Obituary:", "Poem:", etc.
- Strips chained prefixes: "Obituary: Professor X" -> "X"
- Strips trailing parentheticals: "(second review)", "(with author response)"
- Exact substring match OR 80% word overlap (handles PDF line-break word fusion)
- Fallback for letters/editorials: accepts section headings like "LETTERS TO THE
  EDITORS" on page 1 when the toc.json title is descriptive, not literal

As of 2026-03-28: 1403/1403 pass. 1402 by title match, 1 by fallback
(11.2 #17 Letter to the Editors — manually verified correct).

Usage:
    python backfill/preflight_splits.py                    # all issues
    python backfill/preflight_splits.py --issue 36.2       # single issue
"""

import argparse
import glob
import json
import os
import sys

PIPELINE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PIPELINE_DIR)
from split_pipeline.split2_split_pdf import title_in_split_pdf
from lib.paths import article_pdf
# The corpus root is an input, not a constant -- see lib/corpus.py.
from lib.corpus import output_dir  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description='Check split PDFs for title on first page')
    parser.add_argument('--issue', help='Single issue (e.g. 36.2)')
    args = parser.parse_args()

    total = 0
    ok = 0
    warnings = []

    for toc_path in sorted(glob.glob(os.path.join(str(output_dir()), '*/toc.json'))):
        vol_dir = os.path.dirname(toc_path)
        vol_iss = os.path.basename(vol_dir)

        if args.issue and vol_iss != args.issue:
            continue

        with open(toc_path) as f:
            toc = json.load(f)

        for idx, art in enumerate(toc.get('articles', [])):
            pdf_path = article_pdf(toc_path, art)
            if not pdf_path or not os.path.exists(pdf_path):
                continue

            title = art.get('title', '')
            total += 1

            if title_in_split_pdf(pdf_path, title):
                ok += 1
            else:
                section = art.get('section', '')
                warnings.append({
                    'issue': vol_iss,
                    'seq': idx + 1,
                    'title': title,
                    'section': section,
                    'pdf': os.path.basename(sp),
                })

    print(f'Checked: {total} split PDFs')
    print(f'  OK:       {ok}')
    print(f'  Warnings: {len(warnings)}')

    if warnings:
        print(f'\nArticles where title NOT found on page 1:')
        for w in warnings:
            print(f"  {w['issue']} #{w['seq']:02d} [{w['section']}] {w['title'][:60]}")
            print(f"    PDF: {w['pdf']}")

    return 0 if not warnings else 1


if __name__ == '__main__':
    sys.exit(main())
