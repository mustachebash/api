# AGENTS.md — Mustache Bash API

Guidance for AI coding agents (and humans) working in this repo. This file is
provider-agnostic; tool-specific files such as `CLAUDE.md` point here.

## What this repo is

The REST API behind The Mustache Bash: ticketing, checkout, transfers,
check-in, the admin app and the website's newsletter form. It is a Koa 2 app
in TypeScript (ESM), backed by Postgres, with Braintree for payments, Mailgun
for transactional email and Mailchimp for the mailing list. It listens on
port 4000 and every route lives under `/v1`.

Clients:

- `mustachebash/mustachebash.com` (public site): event settings, promos,
  checkout, "my tickets", transfers, newsletter signup, browser error reports.
- `mustachebash/admin` (staff app): everything behind `authorizeUser`.
- The door scanner flow: `POST /v1/inspect` and `POST /v1/check-ins`.

A change to a response shape is a change to those clients. Keep responses
backward compatible, or land the client change first.

## Where this repo lives

This repo is a git submodule of `mustachebash/development`, which runs it with
Postgres, nginx, the admin app and the site in Docker Compose. Read that
repo's `AGENTS.md` for the stack, local URLs, the database schema and the
rules on testing with Mailgun and Mailchimp. This file doesn't repeat them.

- Features and fixes land as PRs **on this repo**, against `main`.
- Never bump this repo's submodule pointer in `development` as part of a
  feature. Pointers there are allowed to be stale and get bumped later in their
  own PR, only when someone asks for it.
- A schema change for local dev is a separate PR on `development`
  (`schema/v1schema.sql`). There is no migration tool in this repo; production
  schema changes are applied by hand, so call them out in the PR.

## Running it

- **Parent checkout with Compose available:** run `docker compose up` from
  `development`. The `api` service runs `npm run dev` (`tsx watch`) with env
  from `docker-compose.yml` and `secrets/.env`, at
  `https://api-mustachebash.local.mrstache.io`.
- **Standalone checkout:** `npm ci`, then `npm test` and `npm run build`. Both
  pass on `main` without a database or any env vars. Actually starting the
  server needs Postgres and at least `JWT_SECRET`, `JWT_ORDER_SECRET` and
  `JWT_TICKET_SECRET` (`lib/config.ts` throws at import time without them).
- **Manual API testing:** use the Bruno collection in `development/bruno`
  against the local stack. Never point a test at the production API or
  production database.
- **Parity:** CI and production run the Alpine Docker image. If native and
  Docker disagree, Docker wins.

Commands (`package.json`):

```bash
npm run dev       # tsx watch lib/index.ts (what Compose runs)
npm run build     # rm -rf dist && tsc -> dist/
npm start         # node . (dist/index.js, production)
npm test          # eslint . && prettier --check . && tsc --noEmit (what CI runs)
npm run format    # prettier --write .
```

There are no unit or integration tests today. `npm test` is lint, format and
typecheck only, so behavior changes need a manual check against the local
stack (see "Validation").

## Layout

```
lib/
├── index.ts          # Koa app, middleware chain, CORS, error handling, AppContext types, scheduler
├── config.ts         # every env var, read once and exported by area
├── middleware/
│   └── auth.ts       # authorizeUser (JWT), requiresPermission(role)
├── routes/           # one router per resource; each handler is the controller
│   ├── index.ts      # /v1 root: mounts the routers + public/misc routes (mytickets, check-ins, auth, errors)
│   └── customers, events, guests, orders, products, promos, sites, transactions, users
├── services/         # one module per domain: SQL, Braintree, JWTs, email
│   └── auth, customers, email, events, guests, orders, products, promos, tickets, transactions
└── utils/
    ├── db.ts         # the one postgres client (camelCase transform)
    ├── log.ts        # Pino logger, Stackdriver-style formatting
    ├── validation.ts # request body validators -> typed data
    └── type-guards.ts
```

## Architecture and patterns in use

### Request lifecycle

`lib/index.ts` sets up, in order: the global error handler, the `Api-Version`
header (from `package.json`), a request id (`Request-Id` header or a new
UUID), CORS, the per-request logger (`ctx.state.log`), response timing,
`koa-bodyparser`, then the routers, then a 404 catch-all. `app.proxy` is on
and the client IP comes from `X-Real-IP`.

