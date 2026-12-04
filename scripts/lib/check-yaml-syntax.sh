#!/bin/bash
# YAML syntax validation for staged .yml/.yaml files.
#
# 🛑 IT MAY NOT SILENTLY DEGRADE. A check that falls back to "does this file
# contain a tab?" while printing a NOTE nobody acts on reports "OK: YAML syntax
# valid" on a workflow it has never parsed, and a broken workflow then surfaces
# at the next release, which is the worst moment for it.
#
# `yaml` is already in node_modules (a transitive dependency, present in every
# checkout that has run `bun install`), so bun can parse properly with nothing to
# install. Python with PyYAML is kept as a fallback for a checkout with no
# node_modules, and if NEITHER is available the check now FAILS rather than
# node_modules, and if NEITHER is available the check FAILS rather than
# passing: a validator that cannot validate should not report success.
check_yaml_syntax() {
    local errors=0
    local repo_root
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || repo_root="."

    local staged_yaml
    staged_yaml=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null | grep -E '\.ya?ml$')

    if [[ -z "$staged_yaml" ]]; then
        echo "    SKIP: No YAML files staged"
        return 0
    fi

    # Which parser can we actually use?
    local parser=""
    if command -v bun >/dev/null 2>&1 && [[ -d "$repo_root/node_modules/yaml" ]]; then
        parser="bun"
    elif python3 -c "import yaml" 2>/dev/null; then
        parser="python"
    fi

    if [[ -z "$parser" ]]; then
        echo "    ERROR: no YAML parser available (needs bun + node_modules, or python3 with PyYAML)."
        echo "           Run 'bun install', or 'pip install pyyaml'."
        echo "           Refusing to report success on files that were never parsed."
        return 1
    fi

    for file in $staged_yaml; do
        [[ -f "$repo_root/$file" ]] || continue
        local out
        if [[ "$parser" == "bun" ]]; then
            # parseAllDocuments, not parse: a multi-document file is legal YAML
            # and `parse` throws on one.
            out=$(cd "$repo_root" && bun -e '
              import { readFileSync } from "node:fs";
              import { parseAllDocuments } from "yaml";
              const docs = parseAllDocuments(readFileSync(process.argv[1], "utf8"));
              const errs = docs.flatMap((d) => d.errors);
              if (errs.length) { console.error(errs.map((e) => e.message).join("\n")); process.exit(1); }
            ' "$file" 2>&1)
        else
            out=$(cd "$repo_root" && python3 -c "
import sys, yaml
list(yaml.safe_load_all(open(sys.argv[1])))
" "$file" 2>&1)
        fi
        if [[ $? -ne 0 ]]; then
            echo "    ERROR: Invalid YAML syntax in $file"
            echo "$out" | head -3 | sed 's/^/      /'
            ((errors++))
        fi
    done

    return $errors
}
