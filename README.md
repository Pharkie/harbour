<p align="center">
  <img src="public/harbour.svg" alt="" width="80" height="80">
</p>

<h1 align="center">Harbour</h1>

<p align="center"><strong>Open-source membership software for societies and professional associations</strong></p>

<p align="center">
  <a href="#try-harbour-locally">Try locally</a> ·
  <a href="docs/self-hosting.md">Self-host</a> ·
  <a href="docs/architecture.md">Architecture</a>
</p>

Harbour brings your member register, renewals, event bookings and email together.
When a member asks about a missed renewal, you can check their membership,
see what you’ve already sent and reply from the same record.

Members can renew, update their details and book events on your own website.
Your team runs the office from a browser. You host Harbour yourself and can
[export your membership records](docs/data-export.md).

![Illustrated demo of the Renewals due report. Ruth Marchant’s manual renewal is overdue. Opening her record shows she’s still active and offers a button to message her.](docs/images/renewals.svg)

*One example with fictional data. Select a name in the renewals report to check
the member’s status before sending a reminder.*

## What can your team do with Harbour?

- **Run the renewal round.** See who renews automatically, who needs a reminder
  and whose payment failed. Manage membership tiers, lapses and Gift Aid.
- **Fill an event.** Set member and public prices, offer concessions, manage a
  waiting list and track attendance. Members can find their online joining
  links in their account.
- **Keep in touch.** Send a personal reply or a campaign. See past messages
  on each person’s record and keep newsletter preferences and unsubscribes
  together.
- **Share the work.** Give a treasurer, events organiser or membership
  secretary [access for their role](docs/roles.md). A member who also speaks
  at an event or joins the committee still has [one record](docs/people-model.md).

Harbour also includes a searchable therapist directory with approximate map
locations. Societies that publish a journal can offer searchable articles,
assign DOIs and see readership figures.

## Try Harbour locally

The demo includes 700 fictional members, sample events and staff logins.
You need [Bun](https://bun.sh), Git and Docker with Compose. No payment or
email account is needed. Without Stripe, people can reserve a place. Without
Amazon SES, Harbour records email without delivering it.

In a fresh checkout, run these commands in a Mac or Linux terminal.
The `sed` step puts uploaded files in the project’s local development folder.

```bash
git clone https://github.com/Pharkie/harbour.git
cd harbour
bun install
sed 's|^STORAGE_DIR=.*|STORAGE_DIR=./.dev-uploads|' .env.example > .env
docker compose up -d --wait postgres
bun run db:migrate
bun run db:seed
bun run dev
```

### Follow a renewal

1. Open [Sign in](http://localhost:4321/sign-in) and use the local
   [superadmin login](docs/roles.md#local-development-logins).
2. Choose **Open the admin → Reports → Renewals due**. Look for **Ruth
   Marchant**. If you’re early in the month, move **From** back a month
   to include her renewal.
3. Select Ruth’s name. Her renewal date passed ten days before the demo was
   seeded, but she’s still active during her grace period. **At a glance**
   shows that she renews manually. Choose **Send a message** to follow up.

You can also find Ruth by searching **People**. Try another
[staff login](docs/roles.md#local-development-logins) to see how the tools
change with the job. Keep the demo accounts on your local machine.

## Run Harbour for your organisation

Each installation serves one organisation. Start with the
[self-hosting guide](docs/self-hosting.md) for server requirements,
configuration, email delivery and payments.

The demo creates `src/site/config.ts` from the
[example configuration](src/site/config.example.ts). Set your organisation’s
name, domain and address there. These optional modules start switched off.

| Enable | Adds |
| --- | --- |
| `modules.journal` | Journal issues, articles, DOIs, OAI harvesting and readership reports |
| `modules.ukcp` | UKCP renewals, five-year re-accreditation, CPD and the register |
| `modules.circular` | Printed newsletter subscriptions, a postal list and an editor role |

Staff who use an AI assistant can [connect it through MCP](docs/agents.md)
with their own role’s permissions.

## Develop and contribute

Harbour uses TypeScript, Bun, Astro, React and PostgreSQL with Drizzle.
The optional journal pipeline uses Python. See the
[architecture](docs/architecture.md) and [coding conventions](docs/conventions.md).

```bash
bun run test        # Vitest unit and integration tests
bun run typecheck   # Astro and TypeScript
bun run lint
bun run test:e2e    # Playwright against a development database
```

Built for a UK learned society, Harbour has one maintainer who reviews
contributions as time allows. If you’re evaluating it for your organisation,
[open an issue](https://github.com/Pharkie/harbour/issues) and tell us which
part of your membership work you’d like to try. Use fictional examples.

[Contributions](CONTRIBUTING.md) require a DCO sign-off. Please
[report security concerns privately](SECURITY.md).

## Licence

[Apache 2.0](LICENSE) · [Notices](NOTICE)
