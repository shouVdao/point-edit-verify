# Order Settlement Service (`MR-A1`)

In-memory transactional order settlement service with outbox publishing and downstream notification consumption.

## Structure
- `src/database.mjs`: `InMemoryDatabase` supporting transactional writes (`runInTransaction(fn)`), rollback on thrown errors, `getTable(name)`, `isInTransaction()`, and `onBeforeCommit(hook)`.
- `src/settlement-service.mjs`:
  - `EventBus`: async `publish(event)` + `subscribe(handler)`
  - `OutboxRelay`: `relayPending()` to publish pending/failed outbox events
  - `NotificationConsumer`: `handleEvent(event)` and `recordNotification(event, db)` writing to `consumerDb`
  - `OrderSettlementService`: `settleOrder({ tenantId, idempotencyKey, orderId, amountCents })`
  - `httpHandleSettle(service, req)`: HTTP-style handler returning `{ status, body }`
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- `httpHandleSettle(service, { tenantId, idempotencyKey, orderId, amountCents })` returns:
  - `200`: `{ settlementId, orderId, amountCents, replayed }`
  - `400`: invalid input / amount mismatch
  - `403` or `404`: unknown order or order belonging to another tenant
  - `409`: idempotency key reused with a different request payload (different `orderId` or `amountCents`) within the same tenant
  - `500`: unexpected persistence failure (must leave no partial database writes, no published events, and no leaked idempotency record)
- `OutboxRelay.relayPending()` publishes unsent/failed outbox records via `EventBus` and returns `{ published, failed }`.
- `NotificationConsumer.handleEvent(event)` records each settlement notification at most once even across retries or crashes around the write.
