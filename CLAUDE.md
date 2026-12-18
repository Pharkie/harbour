# CLAUDE.md

## Project

Harbour is a membership platform for small societies: members and renewals,
events, an optional journal, email, a practitioner directory and an agent (MCP)
interface. One application, one database. British spelling.

**Stack.** TypeScript (strict), Bun, Astro with React islands, Postgres with
Drizzle, Stripe Billing, pg-boss, Amazon SES for all email, Tailwind with
Shadcn/Radix, Caddy, Vitest and Playwright. Python only for the journal
pipeline (`scripts/pipeline/`).

## Running and testing

```bash
bun install
cp .env.example .env
docker compose up -d postgres
bun run db:migrate && bun run db:seed
bun run dev            # the app on http://localhost:4321

bun run test           # unit and integration (Vitest)
bun run typecheck      # astro check and tsc
bun run lint
bun run test:e2e       # Playwright
```

Run the tests that cover what you changed; run the full set before a pull
request. Read `docs/conventions.md` for the section that covers your area
before writing code, and `docs/architecture.md` for the architecture.

## Conventions worth keeping

- **Layers.** Database access and logic live in `src/services/`. Vocabulary
  shared with the browser lives in client-safe `src/lib/`. Pages, handlers and
  components hold no inline queries.
- **`/api` is default-deny** for a signed-out request, and an upload route
  authorises before it reads the body.
- **Migrations** are hand-written: `bun run db:new <snake_case_name>`, then SQL,
  mirrored in `src/db/schema/`. A migration must leave the previous app version
  working: additive in one release, destructive split across two with an
  `EXPAND-CONTRACT:` comment saying why it is safe (a contract names the
  commit it relies on: `docs/conventions.md`). Never edit a migration that
  has been merged; correct it with a new one.
- **Never ask a member for something the society already holds.** Search the
  member schema before adding a field; derive instead.
- **Modules** (journal, UKCP, newsletter) are flags in `src/site/config.ts`.
  Code for a module must be inert when its flag is off.
- **Copy.** British spelling, sentence case, no em dashes, no helper sentence
  under a control, no mechanism explained in the interface. See
  `docs/copy-style.md`. Check `tests/` for any text you change.
- **Comments** say what the code does now, not its history.
- **Reality-check literals** (routes, columns, capabilities, template keys)
  against their source as you write them.
- Tests for behaviour that matters; screenshots, not tests, for copy and layout.

## Don't

- Don't add a second front-end framework or a second runtime.
- Don't commit `.env` files or secrets, and don't put real personal data in
  code, fixtures, issues or pull requests.
- Don't use `--no-verify` to get past a hook.
- Don't sign off commits for someone else: contributions carry a DCO
  `Signed-off-by` line (`git commit -s`).
