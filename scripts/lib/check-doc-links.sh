#!/bin/bash
# Check for broken internal links in markdown documentation.
#
# The check itself is `check-doc-links.ts`; this is the shim that the bash
# pre-commit hook sources. That file's header explains why it is not bash, and
# why it walks the whole repo instead of only the staged files.
#
# 🛑 KNOWN GAP, inherited rather than introduced: only `.md` link targets are
# checked. A link to a `.ts`, `.sh` or `.yml` path is skipped entirely, so
# code-file links go unverified. Widening it is a real change of behaviour and belongs in its own
# commit, with whatever it turns up fixed alongside.

source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# Locate bun. A git hook does not always inherit an interactive shell's PATH —
# committing from an IDE or a GUI client can hand it a bare `/usr/bin:/bin`, and
# `bun` lives under $HOME by default — so fall back to the usual install sites
# before giving up.
_find_bun() {
    if command -v bun &>/dev/null; then
        command -v bun
        return 0
    fi
    local candidate
    for candidate in "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
        if [[ -x "$candidate" ]]; then
            echo "$candidate"
            return 0
        fi
    done
    return 1
}

check_doc_links() {
    local repo_root bun_bin
    repo_root=$(get_repo_root)

    if ! bun_bin=$(_find_bun); then
        # Skip rather than fall back to a slow reimplementation. Bun is required
        # for the rest of this repo (`bun run db:worktree` is step one of a fresh
        # checkout), and `.github/workflows/ci.yml` runs this same check on every
        # PR, so a missing local bun costs coverage on one commit, not on main.
        echo "    WARNING: bun not found — doc-link check skipped (CI still runs it)"
        return 0
    fi

    "$bun_bin" "$repo_root/scripts/lib/check-doc-links.ts"
}
