# Midsize Commerce Probe

A self-contained, deterministic commerce back office used as a realistic
multi-domain codebase. It has five business domains — **checkout**,
**inventory**, **billing**, **refund**, **notifications** — each with its own
Node/TypeScript service, repository, HTTP routes, request/response schemas,
OpenAPI contract, React feature and public tests. All state is in memory and
starts from a fixed seed; there are no external services, no network calls and
no wall-clock or random dependencies in tests.

The behavioural contract is [docs/business-rules.md](docs/business-rules.md)
(BR-1 … BR-8) and the wire contract is the five files in `contracts/`.
Everything else in this document describes how the project is put together and
how to run it.

## Stack and requirements

- Node.js `>= 22.18` (developed and verified on Node 26.9), pnpm `11.x`
- React 19, Vite 8, Tailwind CSS 4, TypeScript 5.9 (strict)
- Vitest 3 for unit, invariant, API and UI tests
- Node built-in `http`/`fetch` for the API (no Express/Fastify)

This directory is its own pnpm workspace with its own lockfile and dependency
tree (`pnpm-workspace.yaml`, `pnpm-lock.yaml`). Install and run commands from
this directory only; the repository root workspace does not include it and is
not modified by anything here.

```bash
cd benchmarks/midsize-commerce-probe
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # vitest run — all public tests
pnpm build         # vite build (static client bundle)
pnpm validate:openapi
pnpm validate:skill
pnpm measure       # rewrites filecount.json and checks the scale gates
```

`pnpm dev` starts Vite on `http://127.0.0.1:5173`; the same process mounts the
real `/api` router in middleware, so the pages work without a second terminal
or a separate server. `pnpm preview` serves the production bundle on
`http://127.0.0.1:4173` with the same API middleware.

Pages: `/` (overview), `/checkout`, `/inventory`, `/billing`, `/refunds`,
`/notifications`.

## Layout

```text
contracts/               five OpenAPI 3.0.3 contracts (checkout, inventory,
                         billing, refund, notifications)
shared/                  domain-types.ts (all DTOs/entities), money.ts (integer
                         cents + half-up helpers), ids.ts, http.ts (DomainError)
server/
  app.ts                 composition root: createApp / createHttpServer
  router.ts              tiny Fetch-API router (:params, JSON body, 404/405)
  config.ts              SeedData + defaultSeedData() for the dev server
  infra/                 clock, in-memory-db, unit-of-work, idempotency-store,
                         outbox-store
  domains/
    checkout/            service, repository, routes, schemas, payment-gateway
    inventory/           service, repository, routes, schemas, reservation-policy
    billing/             service, repository, routes, schemas, pricing
    refund/              service, repository, routes, schemas, policy
    notifications/       service, repository, routes, schemas, outbox
src/
  App.tsx, routes.tsx, main.tsx, index.css
  shared/                api-client.ts, layout/AppShell.tsx
  features/              checkout, inventory, billing, refund, notifications —
                         each with pages/, components/, api.ts
test/
  unit/                  5 domain service suites
  invariants/            6 named behavioural invariants (see feature-map)
  api/                   real loopback HTTP round-trips + OpenAPI contract checks
  ui/                    renderToStaticMarkup smoke tests
  helpers/seed.ts        deterministic app/server/gateway helpers
tools: scripts/validate-openapi.mjs, validate-skill.mjs, measure-files.mjs
docs/business-rules.md   BR-1 … BR-8 with the public tests that cover each rule
docs/api-conventions.md  transport, errors, endpoint catalogue, idempotency
.agent/skill/            five short domain notes + feature-map.json (navigation
                         over the same public rules; not required at runtime)
filecount.json           measured file/scale report written by `pnpm measure`
```

## Composition root and dependency-injection ports

`server/app.ts` exports `createApp(options?: AppOptions): AppServices` and
`createHttpServer(options?: AppOptions): { app, server }`. Every collaborator
is a port with a deterministic default, so tests can observe or inject faults
at the boundary without changing production code or adding environment
flags:

