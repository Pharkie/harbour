# Architecture

One application, one database. This page is the short version; the rules for
writing code are in `conventions.md`.

## Stack

| Concern | Choice |
|---|---|
| Language and runtime | TypeScript (strict) on Bun |
| Web | Astro: server-rendered public pages and the journal, with the staff admin as an embedded React island under `/admin` |
| Database | Postgres, through Drizzle |
| Sign-in | Email and password sessions on the `sessions` and `auth_credentials` tables, with optional two-factor for staff |
| Payments | Stripe Billing |
| Background jobs | pg-boss, in-process, on the same Postgres |
| Email | Amazon SES for all of it: transactional mail and campaigns, with delivery, bounce and complaint events feeding the people register |
| UI | Tailwind with Shadcn/Radix |
| Tests | Vitest and Playwright |
| Reverse proxy | Caddy, with automatic HTTPS |

The journal's article pipeline is the one Python part (`scripts/pipeline/`).

## Layers

All data access and business logic live in the service layer
(`src/services/`): the only code that imports the database client, and where
invariants and authorisation are enforced. A thin REST layer
(`src/pages/api/**`) sits over it: validate input, check the caller's access,
call a service, serialise the result. Server-rendered pages call services
directly rather than over HTTP, so the browser admin and outside integrations
use REST while the pages keep their types.

Authorisation therefore lives in the services, not only at the REST edge:
every service function that acts for someone takes the actor and checks it.
Shared vocabulary that the browser also needs (roles, capabilities, labels)
lives in client-safe `src/lib/`.

## Invariants

- One person record per email address.
- One active membership per person at a time.
- Manual and honorary memberships are a tier with no payment behind them.
- Erasure removes a person's personal data and leaves the records the law
  requires, in the same database.

## Integrations

| Integration | Direction | Carries |
|---|---|---|
| Stripe | Inbound webhooks, outbound API | Subscriptions, renewals, refunds, payment failures |
| Amazon SES | Outbound API, inbound SNS events | Mail out; delivery, bounce and complaint events in |
| Crossref | Outbound deposit | DOIs for journal articles (journal module only) |

## Deployment

Containers: the app, Postgres and Caddy on one Linux host with Docker. See
`self-hosting.md`.