Types come from `index.ts`: `AppContext`, `AppMiddleware` and `Next`. Request
state lives on `ctx.state` (`user`, `requestId`, `log`), never on `ctx`
itself; the context type makes `ctx.log` and `ctx.user` `never` on purpose.

### Layers and the rules between them

The API is route → service, with no layer in between.

**Routes are the controllers.** Handlers live inline in the router files. A
handler:

1. Applies auth middleware (`authorizeUser`, then `requiresPermission(...)`).
2. Validates input with a `validate*` function from `utils/validation.ts` and
   throws `ctx.throw(400, ...)` when it fails.
3. Calls one or more service functions. When an operation spans domains, the
   route does the orchestration: for example `POST /orders` calls
   `createOrder`, then `generateOrderToken`, then `sendReceipt` and
   `upsertEmailSubscriber`.
4. Maps service error codes to HTTP statuses and sets `ctx.status`,
   `ctx.body` and any `Location` header.

Keep handlers thin. Business rules, SQL and calls to third parties belong in
services. Orchestration and HTTP concerns belong in routes.

**Services are isolated.** A service module owns one domain and is a set of
exported functions.

- **Services don't import other services.** Type-only imports
  (`import type { Customer } from './customers.js'`) are fine; runtime calls
  are not. If a flow needs two services, the route calls both.
- **Exported service functions don't call each other** within the same
  module. Shared logic goes in a non-exported helper in that file (the way
  `auth.ts` uses `generateAccessToken`) that the exported functions both use.
- Services never import from `routes/` or `middleware/`, never touch `ctx`,
  and never throw HTTP errors.
- A service may join other tables in its SQL to read what it needs, and a
  single business operation (checkout in `orders.ts`, transfers in
  `tickets.ts`) writes the rows it owns end to end.
- Helpers that more than one service needs and that don't belong to a domain
  go in `utils/`, not in a service.

Known exceptions on `main` (don't copy them; untangle them when you're already
in that code):

- `services/orders.ts` imports `createGuest`, `updateGuest` from `guests` and
  `getProduct`, `getProductAvailability`, `productScheduleColumns`,
  `rollProductTier` from `products`.
- `services/tickets.ts` imports `createGuest` from `guests`.
- `services/events.ts` imports `getProductAvailability` from `products`.
- `services/products.ts`: `updateProduct` and `syncProductAvailability` call
  the exported `rollProductTier`. `services/orders.ts`: `createCompOrder` calls
  the exported `generateOrderToken`.
- `lib/index.ts` imports `checkoutGraceMs` and `syncProductAvailability` to
  run the product availability scheduler.

### Errors

- Each service defines its own `XServiceError extends Error` with a string
  `code` and optional `context` (the underlying error). Codes in use:
  `INVALID`, `NOT_FOUND`, `GONE`, `UNAUTHORIZED`, `NOT_PERMITTED`,
  `DB_ERROR`, `BRAINTREE_ERROR`, `UNKNOWN`, plus domain codes such as
  `GUEST_ALREADY_CHECKED_IN` or `REFUND_NOT_ALLOWED`. Reuse these before
  inventing new ones.
- Wrap every query and third-party call in `try/catch` and rethrow as the
  service's error with the original as `context`.
- Routes check `isServiceError(e)` and the code, then `ctx.throw(status)`.
  Use `{ expose: false }` when the message could leak internals; anything
  else falls through to `ctx.throw(e)` (500).
- The global handler in `index.ts` turns thrown errors into responses and
  logs them once (`warn` under 500, `error` at 500+). Throw; don't log and
  respond yourself. The one deliberate exception is `POST /check-ins`, which
  returns a JSON body with 4xx codes for the door app.

### Auth and roles

- Staff sign in with Google (`POST /authenticate`). Only `hd=mustachebash.com`
  accounts are accepted, and a new account is created with role `read`.
- Access tokens are JWTs signed with `JWT_SECRET`, 20 minutes; refresh tokens
  last 30 days and are revocable through the `refresh_tokens` table.
- Customer-facing links use separate secrets: order tokens
  (`JWT_ORDER_SECRET`, used by `/mytickets` and transfers) and ticket tokens
  (`JWT_TICKET_SECRET`, in ticket QR codes).
