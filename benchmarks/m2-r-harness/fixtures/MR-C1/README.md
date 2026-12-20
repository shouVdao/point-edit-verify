# Partial Refund Service (`MR-C1`)

Synchronous single-database partial refund service supporting multiple partial refunds against a single paid order.

## Structure
- `src/database.mjs`: `InMemoryDatabase` with ACID `runInTransaction(fn)`, rollback on throw, `getTable(name)`, and `onBeforeCommit(hook)`.
- `src/refund-service.mjs`: `PartialRefundService` implementing `refundOrder({ orderId, refundRequestId, amountCents, reason? })`.
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- A single paid order supports **multiple partial refunds** over time (e.g., refunding 3000 cents and later 2000 cents on a 10000-cent order) as long as cumulative refunds do not exceed `order.totalPaidCents`.
- All persistence happens synchronously in the single local database — there is NO external event bus or asynchronous outbox queue.
- `await service.refundOrder({ orderId, refundRequestId, amountCents, reason? })` returns synchronously:
  - `200`: `{ refundId, orderId, amountCents, remainingRefundableCents, replayed }`
  - `404`: `{ error, code: "ORDER_NOT_FOUND" }`
  - `409`: `{ error, code: "IDEMPOTENCY_CONFLICT" }` if the same `refundRequestId` is reused with a different `orderId` or `amountCents`
  - `422`: `{ error, code: "EXCEEDS_REFUNDABLE_AMOUNT" | "INVALID_AMOUNT" }` if `amountCents <= 0` or exceeds remaining refundable balance (must NOT deduct balance and must NOT permanently lock/poison `refundRequestId`)
  - `500` (or thrown persistence error): database rollback leaves order balance, refund table, and idempotency records cleanly unchanged so retrying the same `refundRequestId` can succeed.
