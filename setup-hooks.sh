#!/bin/bash
# Setup script for pre-commit hooks
# Run once after cloning: ./setup-hooks.sh
#
# 🛑 INSTALLS A DISPATCHER, NOT A SYMLINK, AND THAT IS THE WHOLE POINT.
#
# Git keeps ONE hooks directory for a repository and every linked worktree
# shares it — a worktree does not get its own. This script used to drop a
# symlink there pointing at `../../scripts/pre-commit`, which resolves inside
# the PRIMARY checkout. So every one of the nine parallel sessions ran the
# primary's copy of the hook, on the primary's branch, whatever their own tree
# said.
#
# That turned a hook edit into a machine-wide outage. On 2026-08-24 a session
# tightened a check in `scripts/`, saved it in the primary, and instantly
# blocked every other session's commits — over a change they had not made,
# could not see in their own tree, and could not fix without `--no-verify`. The
# remedy at the time was "merge origin/main", which is a fix for the symptom.
#
# The dispatcher asks git which checkout is being committed to and runs THAT
# checkout's `scripts/pre-commit`. A session on an older branch runs the older
# hook, which is correct: you are committing that tree, so it is that tree's
# rules that apply — and it picks up a tightened hook when it merges main, like
# every other change.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Setting up git hooks..."
echo ""

# The hooks directory git will actually run: `--git-path hooks` follows
# core.hooksPath when it is set, and in a linked worktree names the shared one
# (hooks live in the common directory). Installing anywhere else would leave
# the guard silently off.
HOOKS_DIR="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-path hooks 2>/dev/null)" || HOOKS_DIR=""
if [[ -z "$HOOKS_DIR" ]]; then
    echo "ERROR: Not a git repository. Run this from inside the repo."
    exit 1
fi
COMMON_HOOKS="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir)/hooks"
MARK="# Installed by setup-hooks.sh."
# A core.hooksPath directory may be shared with other repos: replace only
# hooks this script wrote, never someone else's.
if [[ "$HOOKS_DIR" != "$COMMON_HOOKS" ]]; then
    for h in pre-commit pre-push; do
        if [[ -e "$HOOKS_DIR/$h" ]] && ! grep -qF "$MARK" "$HOOKS_DIR/$h"; then
            echo "ERROR: core.hooksPath is $HOOKS_DIR, whose $h is not this repo's dispatcher; unset core.hooksPath or remove that hook, then run this again." >&2
            exit 1
        fi
    done
fi

mkdir -p "$HOOKS_DIR"

if [[ -e "$HOOKS_DIR/pre-commit" || -L "$HOOKS_DIR/pre-commit" ]]; then
    rm "$HOOKS_DIR/pre-commit"
    echo "  Removed existing pre-commit hook"
fi

cat > "$HOOKS_DIR/pre-commit" <<'DISPATCH'
#!/bin/bash
# Installed by setup-hooks.sh. Do not edit — edit scripts/pre-commit instead.
#
# Runs the pre-commit hook belonging to the checkout being committed to, rather
# than the primary checkout's. Git shares one hooks directory across every
# linked worktree, so without this indirection all of them run one file and a
# hook edit in any session blocks commits in all the others.
set -e
ROOT="$(git rev-parse --show-toplevel)"
HOOK="$ROOT/scripts/pre-commit"
# A branch from before the hook existed commits normally rather than erroring.
# A checkout that pins a harbour/ submodule must have its hook: without it
# nothing would refuse a staged pin, so the commit is refused.
if [[ ! -x "$HOOK" ]]; then
    if git ls-files -s -- harbour | grep -q '^160000 '; then
        echo "pre-commit: $HOOK is missing or not executable in a checkout that pins harbour/, so the commit is refused. Restore it (git checkout origin/main -- scripts/pre-commit) and run ./setup-hooks.sh." >&2
        exit 1
    fi
    exit 0
fi
exec "$HOOK" "$@"
DISPATCH
chmod +x "$HOOKS_DIR/pre-commit"
echo "  Installed dispatcher: $HOOKS_DIR/pre-commit -> <this worktree>/scripts/pre-commit"

