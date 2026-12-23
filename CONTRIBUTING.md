# Contributing to Harbour

Issues and pull requests are welcome. Review is best-effort: there is one
maintainer, and a response can take a while. For anything large, open an issue
first so effort is not wasted.

## Licence and sign-off

Harbour is Apache-2.0. A contribution is licensed on the same terms
(inbound = outbound). There is no CLA. Instead, every commit carries a
[Developer Certificate of Origin](https://developercertificate.org/) sign-off:

```bash
git commit -s -m "Fix the renewal reminder date"
```

This adds a `Signed-off-by: Your Name <you@example.com>` line, which says you
wrote the change or have the right to submit it. A pull request with unsigned
commits will be asked to add the sign-off (`git rebase --signoff main`).

## Setting up

Follow the [local setup guide](docs/getting-started.md) to run Harbour
with fictional members, events and journal articles.

## Before you open a pull request

Run what applies to your change:

```bash
bun run test        # unit and integration tests (Vitest)
bun run typecheck   # astro check and tsc
bun run lint
bun run test:e2e    # Playwright; for changes to screens or flows
```

The integration tests need Postgres, and fail if they cannot reach it.
`SKIP_DB_TESTS=1 bun run test` runs without them.

Add a test for behaviour that matters (money, permissions, data
handling, anything that was once a bug). A copy, colour or layout change needs
a screenshot in the pull request instead.

## House rules

- **TypeScript strict.** Database access and logic live in `src/services/`;
  vocabulary shared with the browser lives in client-safe `src/lib/`. No
  inline queries in pages, handlers or components.
- **Migrations** are hand-written SQL, started with `bun run db:new
  <snake_case_name>` and mirrored in `src/db/schema/`. A migration must leave
  the previous version of the app working: additive in one release, destructive
  split across two. Never edit a migration that has been merged. See
  `docs/conventions.md`, "Drizzle migrations".
- **Never ask a member for something the society already holds.** Search the
  schema before adding a field.
- **Copy.** British spelling, plain sentences, no em dashes, no explanatory
  text under a control. See `docs/copy-style.md`.
- **Comments say what the code does now**, not how it got there.
- Keep a pull request to one piece of work.

## Security

Do not report a vulnerability in a public issue. See [`SECURITY.md`](SECURITY.md).
