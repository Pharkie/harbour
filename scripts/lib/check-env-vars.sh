#!/bin/bash
# Environment variable coverage validation
# Ensures all vars used in compose files are documented in .env.example

# Is this path, or this variable, already documented on origin/main?
#
# 🛑 THE POINT IS THE ADVICE, NOT THE DETECTION. When a branch is merely behind
# main, everything below is "missing" locally and present upstream — and telling
# that session to "add them to the .env.example" sends it to hand-write twelve
# variables that already exist on main, into the very file the fix changed.
# Twelve worktrees were behind main the night this landed; that is twelve
# manufactured conflicts and a lot of duplicated typing at 1am.
#
# Quietly returns false when origin/main is not fetched, so a checkout with no
# remote still gets the ordinary message rather than an error about git.
_on_main() {
    git cat-file -e "origin/main:$1" 2>/dev/null
}

_documented_on_main() {
    local example="$1" var="$2"
    git show "origin/main:$example" 2>/dev/null | grep -qE "^[# ]*${var}=" 
}

# Which .env.example documents which compose file.
#
# 🛑 EXPLICIT ON PURPOSE, rather than a glob or a fallback. The box runs THREE
# env files — the app's deploy/.env, the shared stack's .env.infra, and
# Outline's — and a compose file silently falling back to the wrong one is how
# this check reported "OK" while examining nothing. A fifth compose file should
# fail here until somebody decides where its variables are documented.
_env_example_for() {
    case "$1" in
        docker-compose.yml | deploy/docker-compose.yml) echo ".env.example" ;;
        # The restore rehearsal's throwaway app. Its variables are a strict
        # subset of deploy/docker-compose.yml's, so they are documented in the
        # same place; REHEARSAL_DB is set by scripts/infra/restore-to-live.sh and
        # never lives in a file.
        deploy/docker-compose.restore-rehearsal.yml) echo ".env.example" ;;
        deploy/docker-compose.infra.yml) echo "deploy/.env.infra.example" ;;
        deploy/outline/docker-compose.yml) echo "deploy/outline/.env.example" ;;
        *) echo "" ;;
    esac
}

check_env_vars() {
    local errors=0
    local repo_root
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || repo_root="."

    # EVERY tracked compose file, not just the ones at the repo root.
    #
    # 🛑 This globbed "$repo_root"/docker-compose*.yml, which is one of four. It
    # never saw deploy/docker-compose.yml — the file the box actually runs — and
    # reported "OK: All compose variables documented" while having no opinion
    # about it. Twelve variables were undocumented behind that, including four
    # for Zoom and one added the same day it was found.
    #
    # Same disease the YAML check had: a validator reporting success on
    # something it never examined.
    local compose_files=()
    while IFS= read -r f; do
        [[ -n "$f" ]] && compose_files+=("$f")
    done < <(git -C "$repo_root" ls-files '*docker-compose*.yml' '*docker-compose*.yaml' 2>/dev/null)

    if [[ ${#compose_files[@]} -eq 0 ]]; then
        echo "    SKIP: No compose files found"
        return 0
    fi

    local checked=0 compose example missing_all="" behind_all=""
    for compose in "${compose_files[@]}"; do
        example=$(_env_example_for "$compose")
        if [[ -z "$example" ]]; then
            echo "    ERROR: $compose has no .env.example mapped in _env_example_for()."
            echo "           Decide where its variables are documented; do not leave it unchecked."
            errors=1
            continue
        fi
        if [[ ! -f "$repo_root/$example" ]]; then
            if _on_main "$example"; then
                echo "    ERROR: $example is missing here but EXISTS on origin/main — this branch is behind."
                echo "           Fix: git merge origin/main    (do NOT hand-write it; it is already documented)"
            else
                echo "    ERROR: $example is missing (documents $compose)"
            fi
            errors=1
            continue
        fi

        # Strip comments BEFORE extracting: a `${VAR:?}` written in a comment to
        # explain the syntax is not a variable anybody has to document.
        local compose_vars example_vars
        compose_vars=$(sed 's/#.*//' "$repo_root/$compose" | grep -oE '\$\{[A-Z_][A-Z0-9_]*' | sed 's/\${//' | sort -u)
        example_vars=$(grep -E '^[# ]*[A-Z_][A-Z0-9_]*=' "$repo_root/$example" 2>/dev/null |
            sed -E 's/^[# ]*([A-Z_][A-Z0-9_]*)=.*/\1/' | sort -u)

        local undocumented
        undocumented=$(comm -23 <(echo "$compose_vars") <(echo "$example_vars"))
        if [[ -n "$undocumented" ]]; then
            # Split what is genuinely undocumented from what this branch is
            # simply missing because it is behind main. The advice differs, and
            # giving the wrong one costs a conflict in the file being edited.
            local new_here="" stale=""
            while IFS= read -r v; do
                [[ -z "$v" ]] && continue
                if _documented_on_main "$example" "$v"; then stale+="        - $v"$'\n'; else new_here+="        - $v"$'\n'; fi
            done <<< "$undocumented"
            if [[ -n "$stale" ]]; then
                behind_all+="      $compose → $example"$'\n'"$stale"
            fi
            if [[ -n "$new_here" ]]; then
                missing_all+="      $compose → $example"$'\n'"$new_here"
            fi
        fi
        ((checked++))
    done

    if [[ -n "$behind_all" ]]; then
        echo "    ERROR: These are documented on origin/main and missing HERE — this branch is behind:"
        echo "$behind_all"
        echo "    Fix: git merge origin/main    (do NOT add them by hand; that duplicates work and conflicts)"
        errors=1
    fi

    if [[ -n "$missing_all" ]]; then
        echo "    ERROR: Variables used in a compose file and not documented anywhere:"
        echo "$missing_all"
        echo "    Fix: add them to the .env.example named above, with placeholder values."
        errors=1
    fi

    if [[ $errors -eq 0 ]]; then
        # Name what was checked. "OK" over a file it never opened is how this
        # went unnoticed.
        echo "    OK: $checked compose file(s) checked against their .env.example"
    fi

    return $errors
}
