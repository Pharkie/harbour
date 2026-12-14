# Try Harbour yourself

Run Harbour on your computer with 700 fictional members, six events and a
journal containing six issues and 21 articles. There’s no hosted demo yet.

You’ll need [Bun](https://bun.sh), Git and Docker with Compose. You can try
the software without external accounts. Without Stripe, use
free tickets for bookings. Without Amazon SES, Harbour records messages locally.

Run these commands in a fresh checkout on macOS or Linux. They put uploads
in a local folder and enable the optional journal before loading the demo.

```bash
git clone https://github.com/Pharkie/harbour.git
cd harbour
bun install
sed 's|^STORAGE_DIR=.*|STORAGE_DIR=./.dev-uploads|' .env.example > .env
sed 's/journal: false/journal: true/' src/site/config.example.ts > src/site/config.ts
docker compose up -d --wait postgres
bun run db:migrate
bun run db:seed
bun run dev
```

Open [Harbour](http://localhost:4321) and [sign in](http://localhost:4321/sign-in)
with a [demo account](roles.md#local-development-logins). The superadmin
can explore every section. Keep these accounts on your local machine.

## Configure Harbour

Set your organisation’s name, domain and address in `src/site/config.ts`.
The [example configuration](../src/site/config.example.ts) starts with these
modules switched off. The local demo enables the journal.

| Enable | Adds |
| --- | --- |
| `modules.journal` | Journal issues, articles, DOIs, OAI harvesting and readership reports |
| `modules.ukcp` | UKCP renewals, five-year re-accreditation, CPD and the register |
| `modules.circular` | Printed newsletter subscriptions, a postal list and an editor role |

For a live installation, follow the [self-hosting guide](self-hosting.md).
For development, see [contributing to Harbour](../CONTRIBUTING.md).