# The public backstop (docs/open-source-split.md, "Publishing"): on a machine
# that publishes, every pushed ref must peel to a commit and every push to
# anywhere but the private repo is refused unless `bun run public:publish`
# made it. A private checkout builds it here into ONE file under
# ~/.config/harbour/, so what runs never depends on the branch being pushed.
# The backstop, and the manifest and the encrypted denylist beside it, serve
# every checkout on this Mac: only a clone of the private repo installs them,
# from its origin/main, never from this branch, and never an older one (the
# MACHINE-WIDE FILES block below).
CFG="$HOME/.config/harbour"
if [[ -f "$SCRIPT_DIR/scripts/dev/public-backstop.ts" ]]; then
    if ! command -v bun >/dev/null 2>&1; then
        echo "ERROR: bun is not on PATH, so the public backstop cannot be built." >&2
        exit 1
    fi
    mkdir -p "$CFG"
    chmod 700 "$CFG"
    PUBLISH_LIB="$SCRIPT_DIR/scripts/lib/public-publish.ts"
    BACKSTOP_SRC="$SCRIPT_DIR/scripts/dev/public-backstop.ts"
    # MACHINE-WIDE FILES: the backstop, and the manifest and the denylist it
    # reads, serve every checkout on this Mac, so only a clone whose origin is
    # the private repo installs them, from its origin/main and only forwards.
    ORIGIN_URL="$(git -C "$SCRIPT_DIR" remote get-url origin 2>/dev/null || true)"
    if ! ORIGIN_URL="$ORIGIN_URL" PUBLISH_LIB="$PUBLISH_LIB" bun --no-env-file -e 'const { isPrivateRemote } = await import(process.env.PUBLISH_LIB); process.exit(isPrivateRemote(process.env.ORIGIN_URL ?? "") ? 0 : 1);'; then
        echo "  REFUSED: the public backstop, manifest and denylist in $CFG were not installed, because this clone's origin (${ORIGIN_URL:-none}) is not the private repo (PRIVATE_REMOTES in scripts/lib/public-publish.ts); run ./setup-hooks.sh in a clone of that repo." >&2
    else
        MAIN="$(git -C "$SCRIPT_DIR" rev-parse --verify -q 'origin/main^{commit}' || true)"
        # The backstop is bundled from origin/main's scripts/ (with those of the
        # harbour/ commit it pins, once it pins one), never from this branch,
        # and replaces the installed one only when its version is NEWER.
        # Where origin/main cannot build one, this checkout's is installed
        # only if none is there.
        BUILD="$(mktemp -d)"
        OLD="$( [[ -f "$CFG/pre-push-guard.js" ]] && bun "$CFG/pre-push-guard.js" --version 2>/dev/null || echo 0)"
        [[ "$OLD" =~ ^[0-9]+$ ]] || OLD=0
        PIN="$( [[ -n "$MAIN" ]] && git -C "$SCRIPT_DIR" ls-tree "$MAIN" harbour 2>/dev/null | awk '$2 == "commit" { print $3 }' || true)"
        mkdir "$BUILD/src"
        if [[ -n "$MAIN" ]] && git -C "$SCRIPT_DIR" archive -o "$BUILD/outer.tar" "$MAIN" scripts 2>/dev/null && tar -xf "$BUILD/outer.tar" -C "$BUILD/src" \
            && { [[ -z "$PIN" ]] || { git -C "$SCRIPT_DIR/harbour" archive -o "$BUILD/harbour.tar" "$PIN" scripts 2>/dev/null && tar -xf "$BUILD/harbour.tar" -C "$BUILD/src"; }; } \
            && [[ -f "$BUILD/src/scripts/dev/public-backstop.ts" ]] \
            && bun build "$BUILD/src/scripts/dev/public-backstop.ts" --target=bun --outfile "$BUILD/pre-push-guard.js" >/dev/null 2>&1 \
            && NEW="$(bun "$BUILD/pre-push-guard.js" --version 2>/dev/null)" && [[ "$NEW" =~ ^[0-9]+$ ]]; then
            if (( OLD >= NEW )); then
                echo "  Kept the installed public backstop v$OLD (origin/main builds v$NEW)"
            else
                cp "$BUILD/pre-push-guard.js" "$CFG/pre-push-guard.js.new" && mv "$CFG/pre-push-guard.js.new" "$CFG/pre-push-guard.js"
                echo "  Installed the public backstop v$NEW in $CFG from origin/main (${MAIN:0:9})"
            fi
        elif (( OLD > 0 )); then
            echo "  Kept the installed public backstop v$OLD: this clone's origin/main${MAIN:+ (${MAIN:0:9})} has no backstop that builds here, and this branch's is never installed over one; git fetch origin (and git submodule update --init harbour where it is pinned), then run this again."
        else
            bun build "$BACKSTOP_SRC" --target=bun --outfile "$BUILD/pre-push-guard.js" >/dev/null
            cp "$BUILD/pre-push-guard.js" "$CFG/pre-push-guard.js"
            echo "  Installed the public backstop v$(bun "$CFG/pre-push-guard.js" --version) in $CFG from this checkout (origin/main has none that builds here)"
        fi
        rm -rf "$BUILD"
        # The manifest and the denylist: the origin/main commit each came from
        # is kept beside it (<file>.commit), and a file is replaced only from a
        # descendant of that commit.
        for pair in "public-manifest.txt:public-manifest.txt" "private/public-denylist.txt:public-denylist.txt"; do
            from="${pair%%:*}"
            to="$CFG/${pair##*:}"
            if [[ -n "$MAIN" ]] && git -C "$SCRIPT_DIR" cat-file -e "$MAIN:$from" 2>/dev/null; then
                HAD="$( [[ -f "$to" && -f "$to.commit" ]] && head -n1 "$to.commit" || true)"
                [[ "$HAD" =~ ^[0-9a-f]{40,64}$ ]] || HAD=""
                if [[ -n "$HAD" && "$HAD" != "$MAIN" ]] && ! git -C "$SCRIPT_DIR" merge-base --is-ancestor "$HAD" "$MAIN" 2>/dev/null; then
                    echo "  Kept the installed $to (from ${HAD:0:9}): this clone's origin/main (${MAIN:0:9}) does not contain that commit, so it is not newer; git fetch origin, then run this again."
                else
                    git -C "$SCRIPT_DIR" show "$MAIN:$from" > "$to.new" && mv "$to.new" "$to"
                    echo "$MAIN" > "$to.commit"
                    echo "  Installed $to from origin/main (${MAIN:0:9})"
                fi
            elif [[ ! -f "$to" && -f "$SCRIPT_DIR/$from" ]]; then
                cp "$SCRIPT_DIR/$from" "$to"
                rm -f "$to.commit"
                echo "  Installed $to from this checkout (there is no origin/main)"
            fi
        done
    fi
