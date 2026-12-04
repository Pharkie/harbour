"""The pipeline's library.

`journal_identity.py` is an installation's own file (the journal's title,
publisher and DOI prefix). The public tree ships only
`journal_identity.example.py`; when the real one is absent, `lib.journal_identity`
is the example module.
"""

import importlib.util
import sys
from pathlib import Path

_here = Path(__file__).parent
if not (_here / "journal_identity.py").exists() and "lib.journal_identity" not in sys.modules:
    _spec = importlib.util.spec_from_file_location("lib.journal_identity", _here / "journal_identity.example.py")
    if _spec is not None and _spec.loader is not None:
        _module = importlib.util.module_from_spec(_spec)
        sys.modules["lib.journal_identity"] = _module
        _spec.loader.exec_module(_module)