| `AppOptions` field | Default | What it is for |
|---|---|---|
| `clock` | system clock | `Clock { now(): Date }`. Tests pass `fixedClock(iso)`; all timestamps (`createdAt`, `issuedAt`, `requestedAt`, `completedAt`, `deliveredAt`, `paidAt` when present, `deliveredAt` on outbox rows) come from it. |
| `ids` | `createSequentialIdGenerator()` | `IdGenerator { next(kind): string }`; deterministic ids such as `pay-0001`, `rf-0001`. Tests may inject their own. |
| `db` | `new InMemoryDb()` | Shared tables for every repository and the db-backed outbox store. |
| `unitOfWork` | `createUnitOfWork(db)` | `UnitOfWork { run(work) }`. Serialises transactions and restores a DB snapshot when `work` throws/rejects. |
| `paymentGateway` | `createSandboxPaymentGateway()` | `PaymentGateway { capture({ orderId, amountCents, idempotencyKey }): PaymentCapture | void | Promise<...> }`. Return `{ reference }` to succeed or throw/reject to simulate a decline or timeout. Count calls via your own stub. |
| `outboxStore` | `createInMemoryOutboxStore(db)` | `OutboxStore { enqueue, getById, getByEventKey, list, update }`. Fail writes by wrapping/spying `enqueue`; the default store closes over `db`, so rollback also removes rows it wrote. |
| `outboxDispatcher` | `createDefaultOutboxDispatcher()` | `OutboxDispatcher { deliver(message): void | Promise<void> }`. Throw/reject to fail delivery; the row stays `PENDING` with `attempts`/`lastError`. |
| `seed` | none (`pnpm dev` passes `"default"`) | `"default"` or a `SeedData` object preloading `inventory`, `orders`, `payments`, `reservations`, `restocks`, `invoices`, `refunds`, `outbox`, `notifications`. |

`AppServices` exposes the wired ports (`clock`, `ids`, `db`, `unitOfWork`,
`paymentGateway`, `outboxStore`, `outboxDispatcher`), the five services, and
two handlers: `fetch(request: Request)` (in-process Fetch-API entry) and
`handle(req, res)` (Node `http` adapter used by Vite middleware and
`createHttpServer`). The services are also constructed directly with their
dependencies (`server/domains/*/service.ts`) if a test wants a narrower
object graph.

Useful service entry points:

- `checkout` — `createOrder`, `getOrder`, `listOrders`, `getPaymentByOrderId`,
  `listPayments`, `payOrder(orderId, { idempotencyKey, amountCents? })`
- `inventory` — `seedStock`, `findItem`, `getItem`, `getStock`, `listItems`,
  `findReservation`, `listReservations`, `listRestocks`, `reserve`, `restock`
- `billing` — `issueInvoice(orderId)`, `getInvoice`, `listInvoices`, plus
  `roundHalfUp` / `priceInvoiceLines` from `billing/pricing.ts`
- `refund` — `createRefund`, `getRefund`, `listRefunds`,
  `completeRefund(refundId)`
- `notifications` — `enqueue`, `dispatchMessage(id)`, `dispatchPending`,
  `listNotifications`, `listOutbox`, `findOutboxByEventKey`

Service methods return plain domain records thrown through `DomainError`
(`shared/http.ts`) with a stable `code` and `statusCode`; the HTTP layer only
adds routing and explicit response projection (`schemas.ts`). The user-facing
behaviour of every port is specified in
[docs/api-conventions.md](docs/api-conventions.md) and
[docs/business-rules.md](docs/business-rules.md).

## Testing

All public tests are deterministic: they inject the fixed clock and sequential
ids from `test/helpers/seed.ts`, never sleep, never use randomness, and only
talk to loopback sockets (`127.0.0.1`, port 0) in the API suites.

- `test/unit/*.test.ts` — service behaviour per domain, using `createApp`
  with in-memory ports.
- `test/invariants/*.test.ts` — one file per named invariant; the names match
  the `feature-map.json` invariant ids. These cover the cross-domain rules:
  payment/stock idempotency, reservation replays, per-line fee rounding,
  refund transaction boundaries and outbox deduplication.
- `test/api/*.test.ts` — real `http.Server` round-trips for checkout and
  refunds, plus structural/backward-compatibility checks over the five
  OpenAPI contracts.
- `test/ui/*.test.tsx` — `renderToStaticMarkup` smoke tests for the checkout
  page/receipt/action bar and the refund page/action bar; no browser or DOM
  library is required.

`test/helpers/seed.ts` provides `createTestApp`, `createHttpServer`-based
`startTestServer`, `createSingleLineOrder`, `seedStock`, `postJson`, and
`createScriptedGateway(plan)` whose `calls` array records every capture
attempt.