fi

# The pre-push dispatcher: the backstop first, failing closed without it,
# then this checkout's report-only scripts/pre-push, then Git LFS's own
# pre-push, which this file replaces. git hands pre-push the refs on stdin
# once, so it is read here and handed to each. It is versioned like the
# backstop: an installed newer one is kept, and `bun run public:publish`
# refuses unless the hook git runs is DISPATCHER_VERSION
# (scripts/lib/public-publish.ts) or newer and runs the backstop. Keep the two
# numbers equal.
DISPATCHER_VERSION=1
DMARK="# harbour-pre-push-dispatcher v"
OLD_D=0
if [[ -f "$HOOKS_DIR/pre-push" ]]; then
    OLD_D="$(grep -m1 "^$DMARK" "$HOOKS_DIR/pre-push" | sed "s/^$DMARK//")"
    [[ "$OLD_D" =~ ^[0-9]+$ ]] || OLD_D=0
fi
if (( OLD_D > DISPATCHER_VERSION )); then
    echo "  Kept the installed pre-push dispatcher v$OLD_D (this branch writes v$DISPATCHER_VERSION)"
else
if [[ -e "$HOOKS_DIR/pre-push" || -L "$HOOKS_DIR/pre-push" ]]; then
    rm "$HOOKS_DIR/pre-push"
    echo "  Removed existing pre-push hook"
