# Refund Lifecycle

**Covers:** `src/features/refund/**`, `server/domains/refund/**`,
`server/infra/unit-of-work.ts`, `server/domains/inventory/service.ts`
(restock), `server/domains/notifications/outbox.ts`,
`contracts/refund.openapi.json`.

**Public rules:** BR-5, BR-6, BR-7 (refund action bar), BR-8 in
`docs/business-rules.md`.

## Invariant

- **`refund.transaction-boundary` (critical)** — refund completion's restock,
  status change and outbox enqueue commit or roll back together; post-commit
  delivery failure leaves the refund completed with a pending outbox row; a
  retry completes exactly once; repeated completion is a replay. Verify:
  `test/invariants/refund.transaction-boundary.test.ts`.

## Lifecycle

1. `createRefund` accepts only a `PAID` order; the amount is a positive
   integer no greater than the captured payment minus other non-cancelled
   refunds on that order. The record starts `PENDING` and stores the payment
   id.
2. `completeRefund(refundId)` runs `UnitOfWork.run(...)` around the three
   writes: restock each order line once for this `refundId`, save the refund as
   `COMPLETED` with `completedAt`, and enqueue `refund.completed:<refundId>`
   (topic `refund.completed`) through the notifications service.
3. If any write inside the unit of work throws, the snapshot is restored:
   status stays `PENDING`, stock is unchanged, no outbox row or notification
   exists. Retrying the completion later then performs each effect once.
4. Only after the unit of work resolves does the service attempt delivery
   (`notifications.dispatchMessage`). A dispatcher failure is recorded on the
   outbox row (still `PENDING`) and returned as `delivered: false`; the refund
   remains `COMPLETED` and stock remains restocked. `dispatchPending` /
   `POST /api/notifications/dispatch` retries the row.
5. A `COMPLETED` refund is an idempotent replay: `replayed: true`,
   `restockedQuantity: 0`, no second restock, no second outbox row. Two
   concurrent completion requests are serialised by the unit of work and the
   second observes the committed result.

## Gotchas

- Restocking before the notification enqueue without a shared transaction
  leaves stock returned while the refund is still pending if enqueue fails;
  retrying then restocks again.
- Restock idempotency must be keyed by `refundId` (per SKU), not by call count;
  retries and concurrent requests reach it more than once.
- Calling the dispatcher inside the transaction lets a delivery outage roll
  back (or partially commit) business state that should already be durable.
- `delivered` describes notification delivery only, not whether the refund
  succeeded; do not turn a pending outbox row into a failed refund.

## Manual verification

`pnpm test -- test/invariants/refund.transaction-boundary.test.ts test/unit/refund.test.ts test/api/refund.api.test.ts`