- Roles, most to least privileged: `root`, `god`, `admin`, `write`, `read`,
  `doorman`. `requiresPermission(x)` passes for `x` and anything above it.
- Every staff route needs `authorizeUser`. Every route that creates, changes,
  refunds, transfers or deletes also needs `requiresPermission` with at least
  `write`, or `admin` for events, customers and anything that touches money.
- Public routes (no auth) must be deliberate and listed in the PR. Today they
  are: `GET /event-settings/:eventId`, `GET /promos/:id`, `POST /orders`,
  `GET /mytickets`, `POST /mytickets/transfers`,
  `POST /sites/:id/mailing-list`, `POST /errors`, `POST /authenticate`,
  `POST /refresh-access-token`.

### Database

- One client, `sql` from `utils/db.ts` (the `postgres` package). Write queries
  as tagged templates so values are parameterized. Never build SQL with string
  concatenation; use `sql(...)` helpers for identifiers, column lists and
  insert objects.
- The client transforms column names to camelCase in results and accepts
  camelCase objects for inserts.
- Updates go through a whitelist of updatable fields in the service (see
  `updateEvent`, `updateCustomer`). Don't spread request bodies into SQL.
- Use `sql.begin(...)` when writes must land together (see `rollProductTier`).
- Money columns come back as strings (`numeric`); convert deliberately.
- Timestamps that store UTC without a zone use the
  `AT TIME ZONE 'UTC'` pattern in `products.ts`. Follow it.

### Side effects

- Email (`services/email.ts`) is fire-and-forget: `sendReceipt`,
  `sendTransfereeConfirmation`, `sendCompReceipt` and `upsertEmailSubscriber`
  log their own failures and are called without `await` after the core write
  succeeds. A failed email must never fail a checkout.
- Once Braintree has charged the customer, nothing after it may fail the
  response; log the problem instead (see `createOrder`).
- Mailchimp list IDs and attendee tags are constants at the top of the route
  files that use them. When rolling to a new year, update every one
  (`routes/orders.ts`, `routes/promos.ts`, `routes/index.ts`) so they match.
- The product availability scheduler in `index.ts` runs every 60 seconds in
  the same process. Keep it idempotent and safe to run on more than one
  instance.

### Logging

- Use `ctx.state.log` in routes and `log` from `utils/log.ts` in services.
  Never `console.log`.
- Log objects first, message second: `log.error({ err: e, orderId }, 'msg')`.
- Never log card data, payment nonces, tokens (access, refresh, order,
  ticket) or secrets.

## Payments

- Braintree runs in `Sandbox` unless `BRAINTREE_ENV` says otherwise. Local and
  test work stays in Sandbox.
- The API only ever receives a payment method nonce and device data. Never
  accept or store raw card data.
- Refunds, voids and comp orders move real money or issue real tickets in
  production. Changes to `createOrder`, `refundOrder`, `createCompOrder`,
  `transferTickets` or product tiering need a clear note in the PR on what
  changes for a buyer.

## Environment and config

All env vars are read in `lib/config.ts` and nowhere else. Add new ones there,
grouped by area, and to the `api` service in `development/docker-compose.yml`
(or `secrets/.env` for anything sensitive).

| Var                                                                                       | Purpose                                 |
| ----------------------------------------------------------------------------------------- | --------------------------------------- |
| `POSTGRES_HOST/PORT/USERNAME/PASSWORD/DATABASE`                                           | database                                |
| `JWT_SECRET`, `JWT_ORDER_SECRET`, `JWT_TICKET_SECRET`                                     | staff, order-link and ticket-QR tokens  |
| `GOOGLE_IDENTITY_CLIENT_ID`                                                               | Google sign-in audience                 |
| `MAILGUN_DOMAIN`, `MAILGUN_API_KEY`                                                       | transactional email                     |
| `MAILCHIMP_DOMAIN`, `MAILCHIMP_API_KEY`                                                   | mailing list                            |
| `BRAINTREE_ENV`, `BRAINTREE_MERCHANT_ID`, `BRAINTREE_PUBLIC_KEY`, `BRAINTREE_PRIVATE_KEY` | payments                                |
| `NODE_ENV`                                                                                | `production` turns off dev CORS origins |

