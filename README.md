# Echo Glass Operations

Echo Glass uses this standalone app to track estimate requests, quotes, installation visits,
crew checklists and invoices. It is a modified version of [Crewtavo](https://github.com/jviars/crewtavo),
not an official release. The website and its booking database are separate; this app does not sync them.

## Run locally

With Node.js 20+ and Docker Compose installed, run this from the checkout:

```sh
npm run instance
```

The [Compose stack](docker-compose.yml) builds this fork and runs its own Postgres database,
authentication, data API and storage. No hosted Supabase project or third-party account is needed
for the core workflow. Optional services such as email, texting and online payments stay in Settings
and Apps. Keep the generated `.env.instance` private and backed up separately from the database.

1. Open [localhost:8080](http://localhost:8080), create the owner account and save the recovery file.
2. Confirm **Echo Glass**, the Chicago time zone and **Glass & Mirrors**. The
   [preset](packages/core/src/presets/glass_mirrors.json) includes a mirror estimate request form,
   fields for panel layouts and cutouts, and site measurement and installation checklists.
3. **Set prices before quoting.** The five starter services are priced at $0. Review each in
   Settings → Price list, then add a client and create a quote.

Run `npm run instance -- logs` to view logs or `npm run instance -- stop` to stop the services
without removing data. Run `npm run instance` again to restart or rebuild.

## Development

```sh
npm ci
npm test
npm run build:server
```

Internal package names, configuration keys and service identifiers retain their upstream names for
compatibility. The original [deployment reference](docs/deploy.md) covers optional infrastructure.
Upstream one-click templates are not builds of this fork.

### Repository layout

| Path | What's there |
| --- | --- |
| [`apps/web`](apps/web) | The React + TypeScript + Vite web app |
| [`apps/api`](apps/api) | The Hono API. `src/server.ts` serves it with the web app, runs background tasks and migrations, and fronts the instance's services (`src/lib/stack.ts`) |
| [`packages/core`](packages/core) | Shared logic: map geometry, quote formulas, recurrence, time zones, roles, trade presets, database types |
| [`supabase`](supabase) | Migrations (schema, row-level security, database functions) and database tests |
| [`deploy`](deploy) | The instance's Postgres image and the [Railway template guide](deploy/README.md) |
| [`e2e`](e2e) | Playwright browser tests |
| [`scripts`](scripts) | Server build, migrations, `npm run instance`, the dev API, seeding, screenshots |
| [`docs`](docs) | The [deployment guide](docs/deploy.md), the [implementation plan](docs/implementation-plan.md), brand files and these screenshots |

## License

Crewtavo is free and open source under the [GNU Affero General Public License, version 3](LICENSE)
(AGPL-3.0-only), with the additional terms in [NOTICE](NOTICE): no warranty, no responsibility for
your data or for what you do with Crewtavo, and no rights to the Crewtavo name or logo for modified
versions. If you run a modified Crewtavo for other people, the AGPL asks you to offer them its
source code.

Whoever sets up a business in Crewtavo agrees to the [Crewtavo Terms](TERMS) during setup: the
business runs Crewtavo on its own accounts and is responsible for its data and its customers.

The open-source software built into Crewtavo, and its licenses, are listed with each build: the
app's under **Settings → Terms and license → Open-source licenses** (`/licenses.txt`), and the server's in
`server-licenses.txt` next to it.

Copyright (C) 2026 Joshua Viars. Commercial licenses are available on request.

The app's [source link](apps/web/src/features/legal/License.tsx) points to
[this fork](https://github.com/LeaderHealth/echo-glass-backend). Keep the corresponding source
available to users of any version you run.