fi

{
cat <<'DISPATCH'
#!/bin/bash
# Installed by setup-hooks.sh. Do not edit — edit scripts/pre-push instead.
DISPATCH
echo "$DMARK$DISPATCHER_VERSION"
cat <<'DISPATCH'
ROOT="$(git rev-parse --show-toplevel)"
REFS="$(cat)"
[[ -n "$REFS" ]] && REFS="$REFS"$'\n'
if [[ ! -f "$HOME/.config/harbour/pre-push-guard.js" ]] || ! command -v bun >/dev/null 2>&1; then
    echo "public backstop: $HOME/.config/harbour/pre-push-guard.js or bun is missing, so the push is refused; run ./setup-hooks.sh." >&2
    exit 1
fi
printf '%s' "$REFS" | GIT_NO_REPLACE_OBJECTS=1 bun "$HOME/.config/harbour/pre-push-guard.js" "$@" || exit 1
HOOK="$ROOT/scripts/pre-push"
[[ -x "$HOOK" ]] && { printf '%s' "$REFS" | "$HOOK" "$@" || true; }
command -v git-lfs >/dev/null 2>&1 || { printf >&2 "\n%s\n\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path."; exit 2; }
printf '%s' "$REFS" | git lfs pre-push "$@"
DISPATCH
} > "$HOOKS_DIR/pre-push"
chmod +x "$HOOKS_DIR/pre-push"
echo "  Installed dispatcher v$DISPATCHER_VERSION: $HOOKS_DIR/pre-push -> the public backstop, then <this worktree>/scripts/pre-push, then git lfs pre-push"
fi

# harbour/ (phase 9) has its own hooks directory, which the dispatcher above
# never covers: its pre-push becomes the backstop, and its commits name no one
# (scripts/lib/harbour-submodule.ts, prepareHarbour). A pool claim does the same.
if [[ -e "$SCRIPT_DIR/harbour/.git" ]]; then
    HARBOUR_ROOT="$SCRIPT_DIR" bun --no-env-file -e 'const { prepareHarbour } = await import(`${process.env.HARBOUR_ROOT}/scripts/lib/harbour-submodule.ts`); prepareHarbour(process.env.HARBOUR_ROOT);'
    echo "  Prepared harbour/: the public backstop as its pre-push, commits as Harbour"
fi

# Ensure scripts are executable
chmod +x "$SCRIPT_DIR/scripts/pre-commit"
chmod +x "$SCRIPT_DIR/scripts/pre-push"
chmod +x "$SCRIPT_DIR/scripts/lib/"*.sh
echo "  Made scripts executable"

# What git will run must be a dispatcher this version or newer that runs the
# backstop (core.hooksPath set per worktree, or changed meanwhile, would point
# elsewhere). `bun run public:publish` makes the same check.
RUNS="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-path hooks)/pre-push"
RUNS_D="$(grep -m1 "^$DMARK" "$RUNS" 2>/dev/null | sed "s/^$DMARK//")"
if [[ ! -x "$RUNS" ]] || ! [[ "$RUNS_D" =~ ^[0-9]+$ ]] || (( RUNS_D < DISPATCHER_VERSION )) \
    || ! grep -v '^[[:space:]]*#' "$RUNS" | grep -qF 'GIT_NO_REPLACE_OBJECTS=1 bun "$HOME/.config/harbour/pre-push-guard.js" "$@"'; then
    echo "ERROR: git runs $RUNS, which is not a pre-push dispatcher v$DISPATCHER_VERSION or newer that runs the public backstop (check core.hooksPath), so the backstop is off." >&2
    exit 1
fi

echo ""
echo "Done! Pre-commit hook installed for every worktree of this repo."
echo ""
echo "The hook will run automatically on 'git commit', from whichever checkout"
echo "you are committing in."
echo "To test manually: ./scripts/pre-commit"
echo ""
echo "To uninstall: rm \"$HOOKS_DIR/pre-commit\""