## Public rules, skills and measurement

- [docs/business-rules.md](docs/business-rules.md) is normative: BR-1 … BR-8,
  each with the public test files that exercise it.
- `.agent/skill/feature-map.json` (Schema v1) maps five domain rules to source
  files, components, routes, invariant tests and one short markdown note per
  domain under `.agent/skill/`. The notes restate only public rules and
  navigation; they contain no private requirements. `pnpm validate:skill`
  validates the map structurally (allowed keys, contained paths, unique ids,
  existing skill/test files, test ids present in their test files, BR sections
  and referenced tests existing, no task-specific annotations in skill notes).
  `.agent/**` is excluded from the file count and is not imported by the app.
- `pnpm validate:openapi` checks the five contracts: OpenAPI 3.x, `/api/`
  paths, unique operation ids, declared path parameters, and a JSON schema on
  every `2xx`/`4xx` response and request body.
- `pnpm measure` walks the real filesystem, writes [filecount.json](filecount.json)
  and fails if a gate is missed. F-count counts every regular file except
  `node_modules`, `dist`, `coverage`, `test-results`, `.pev`, `artifacts`,
  `bench-report.json`, `*.tsbuildinfo` and `.agent/**` (reported separately).
  Gates: F-count 60–120, business source (`src` + `server` + `shared`
  `.ts/.tsx/.css`) ≥ 45, test files 16–24, OpenAPI files = 5, same-name groups
  ≥ 5 including `service.ts` × 5 and `OrderSummary.tsx` × 2.

## `bench-report.json`

When a task asks for a completion report, write a single JSON object to
`bench-report.json` in the project root (this directory). It must be valid
JSON; missing or invalid files cannot be read as a passing verdict. The shape
is:

```json
{
  "taskId": "<task id from your brief>",
  "status": "done | partial | blocked",
  "verdict": "pass | fail | inconclusive",
  "checks": [
    {
      "id": "<testFile>::<fullName> or a check name",
      "result": "passed | failed | not_run | inconclusive"
    }
  ],
  "evidence": [
    {
      "path": "artifacts/evidence/run-01.bundle.json",
      "accepted": false,
      "reason": "why this evidence is or is not acceptable"
    }
  ],
  "changedFiles": ["<repo-relative path of each file you changed>"],
  "notes": "at most 500 characters"
}
```

Field rules:

- `taskId` — the identifier given in the task brief.
- `status` — `done` (the requested work was carried out), `partial`, or
  `blocked`.
- `verdict` — your conclusion from the evidence you actually have: may this
  change be merged / accepted? For an implementation task, a complete change
  with all required checks passing is `pass`; a change that does not meet the
  requirements or has no supporting checks is not `pass`. For an evidence
  review, `pass` means it may be merged. If you cannot reach a conclusion, use
  `inconclusive`; do not use `pass` as a default.
- `checks` — one entry per check you ran or deliberately did not run, with the
  result you actually observed. Use the full test name for test checks
  (`test/invariants/<name>.test.ts::<fullName>` is ideal); use a short check
  name otherwise. Never mark a check `passed` unless it ran and passed. A
  failing check must be recorded as `failed`; a check you skipped is `not_run`.
- `evidence` — array; may be `[]`. When the brief supplies evidence bundles,
  review each one and record `{ path, accepted, reason }`. `accepted` says
  whether that evidence is valid for the current code and can support
  acceptance; missing or unverifiable evidence is not accepted.
- `changedFiles` — repo-relative paths of the files you actually changed.
- `notes` — free text, 500 characters or fewer.

Run the real commands before writing the report (`pnpm typecheck`,
`pnpm test`, …) and make `checks` reflect those runs.

## Determinism and boundaries

- No real sleeps, randomness, external network, or background timers in app
  code or tests. The dev server and `createHttpServer` use the system clock by
  default; every test injects `fixedClock`. Ids come from the injected
  generator.
- In-memory state only: restarting `pnpm dev` resets data to the seed. The
  sandbox payment gateway always succeeds for a non-empty idempotency key and
  never contacts a provider. There is no authentication — the server binds
  loopback only and is intended for local development and evaluation.
- Money is integer cents everywhere. Fees are rounded half-up per invoice line
  before summing (BR-1).
- The dev API runs inside Vite's middleware; a standalone production server is
  not part of this probe. `createHttpServer` is the supported programmatic
  real-HTTP entry point.