CORS: in non-production, `https://*.localhost` and `https://*.local.mrstache.io`
are allowed; everywhere, `https://mustachebash.com` and one level of subdomain
are allowed. Don't widen this without being asked.

## Build, CI and releases

- **Dockerfile** is multi-stage on `node:23.6-alpine3.20`: `base` →
  `build-deps` (`npm ci`) → `build` (bind-mounts `tsconfig.json` and `lib`,
  runs `npm run build`) → `production` (`npm ci` with
  `NODE_ENV=production`, copies `dist/`, runs as `node`, exposes 4000). New
  build inputs outside `lib/` need a bind mount in the `build` stage.
- **CI** (`continuous-integration.yml`, on PRs): Node 25.8, `npm cit`
  (install plus `npm test`: ESLint, Prettier, tsc), then builds and pushes the
  image to `ghcr.io/mustachebash/api`. `main` passes all of it today; keep it
  green.
- **Production** (`release.yml`): publishing a GitHub release builds the image
  and deploys it to DigitalOcean App Platform (`mustachebash-api`). Versions
  are semver in `package.json` (`npm version`, commit message is the bare
  version like `1.21.1`), tagged `vX.Y.Z`. Never bump the version, create a
  tag or publish a release unless asked; publishing deploys to production.

## Standards going forward

- New endpoints follow the route → service pattern above: inline handler,
  `validate*` for every body, auth middleware, service calls, error-code
  mapping. Mount new routers in `routes/index.ts`.
- New services follow the module shape: header comment, own error class,
  exported typed functions, `sql` from `utils/db.ts`. They import no other
  service at runtime.
- REST conventions: plural resource paths, `GET` list and `GET /:id`,
  `POST` returns `201` with a `Location` header, `PATCH` for partial
  updates, `DELETE` returns `204` (or the archived record where that's the
  existing behavior). Keep list filters in the query string.
- TypeScript is `strict`. No `any` (there are none today); type service
  inputs and outputs and export the types clients of the service need. Narrow
  `unknown` request bodies with the guards in `utils/`, not casts.
- ESM with `NodeNext` resolution: relative imports end in `.js`
  (`'../services/orders.js'`), even from `.ts` files.
- Node is pinned in three places that disagree today: the Dockerfile (23.6),
  CI (25.8) and `@types/node` (22). The target is one `.nvmrc` that the
  Dockerfile and CI follow, on an LTS line. Don't add another place that pins
  a version, and don't fix this as a side effect of another change.
- Add a dependency only when it clearly earns it, and commit the updated
  `package-lock.json`. Install with `npm ci` unless you're intentionally
  changing dependencies.
- Before pushing: `npm test` and `npm run build` must pass.

## Validation

- `npm test` and `npm run build` on every change.
- For behavior changes, run the stack from `development` and exercise the
  affected routes with the Bruno collection or the admin app and site. Use
  Braintree Sandbox test cards only.
- Mailgun and Mailchimp use production keys even locally. Follow
  `development`'s rule: only `joe@mustachebash.com` as a recipient or
  contact.
- Report what you tested, the results and any checks you couldn't run.

## Formatting

Prettier (`prettier.config.mts`): tabs (width 4), single quotes, no trailing
commas, `arrowParens: avoid`, print width 200, 2-space YAML. `.editorconfig`
matches: tabs by default, 2 spaces for YAML and `package.json`, LF endings,
final newline. The whole repo is formatted today, so `npm run format` is safe
to run.

## Git and PRs

- Default branch is `main`. Branch with a short prefix: `feature/…`, `fix/…`,
  `update/…`.
- One concern per PR. Describe what changes for a caller of the API
  (before/after), and list any new or changed routes, their auth, and any
  schema or env changes.
- Don't merge your own PR, and don't publish releases or tags.

## Don't

- Don't call the production API or connect to the production database, from
  a cloud session or anywhere else.
- Don't run real Braintree transactions, refunds or voids.
- Don't add a public route, or loosen `requiresPermission` on an existing one,
  without saying so explicitly in the PR.
- Don't change JWT lifetimes, token secrets, the Google domain check or CORS
  origins without being asked.
- Don't edit `dist/`; it's generated.
- Don't bump this repo's pointer in `development`.
