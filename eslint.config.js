// ESLint 9 flat config. Lints the real TypeScript/React source (services, admin
// SPA, lib, tests, dev scripts). `.astro` files are type-checked by `astro
// check` (in the `typecheck` gate) rather than ESLint, so they're ignored here.
import js from "@eslint/js";
import globals from "globals";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      // 🛑 THE `-s<n>` SIBLINGS ARE THE SHARDED GATE'S, and they are build
      // output exactly as `dist` is. `PUBLIC_BASE_URL` is baked into the client
      // bundle, so shards 2 and 3 build their own (scripts/lib/e2e-shards.ts) —
      // and without this line `bun run lint` walks them: 18,144 errors from
      // minified bundles, measured 2026-09-14, on a tree whose own source was
      // clean.
      "dist*/**",
      "build/**",
      ".astro/**",
      // A git worktree made under .claude/worktrees/ sits INSIDE the repo. Without
      // this, `bun run lint` from the repo root lints every other session's
      // in-progress checkout too, and fails on their half-finished work — 28
      // errors from a neighbouring worktree on 2026-08-17, none of them in this
      // one. Each worktree lints itself when you run it from inside.
      ".claude/**",
      // Same reasoning one directory along: a sharded run writes
      // tests/test-results-s<n>/ and tests/playwright-report-s<n>/, plus a
      // per-shard .log beside them.
      "tests/playwright-report*/**",
      "tests/test-results*/**",
      "tests/test-results*.log",
      "data/**",
      "**/*.astro",
      // Dev-tooling scripts embed PHP/SQL strings (escaping that trips
      // no-useless-escape) and aren't production source; lint the app instead.
      "scripts/dev/**",
      // Design's own canvas scripts, dropped in as reference with §99. They
      // run in a browser (window/document) and are not our source.
      "docs/design-source/**",
      // The journal pipeline's Python venv. Not in git, so CI never sees it,
      // but anyone who follows scripts/pipeline/README.md has one — and
      // urllib3 ships a browser worker .js that fails no-undef six times.
      "scripts/pipeline/.venv/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Source + tests + dev scripts run in Bun/Node and (for the admin island)
    // the browser; allow both global sets.
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // New in @eslint/js 10's recommended set, and off deliberately: its flow
      // analysis doesn't model exceptions, so `let body = {}` followed by
      // `body = await request.json()` inside a try reads as a useless
      // assignment — when the initialiser is exactly what survives the catch.
      // Ten false positives across the API routes on the day eslint 10 landed,
      // zero true ones.
      "no-useless-assignment": "off",
    },
  },
  {
    // Email chokepoint (defense-in-depth alongside tests/unit/email-chokepoint.test.ts):
    // the raw SES sender must only be imported by the sender itself, the
    // transactional wrapper, the marketing path, and the sendSystemEmail chokepoint.
    // Named so `isSesConfigured` stays importable anywhere. The vitest grep is the
    // real gate (it also catches the dynamic import in stripe.ts); this is the
    // editor-time nudge.
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/services/ses", "**/services/ses.js", "./ses", "./ses.js"],
              importNames: ["sendSes"],
              message: "Send catalogued mail via sendSystemEmail() (services/system-emails). Only ses.ts, email.ts, campaigns-send.ts, campaigns-preview.ts and system-emails.ts may call sendSes directly — see the email chokepoint.",
            },
          ],
        },
      ],
    },
  },
  {
    // The email-chokepoint allowlist: these five legitimately import sendSes.
    files: ["src/services/ses.ts", "src/services/email.ts", "src/services/campaigns-send.ts", "src/services/campaigns-preview.ts", "src/services/system-emails.ts"],
    rules: { "no-restricted-imports": "off" },
  },
  {
    // React rules-of-hooks + a11y for the admin SPA islands.
    files: ["src/admin/**/*.tsx"],
    plugins: { "react-hooks": reactHooks, "jsx-a11y": jsxA11y },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      ...jsxA11y.flatConfigs.recommended.rules,
      // Components that render one <input> and pass their props to it, so a
      // <label> wrapped round one labels a real control.
      "jsx-a11y/label-has-associated-control": ["error", { controlComponents: ["PoundsInput"] }],
    },
  },
);
