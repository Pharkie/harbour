# Self-hosting Harbour

This is how to run Harbour for a society of your own. It assumes one Linux
server with Docker. Nothing here is specific to a host or provider.

## Requirements

- A Linux server with Docker and Docker Compose, and a domain name pointing at
  it. About 2 vCPU and 4 GB of memory is enough; **build the image elsewhere**
  (CI or your laptop) rather than on the server, because compiling the app
  needs more memory than a small server spares.
- **Postgres 17** (the compose file runs it as a container).
- **Bun** (the image pins an exact version; see the `Dockerfile`) for local
  development and for running one-off scripts.
- **Amazon SES** for all email, with your sending domain verified (Easy DKIM).
  Without it the app runs but mail is recorded and not delivered.
- **Stripe** is optional. Use free event tickets unless you configure Stripe for paid bookings.
- A container registry if you build in CI (GitHub Container Registry works).

## Configuration

Copy `.env.example` and set what you use. Everything is optional except the
database and the base URL.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL`, `POSTGRES_PASSWORD` | Database connection |
| `PUBLIC_BASE_URL` | Absolute base URL for links in emails |
| `HARBOUR_ENV` | `production` on a live deployment; `preview` for a trial (draws a banner, refuses seeding, ignores live Stripe keys) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Payments |
| `EMAIL_SENDING_ENABLED`, `EMAIL_FROM`, `EMAIL_REPLY_TO`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `SES_CONFIGURATION_SET`, `SES_SNS_TOPIC_ARN`, `UNSUBSCRIBE_SECRET` | Email through SES. `EMAIL_SENDING_ENABLED` must be `true` to send anything. Bounce and complaint events are refused unless `SES_SNS_TOPIC_ARN` names their topic |
| `EMAIL_REDIRECT_TO`, `EMAIL_ONLY_TO` | Trial modes: redirect all mail to given addresses, or send only to staff. Never in production |
| `TWO_FACTOR_KEY`, `EXTENSION_SECRETS_KEY` | Encryption keys (`openssl rand -hex 32`). Back them up away from the server; losing one forces re-enrolment |
| `STAFF_2FA_REQUIRED` | `true` makes staff enrol two-factor |
| `STORAGE_DIR`, `R2_*` | File storage: a local volume, or S3-compatible object storage |
| `CROSSREF_*`, `JOURNAL_LICENSE_URL` | DOI deposit, if you run the journal module |
| `PIPELINE_URL`, `HARBOUR_PIPELINE_TOKEN`, `PIPELINE_WORK_DIR` | The journal pipeline container (all three or none) |
| `ZOOM_*` | Online-event meetings (can be set in Settings, Add-ons instead) |

A variable the app reads must also be passed through the `environment:` block
of the compose service, because that service has no `env_file`. A unit test
fails when one is missing.

Set your society's identity, and which modules are on, in
`src/site/config.ts` (see [Configure Harbour](getting-started.md#configure-harbour)).

## Build the image

```bash
docker build -t your-registry/harbour:$(git rev-parse --short HEAD) .
docker push your-registry/harbour:$(git rev-parse --short HEAD)
```

The image installs runtime dependencies only. The journal pipeline has its own
image (`Dockerfile.pipeline`); build it only if you run the journal module.

## Deploy

On the server, write a compose file with three services (the app image you
built, `postgres:17`, and Caddy in front, proxying HTTPS to the app), with a
`.env` next to it. The `docker-compose.yml` in this repository is the
development Postgres alone and a starting point for the database service. Pass
every variable the app reads through the app service's `environment:` block.
Then:

```bash
docker compose pull
docker compose up -d
docker compose run --rm harbour-app bun run db:migrate
```

Run migrations before the new app starts. Migrations are written so the
previous version keeps working against the new schema, which is what makes a
rollback (start the previous image tag) safe.

Check `GET /api/health`: it answers when the app is up and the database
answers.

### First database

A fresh database is built from one **baseline migration**
(`src/db/migrations/`), which creates the full schema in one step; later
migrations apply on top. To rebuild the baseline from the migration history
(maintainers only) run `bun run db:baseline`.

The dev seed (`bun run db:seed`) is for development: it refuses to run
against a database that is not on the local machine, or against a deployment
that names itself with `HARBOUR_ENV`. There is not yet a first-administrator
command for a production database; until there is, create the first
superadmin by inserting a member with the `superadmin` role and a password
hash through a one-off script in the app container, then sign in and add staff
from the admin.

## Caddy in front

Run [Caddy](https://caddyserver.com) as the only public listener and
reverse-proxy to the app on port 4321. A minimal site:

```caddyfile
members.example.org {
	encode zstd gzip
	reverse_proxy harbour-app:4321
}
```

Caddy obtains and renews the certificate. If you put Cloudflare in front,
tell Caddy to trust its published ranges and read the visitor address from
`Cf-Connecting-Ip` (`trusted_proxies` and `client_ip_headers` in the global
block), so rate limits see the visitor and not the proxy.

## Backups

What cannot be rebuilt from git is the database and the uploads volume. A
minimal routine:

- A nightly `pg_dump`, compressed and encrypted (`openssl enc -aes-256-cbc
  -pbkdf2`), kept on the server for a few days and weeks.
- A copy of every backup **off the server**, to object storage with its own
  credentials. Keep the encryption key off the server too.
- The uploads volume archived the same way, unless files live in object
  storage.
- The env file, because a restore on a new machine needs its keys.

**Rehearse a restore** into a scratch database before you need one. A backup
nobody has restored is a hope.

## Updating

Pull the new image tag, run migrations, restart. Read the commit log between
tags for anything that needs a new environment variable.

`.github/dependabot.yml` has Dependabot propose dependency updates. In a
fork, GitHub leaves it off until you switch it on (Insights, Dependency graph,
Dependabot).
