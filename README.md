# Harbour

Harbour is a membership platform for small societies and professional bodies.
It runs one society's whole membership office from one application:

- **Members and renewals**: a people register, membership tiers, joining and
  renewing online, Gift Aid, lapse handling and reminders.
- **Events**: bookings, concessions, waiting lists, online-event join links,
  attendance and feedback.
- **A journal** (optional module): issues, articles, DOIs, a search page and
  readership figures.
- **Email**: transactional mail and campaigns, sent through Amazon SES, with
  consent and unsubscribe handled in one place.
- **A therapist directory** (a "find a practitioner" map and search with
  privacy-preserving pins).
- **An agent interface**: staff can connect their own AI assistant over MCP,
  acting as themselves, within their role.

## Status

Built for and run by one UK learned society. Harbour is open source under the
Apache-2.0 licence so others can use, learn from and improve it. Review of
issues and pull requests is best-effort: there is one maintainer and no
promised response time.

## Stack

TypeScript (strict), Bun, Astro with React islands, Postgres with Drizzle,
Stripe Billing, pg-boss for background jobs, Amazon SES for email, Tailwind
with Shadcn/Radix, Caddy in front, Vitest and Playwright for tests. The
journal's article pipeline is the one Python part (`scripts/pipeline/`).

## Quick start (local development)

You need [Bun](https://bun.sh), Docker (for Postgres) and Git.

```bash
git clone https://github.com/Pharkie/harbour.git
cd harbour
bun install
cp .env.example .env
docker compose up -d postgres
bun run db:migrate
bun run db:seed
bun run dev
```

The seed creates synthetic members, events and one staff login per role
(see `docs/roles.md`, "Local development logins"). It refuses to run against anything that
looks like a real deployment.

Everything works with no outside accounts. Without Stripe keys, paid flows
fall back to "reserve now"; without SES credentials, email is recorded but not
sent.

### Tests

```bash
bun run test        # unit and integration (Vitest)
bun run typecheck   # astro check and tsc
bun run lint
bun run test:e2e    # Playwright, against a dev database
```

## Site configuration and modules

Everything specific to one society (its name, domain, address, journal
identity) lives in site configuration, `src/site/config.ts`. It also holds the
module flags:

| Flag | Turns on |
| --- | --- |
| `modules.journal` | Issues, articles, DOIs, OAI, readership, the pipeline |
| `modules.ukcp` | UKCP renewals, five-year re-accreditation, CPD and the register |
| `modules.circular` | A printed newsletter option: its postal-list report and role. The name comes from `newsletter.name` |

A module that is off has no admin navigation entry, its routes answer 404, its
scheduled jobs are not registered and its MCP tools are not listed.

## Documentation

- [`docs/self-hosting.md`](docs/self-hosting.md): running Harbour in production.
- [`docs/architecture.md`](docs/architecture.md): architecture.
- `docs/conventions.md`: how code is written here.
- `docs/roles.md`: staff roles and what each can do.
- `docs/agents.md`: the agent (MCP) interface.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`SECURITY.md`](SECURITY.md).

## Contributing

Issues and pull requests are welcome; read
[`CONTRIBUTING.md`](CONTRIBUTING.md) first. Contributions are accepted under
Apache-2.0 with a DCO sign-off. There is no CLA.

## Licence

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
