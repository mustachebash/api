# Mustache Bash API

The website, staff console and door scanner use the [V1 REST contract](V1.md). See [AGENTS.md](AGENTS.md) for development conventions.

## Checks

Use Node 24, npm and a local Docker daemon. From the API checkout run

```sh
npm ci
npm test
npm run build
npm run test:integration
```

`npm test` checks ESLint, Prettier and TypeScript for both application and test code without a database. The production build compiles only `lib/`. Pull requests also run the integration suite before building the production image.

`npm run test:integration` needs Bash and Docker. It starts a fresh Postgres 15.5 container on a random loopback port, waits for TCP readiness, applies the schema with stop-on-error, runs Node's test runner and stops the disposable container on exit. No Compose stack, provider credentials, local configuration files or existing databases are needed. The initial run may pull the Postgres image.

- The shell starts Node with an empty environment plus explicit test settings. The harness verifies the database target and sandbox mode before resetting tables. Each case seeds known staff, event and tier IDs. Time windows are relative to the test clock, with no waits for scheduler ticks.
- Requests use an ephemeral HTTP listener with the production Koa middleware and routers. The tests call the real scheduler function directly. Only outbound Google verification, processor operations and email HTTP requests are intercepted. Mail is captured in memory.
- `test/schema.sql` is the unmodified DDL from [development at 2075c6d](https://github.com/mustachebash/development/blob/2075c6d87625e7498236ad3968ad4b0caaa54f15/schema/v1schema.sql). It contains no customer data. To refresh it after a coordinated schema change, copy that file from the reviewed development revision, update this reference and rerun the suite. The test snapshot is not a migration.
- For local client checks, use the development stack and its latest V1 schema. An older database can lack the existing tier link column. Never run the suite against a shared database. See the parent repository for sandbox and recipient restrictions.

## Structure

`lib/app.ts` assembles the request pipeline. Only `lib/index.ts` binds the production port and starts scheduled availability checks. Routes validate requests, orchestrate services and translate service errors, including the scanner's structured conflicts. Domain services own their SQL and business rules. Shared record creation, product availability and the payment client live in `lib/utils/`. Email uses Node's built-in HTTP client with timeouts and the existing Mailgun and Mailchimp configuration.
